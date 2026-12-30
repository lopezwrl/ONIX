"""Offline-first voice pipeline: wake word -> chime -> Vosk STT -> speaker verify -> Brain -> Piper TTS."""

from __future__ import annotations

import collections
import ctypes
import logging
import queue
import sys
import threading
import time
import wave
from collections.abc import Callable
from ctypes import wintypes
from datetime import datetime
from pathlib import Path
from typing import Any

import numpy as np
import sounddevice as sd

from python.ai.gemini_live import GeminiLiveAssistant
from python.audio.mic_monitor import MicMonitor, compute_normalized_rms
from python.audio.tts_piper import PiperTTS
from python.audio.vad import SileroVADDetector
from python.bridge.ws_client import BrainClient
from python.os_layer import get_os_adapter
from python.security.guardrails import EmergencyStopController
from python.security.vault import SecretVault
from python.stt.gemini_stt import GeminiSTTEngine
from python.stt.vosk_engine import VoskEngine, normalize_pt
from python.stt.whisper_engine import WhisperEngine
from python.ui.states import OrbState
from python.voiceprint.face_id import FaceVerifier, OwnerIdentityResolver
from python.voiceprint.speaker_id import SpeakerVerifier

CONFIRM_WORDS = ("sim", "confirmo", "confirmar", "pode", "positivo", "autorizo", "ok")
DENY_WORDS = ("nao", "cancelar", "cancela", "negativo", "pare")
SLEEP_PHRASES = ("dorme", "pode dormir", "vai dormir", "modo de espera")
FAST_VOSK_PHRASES = (
    "que horas sao",
    "que dia e hoje",
    "fique atento",
    "modo atento",
    "descansar",
    "parar de escutar",
    "pausa",
    "pausar musica",
    "proxima musica",
    "aumentar volume",
    "abaixar volume",
    "mutar som",
    "por hoje e so",
    "silencio total",
    "para",
    "pare",
    "para tudo",
    "pare tudo",
    "cancelar tudo",
)

logger = logging.getLogger("assistente.voice")


def build_time_greeting(owner_name: str = "Loreny", hour: int | None = None) -> str:
    """Return 'Bom dia/Boa tarde/Boa noite, <owner>!' based on local hour."""
    h = datetime.now().hour if hour is None else hour
    if 5 <= h < 12:
        period = "Bom dia"
    elif 12 <= h < 18:
        period = "Boa tarde"
    else:
        period = "Boa noite"
    return f"{period}, {owner_name}!"


def build_empathetic_checkin(owner_name: str = "Loreny", idx: int = 0) -> str:
    """Return a warm, empathetic check-in phrase when the user has been quiet."""
    phrases = [
        f"Oi {owner_name}, está tudo bem por aí? Notei que você ficou quietinha, precisa de alguma ajuda?",
        f"{owner_name}, se precisar de qualquer coisa por aqui — abrir um projeto, tocar uma música ou conversar — estou atento.",
        f"Tudo tranquilo por aí, {owner_name}? Se quiser ajuda com alguma tarefa ou só bater um papo, pode falar comigo.",
    ]
    return phrases[idx % len(phrases)]


def _extract_voice_prosody(audio: np.ndarray, text: str, sample_rate: int = 16000) -> dict[str, float]:
    """Compute lightweight acoustic prosody cues (energy, zero-crossing rate, speech rate)."""
    arr = np.asarray(audio, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        return {}
    rms = float(np.sqrt(np.mean(np.square(arr))))
    peak = float(np.max(np.abs(arr)))
    zcr = float(np.mean(np.abs(np.diff(np.signbit(arr).astype(np.float32))))) if arr.size > 1 else 0.0
    dur = float(arr.size) / max(1, int(sample_rate))
    words = len(str(text or "").split())
    wps = float(words) / max(0.35, dur)
    return {
        "rms": round(rms, 4),
        "peak": round(peak, 4),
        "zcr": round(zcr, 4),
        "durationSec": round(dur, 2),
        "wordsPerSec": round(wps, 2),
    }


def _get_available_ram_mb() -> float | None:
    """Return available system RAM in MB on Windows, or None elsewhere."""
    if sys.platform != "win32":
        return None
    try:
        class _MEMSTAT(ctypes.Structure):
            _fields_ = [
                ("dwLength", wintypes.DWORD),
                ("dwMemoryLoad", wintypes.DWORD),
                ("ullTotalPhys", ctypes.c_uint64),
                ("ullAvailPhys", ctypes.c_uint64),
                ("ullTotalPageFile", ctypes.c_uint64),
                ("ullAvailPageFile", ctypes.c_uint64),
                ("ullTotalVirtual", ctypes.c_uint64),
                ("ullAvailVirtual", ctypes.c_uint64),
                ("sullAvailExtendedVirtual", ctypes.c_uint64),
            ]

        stat = _MEMSTAT()
        stat.dwLength = ctypes.sizeof(_MEMSTAT)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
            return stat.ullAvailPhys / 1048576.0
    except Exception:
        return None
    return None


def play_listening_chime(sample_rate: int = 22050) -> None:
    """Play a loud, clear harmonic two-tone 'plim' confirming listening started."""
    try:
        sr = 22050
        d1, d2 = 0.095, 0.16
        t1 = np.linspace(0.0, d1, int(d1 * sr), endpoint=False, dtype=np.float32)
        t2 = np.linspace(0.0, d2, int(d2 * sr), endpoint=False, dtype=np.float32)
        env1 = np.exp(-t1 * 16.0) * np.sin(np.pi * np.minimum(1.0, t1 / 0.01) * 0.5)
        env2 = np.exp(-t2 * 12.0) * np.sin(np.pi * np.minimum(1.0, t2 / 0.01) * 0.5)
        tone1 = env1 * (0.58 * np.sin(2.0 * np.pi * 880.0 * t1) + 0.18 * np.sin(2.0 * np.pi * 1760.0 * t1))
        tone2 = env2 * (0.64 * np.sin(2.0 * np.pi * 1318.5 * t2) + 0.20 * np.sin(2.0 * np.pi * 2637.0 * t2))
        chime = np.clip(np.concatenate([tone1, tone2]), -0.95, 0.95).astype(np.float32)
        sd.play(chime, samplerate=sr, blocking=True)
    except Exception as exc:
        logger.warning("Falha ao tocar chime: %s", exc)


class VoicePipeline:
    """Coordinates audio chunks, wake word, Vosk, voiceprint verification, and Piper TTS."""

    def __init__(
        self,
        config: dict[str, Any],
        mic_monitor: MicMonitor | None,
        vosk_engine: VoskEngine,
        speaker_verifier: SpeakerVerifier,
        tts: PiperTTS,
        brain_client: BrainClient,
        vault: SecretVault,
        on_state: Callable[[OrbState], None],
        on_speaking_level: Callable[[float], None],
        on_emergency_pause: Callable[[], None],
        request_pin: Callable[[str, str | None], tuple[bool, str, str]],
        on_quit_app: Callable[[], None] | None = None,
        whisper_engine: WhisperEngine | None = None,
        gemini_stt: GeminiSTTEngine | None = None,
        gemini_live: GeminiLiveAssistant | None = None,
        emergency_controller: EmergencyStopController | None = None,
        on_chat_message: Callable[[str, str], None] | None = None,
        on_reply_mode_changed: Callable[[bool], None] | None = None,
        face_verifier: FaceVerifier | None = None,
    ) -> None:
        self.config = config
        self.mic_monitor = mic_monitor
        self.vosk = vosk_engine
        self.whisper = whisper_engine
        self.gemini_stt = gemini_stt
        self.verifier = speaker_verifier
        self.tts = tts
        self.brain = brain_client
        self.vault = vault
        self.on_state = on_state
        self.on_speaking_level = on_speaking_level
        self.on_emergency_pause = on_emergency_pause
        self.request_pin = request_pin
        self.on_quit_app = on_quit_app
        self.emergency_controller = emergency_controller
        self.on_chat_message = on_chat_message
        self.on_reply_mode_changed = on_reply_mode_changed
        self._chat_only_mode = False

        stt_cfg = config.get("stt", {})
        self.listen_timeout_sec = float(stt_cfg.get("listen_timeout_sec", 25.0))
        self.silence_end_sec = float(stt_cfg.get("silence_end_sec", 1.45))
        self.max_utterance_sec = float(stt_cfg.get("max_utterance_sec", 30.0))
        self.preroll_ms = int(stt_cfg.get("preroll_ms", 450))
        self.conversation_window_sec = float(stt_cfg.get("conversation_window_sec", 30.0))
        self.tts_mute_cooldown_sec = float(stt_cfg.get("tts_mute_cooldown_sec", 0.25))
        self.stay_attentive_after_wake = bool(stt_cfg.get("stay_attentive_after_wake", True))
        pro_cfg = config.get("proactivity", {})
        self.proactivity_enabled = bool(pro_cfg.get("enabled", True))
        self.idle_checkin_enabled = bool(pro_cfg.get("idle_checkin_enabled", False))
        self.quiet_hours_start = str(pro_cfg.get("quiet_hours_start", "22:00"))
        self.quiet_hours_end = str(pro_cfg.get("quiet_hours_end", "07:30"))
        self.idle_checkin_sec = float(stt_cfg.get("idle_checkin_sec", 180.0)) if self.idle_checkin_enabled else 0.0
        self.owner_name = str(config.get("profile", {}).get("owner_name", "Loreny"))
        self.barge_in_enabled = bool(stt_cfg.get("barge_in_enabled", True))
        self.whisper_lazy_load = bool(stt_cfg.get("whisper_enabled", True)) and not bool(stt_cfg.get("whisper_preload", False))
        self.whisper_min_free_ram_mb = int(stt_cfg.get("whisper_min_free_ram_mb", 300))
        self.dynamic_greeting_enabled = bool(stt_cfg.get("dynamic_greeting", True))
        self._has_greeted_session = False
        self.emergency_phrase = normalize_pt(str(stt_cfg.get("emergency_phrase", "silêncio total")))

        priv_cfg = config.get("privacy", {})
        self.record_raw_audio = bool(priv_cfg.get("record_raw_audio", False))
        self.raw_audio_dir = Path(str(priv_cfg.get("raw_audio_dir", "data/recordings")))

        vp_cfg = config.get("voiceprint", {})
        face_cfg = config.get("face_id", {})
        self.enforce_verification = bool(vp_cfg.get("enforce_verification", True))
        self.guest_mode_on_unrecognized = bool(vp_cfg.get("guest_mode_on_unrecognized", True))
        self.face_verifier = face_verifier
        self._identity_resolver = OwnerIdentityResolver(
            speaker_verifier=speaker_verifier,
            face_verifier=face_verifier,
            enforce_verification=self.enforce_verification,
            guest_mode_on_unrecognized=self.guest_mode_on_unrecognized,
            face_enabled=bool(face_cfg.get("enabled", False)),
        )

        sample_rate = int(config.get("audio", {}).get("sample_rate", 16000))
        self.sample_rate = sample_rate
        block_size = max(128, int(config.get("audio", {}).get("block_size", 512)))
        chunk_ms = (block_size / max(1, sample_rate)) * 1000.0
        preroll_chunks_max = max(5, int(round(self.preroll_ms / max(1.0, chunk_ms))))

        self._queue: queue.Queue[np.ndarray | None] = queue.Queue(maxsize=160)
        self._preroll: collections.deque[np.ndarray] = collections.deque(maxlen=preroll_chunks_max)
        self._vad = SileroVADDetector(
            threshold=float(stt_cfg.get("vad_threshold", 0.45)),
            use_silero=bool(stt_cfg.get("use_silero_vad", True)),
        )
        self._manual_trigger = threading.Event()
        self._continuous_mode = threading.Event()
        self._dictation_active = threading.Event()
        self._dictation_paused = threading.Event()
        self._is_speaking = threading.Event()
        self._media_playing: bool = False
        self._mute_mic_until: float = 0.0
        self._last_timings: dict[str, float] = {}
        self._barge_in_hits = 0
        self._barge_in_triggered = threading.Event()
        self._speaking_out_level = 0.0
        self._last_user_activity_at = time.monotonic()
        self._idle_checkin_sent = False
        self._checkin_idx = 0
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._live_retry_after: float = 0.0
        self._live_backoff_sec: float = 0.0
        self._last_speaker_verified: bool = False
        self._last_speaker_enrolled: bool = False
        self._last_speaker_score: float = 1.0
        self._text_cmd_lock = threading.Lock()
        self._waiting_confirmation = threading.Event()
        self._typed_confirm_received = threading.Event()
        self._typed_confirm_text: str = ""
        self._typed_confirm_speak: bool | None = None
        if gemini_live is not None:
            self.gemini_live: GeminiLiveAssistant | None = gemini_live
        elif bool(config.get("integrations", {}).get("gemini_live", {}).get("enabled", False)):
            self.gemini_live = GeminiLiveAssistant(
                config=config,
                vault=vault,
                on_state=on_state,
                on_speaking_level=on_speaking_level,
                on_tool_call=self._handle_live_tool_call,
            )
        else:
            self.gemini_live = None

    def start(self) -> None:
        if self._thread is not None:
            return
        if self.mic_monitor is not None:
            self.mic_monitor.set_chunk_callback(self._enqueue_chunk)
        self._stop_event.clear()
        self._thread = threading.Thread(target=self._run, name="voice-pipeline", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        if self.gemini_live is not None:
            self.gemini_live.stop()
        if self.mic_monitor is not None:
            self.mic_monitor.set_chunk_callback(None)
        try:
            self._queue.put_nowait(None)
        except queue.Full:
            pass
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None

    def trigger_manual_listen(self) -> None:
        """Manually open the listening window (e.g. double-click on orb)."""
        self._manual_trigger.set()

    def set_enforce_verification(self, enabled: bool) -> None:
        self.enforce_verification = bool(enabled)
        self._identity_resolver.enforce_verification = bool(enabled)

    def set_continuous_mode(self, enabled: bool) -> None:
        if enabled:
            self._continuous_mode.set()
            self.on_state(OrbState.LISTENING)
        else:
            self._continuous_mode.clear()
            if self.gemini_live is not None:
                self.gemini_live.stop()
            self.on_state(OrbState.SLEEPING)

    def _can_use_gemini_live(self) -> bool:
        if self.gemini_live is None or not self.gemini_live.is_available:
            return False
        if bool(self.config.get("privacy", {}).get("offline_only", False)):
            return False
        return time.monotonic() >= self._live_retry_after

    def _handle_live_tool_call(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        """Bridge Gemini Live tool calls to BrainClient while honoring confirmations and PIN."""
        if name == "confirm_local_action":
            resp = self.brain.request(
                {
                    "type": "confirm",
                    "requestId": args.get("request_id"),
                    "confirmed": bool(args.get("confirmed", False)),
                }
            )
        elif name == "execute_local_command":
            command_text = str(args.get("command", "")).strip()
            if not command_text:
                return {"status": "error", "reply": "Comando vazio."}
            enrolled = bool(getattr(self.verifier, "is_enrolled", False))
            if self.enforce_verification and enrolled:
                speaker_verified = self._last_speaker_verified
                speaker_score = self._last_speaker_score
            else:
                speaker_verified = True
                speaker_score = 1.0
            resp = self.brain.request(
                {
                    "type": "command",
                    "text": command_text,
                    "confidence": 0.95,
                    "speakerVerified": speaker_verified,
                    "speakerEnrolled": enrolled,
                    "speakerScore": speaker_score,
                    "timestamp": datetime.now().isoformat(),
                }
            )
        else:
            return {"status": "error", "reply": f"Ferramenta desconhecida: {name}"}

        if resp.get("status") == "needs_pin":
            action_summary = str(resp.get("actionSummary", resp.get("reply", "Ação sensível")))
            challenge = resp.get("challengePhrase")
            accepted, pin, challenge_answer = self.request_pin(action_summary, challenge)
            pin_ok = bool(accepted and self.vault.verify_pin(pin))
            resp = self.brain.request(
                {
                    "type": "pin_verify",
                    "requestId": resp.get("requestId"),
                    "confirmed": accepted,
                    "pinOk": pin_ok,
                    "challengeAnswer": challenge_answer,
                }
            )

        ctrl = resp.get("controlAction")
        if ctrl == "continuous_off":
            self._continuous_mode.clear()
            if self.gemini_live is not None:
                self.gemini_live.stop()
        elif ctrl == "quit_app" and self.on_quit_app is not None:
            self.on_quit_app()
        return resp

    def _enqueue_chunk(self, chunk: np.ndarray) -> None:
        if self._is_speaking.is_set():
            if self.barge_in_enabled and not self._barge_in_triggered.is_set():
                mic_lvl = compute_normalized_rms(chunk, noise_floor=0.005, gain=8.0)
                # Require sustained louder speech well above TTS playback so speaker echo never self-interrupts
                threshold = max(0.72, self._speaking_out_level * 1.90 + 0.35)
                if mic_lvl > threshold:
                    self._barge_in_hits += 1
                    if self._barge_in_hits >= 8:
                        logger.info("[BARGE_IN] Usuário falou por cima (mic=%.2f, out=%.2f)", mic_lvl, self._speaking_out_level)
                        self._barge_in_triggered.set()
                        self.tts.stop()
                        try:
                            self._queue.put_nowait(chunk)
                        except queue.Full:
                            pass
                else:
                    self._barge_in_hits = 0
            elif self._barge_in_triggered.is_set():
                try:
                    self._queue.put_nowait(chunk)
                except queue.Full:
                    pass
            return
        if time.monotonic() < self._mute_mic_until:
            return
        try:
            self._queue.put_nowait(chunk)
        except queue.Full:
            pass

    def _drain_queue(self) -> None:
        while not self._queue.empty():
            try:
                self._queue.get_nowait()
            except queue.Empty:
                break

    def _listen_utterance(
        self,
        timeout_sec: float,
        preroll_chunks: list[np.ndarray] | None = None,
        max_utterance_sec: float | None = None,
    ) -> tuple[str, float, np.ndarray]:
        self.vosk.start_command_capture()
        self._vad.reset()
        buffers: list[np.ndarray] = (
            list(preroll_chunks)
            if preroll_chunks is not None
            else list(self._preroll)
        )
        segments: list[str] = []
        confs: list[float] = []

        # Adaptive RMS threshold used as fallback when Silero VAD is unavailable
        recent = list(self._preroll)[-10:]
        ambient_rms = (
            float(np.percentile([compute_normalized_rms(c, noise_floor=0.004, gain=10.0) for c in recent], 90))
            if recent
            else 0.02
        )
        speech_thresh = max(0.045, min(0.22, ambient_rms * 1.35 + 0.015))

        max_utt = float(max_utterance_sec if max_utterance_sec is not None else self.max_utterance_sec)
        started = time.monotonic()
        speech_started_at: float | None = None
        last_activity = started
        heard_speech = False
        voiced_chunks = 0
        last_partial = ""

        while not self._stop_event.is_set():
            if self._waiting_confirmation.is_set() and self._typed_confirm_received.is_set():
                break
            now = time.monotonic()
            if not heard_speech and (now - started) >= timeout_sec:
                break
            if heard_speech and speech_started_at is not None and (now - speech_started_at) >= max_utt:
                break
            if heard_speech and (now - last_activity) >= self.silence_end_sec:
                break
            try:
                chunk = self._queue.get(timeout=0.1)
            except queue.Empty:
                continue
            if chunk is None:
                break
            buffers.append(chunk)
            if not heard_speech:
                self._preroll.append(chunk)
            is_voiced, _ = self._vad.is_speech(chunk, fallback_rms_thresh=speech_thresh)
            if is_voiced:
                if not heard_speech:
                    speech_started_at = time.monotonic()
                heard_speech = True
                voiced_chunks += 1
                last_activity = time.monotonic()

            res = self.vosk.process_command_chunk(chunk)
            if res is not None and res.text:
                segments.append(res.text)
                confs.append(res.confidence)
                if not heard_speech:
                    speech_started_at = time.monotonic()
                heard_speech = True
                last_activity = time.monotonic()
            else:
                partial = self.vosk.get_command_partial()
                if partial and partial != last_partial and len(partial.strip()) >= 2 and voiced_chunks >= 1:
                    last_partial = partial
                    if not heard_speech:
                        speech_started_at = time.monotonic()
                    heard_speech = True
                    last_activity = time.monotonic()

        capture_ms = (time.monotonic() - (speech_started_at or started)) * 1000.0
        final_res = self.vosk.finish_command_capture()
        if final_res.text:
            segments.append(final_res.text)
            confs.append(final_res.confidence)

        audio = np.concatenate(buffers) if buffers else np.zeros(0, dtype=np.float32)
        vosk_text = " ".join(s.strip() for s in segments if s.strip()).strip()
        vosk_conf = sum(confs) / len(confs) if confs else 0.0
        vosk_norm = normalize_pt(vosk_text)

        if not heard_speech or (voiced_chunks < 3 and len(vosk_text) < 3):
            self._last_timings = {"capture_ms": capture_ms, "stt_ms": 0.0}
            return "", 0.0, audio

        # Fast-path (<50ms): only when Vosk nailed an exact core local command
        if vosk_text and vosk_conf >= 0.85 and vosk_norm in FAST_VOSK_PHRASES:
            self._last_timings = {"capture_ms": capture_ms, "stt_ms": 0.0}
            return vosk_text, vosk_conf, audio

        stt_started = time.monotonic()
        offline_only = bool(self.config.get("privacy", {}).get("offline_only", False))

        # 1. Cloud-first Gemini STT (Antigravity F5-style accuracy, ~0 MB local model RAM)
        if not offline_only and self.gemini_stt is not None and self.gemini_stt.is_ready and audio.size >= 3200:
            self.on_state(OrbState.THINKING)
            g_res = self.gemini_stt.transcribe(audio, sample_rate=self.sample_rate)
            stt_ms = (time.monotonic() - stt_started) * 1000.0
            self._last_timings = {"capture_ms": capture_ms, "stt_ms": stt_ms}
            if g_res.text and g_res.confidence >= 0.50:
                return g_res.text, g_res.confidence, audio

        # 2. Offline fallback: faster-whisper (preloaded or lazy-loaded only when RAM permits)
        if self.whisper is not None and audio.size >= 4000:
            if not self.whisper.is_ready and self.whisper_lazy_load:
                avail_mb = _get_available_ram_mb() if hasattr(self.whisper, "_model") else None
                if avail_mb is not None and avail_mb < self.whisper_min_free_ram_mb:
                    logger.warning(
                        "[STT] RAM livre baixa (%.0f MB < %d MB); pulando Whisper local e mantendo Vosk leve.",
                        avail_mb,
                        self.whisper_min_free_ram_mb,
                    )
                else:
                    logger.info("[STT] Carregando Whisper local sob demanda (fallback offline)...")
                    self.whisper.load()
            if self.whisper.is_ready:
                self.on_state(OrbState.THINKING)
                w_res = self.whisper.transcribe(audio)
                stt_ms = (time.monotonic() - stt_started) * 1000.0
                self._last_timings = {"capture_ms": capture_ms, "stt_ms": stt_ms}
                if w_res.text and w_res.confidence >= 0.35:
                    return w_res.text, max(0.65, w_res.confidence), audio

        stt_ms = (time.monotonic() - stt_started) * 1000.0
        self._last_timings = {"capture_ms": capture_ms, "stt_ms": stt_ms}
        return vosk_text, vosk_conf, audio

    def _maybe_save_raw_audio(self, audio: np.ndarray) -> None:
        if not self.record_raw_audio or audio.size == 0:
            return
        self.raw_audio_dir.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S_%f")
        out_path = self.raw_audio_dir / f"cmd_{stamp}.wav"
        pcm = (np.clip(audio, -1.0, 1.0) * 32767.0).astype(np.int16)
        with wave.open(str(out_path), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(int(self.config.get("audio", {}).get("sample_rate", 16000)))
            wf.writeframes(pcm.tobytes())

    def _emit_chat(self, role: str, text: str) -> None:
        if self.on_chat_message is not None and text:
            try:
                self.on_chat_message(role, text)
            except Exception:
                pass

    def set_speak_replies(self, speak: bool) -> None:
        """Toggle between speaking replies (default) and silent chat-only replies."""
        self._chat_only_mode = not bool(speak)

    def _deliver_reply(
        self,
        text: str,
        *,
        final_state: OrbState = OrbState.SLEEPING,
        speak_reply: bool = True,
    ) -> bool:
        if not text:
            self.on_state(final_state)
            return False
        effective_speak = bool(speak_reply) and not self._chat_only_mode
        if not effective_speak:
            self._emit_chat("assistant", text)
            self.on_state(final_state)
            self._last_user_activity_at = time.monotonic()
            return False
        interrupted = self._speak(text, final_state=final_state)
        self._last_user_activity_at = time.monotonic()
        return interrupted

    def submit_text_command(self, text: str, speak_reply: bool = True) -> None:
        """Process a typed command or reply from QuickChatDrawer without blocking UI."""
        clean = str(text or "").strip()
        if not clean:
            return
        if self._waiting_confirmation.is_set():
            self._typed_confirm_text = clean
            self._typed_confirm_speak = speak_reply
            self._typed_confirm_received.set()
            return

        def _worker() -> None:
            with self._text_cmd_lock:
                self._last_user_activity_at = time.monotonic()
                self._idle_checkin_sent = False
                stop_tts = getattr(self.tts, "stop", None)
                if callable(stop_tts) and self._is_speaking.is_set():
                    try:
                        stop_tts()
                    except Exception:
                        pass

                norm_text = normalize_pt(clean)
                ctrl = self.emergency_controller
                is_emergency = (
                    self.emergency_phrase in norm_text
                    or (ctrl is not None and ctrl.is_emergency_phrase(clean))
                    or EmergencyStopController.is_emergency_phrase(clean)
                )
                if is_emergency:
                    self._continuous_mode.clear()
                    if ctrl is not None:
                        ctrl.trigger(reason=f"text:{clean}")
                    self.on_emergency_pause()
                    return

                self.on_state(OrbState.THINKING)
                enrolled = bool(getattr(self.verifier, "is_enrolled", False))
                resp = self.brain.request(
                    {
                        "type": "command",
                        "text": clean,
                        "confidence": 1.0,
                        "speakerVerified": True,
                        "speakerEnrolled": enrolled,
                        "speakerScore": 1.0,
                        "timestamp": datetime.now().isoformat(),
                    }
                )
                self._process_brain_response(resp, speak_reply=speak_reply)

        threading.Thread(target=_worker, name="voice-pipeline-text", daemon=True).start()

    def _toggle_media_play_pause(self) -> None:
        """Toggle system media playback (VK_MEDIA_PLAY_PAUSE) on Windows without blocking."""
        if sys.platform != "win32":
            return
        try:
            user32 = ctypes.windll.user32
            user32.keybd_event(0xB3, 0, 0, 0)
            user32.keybd_event(0xB3, 0, 2, 0)
        except Exception:
            pass

    def _speak(self, text: str, final_state: OrbState = OrbState.SLEEPING) -> bool:
        if not text:
            self.on_state(final_state)
            return False
        logger.info("[SPEAK] %s", text)
        self._emit_chat("assistant", text)
        self._barge_in_hits = 0
        self._barge_in_triggered.clear()
        self._speaking_out_level = 0.0
        tts_started = time.monotonic()
        self._is_speaking.set()
        interrupted = False
        paused_for_speech = False
        try:
            if self.tts.is_ready:
                if self._media_playing:
                    self._toggle_media_play_pause()
                    paused_for_speech = True
                    time.sleep(0.12)
                self.on_state(OrbState.SPEAKING)

                def _track_level(lvl: float) -> None:
                    self._speaking_out_level = lvl
                    self.on_speaking_level(lvl)

                completed = self.tts.speak(text, on_level=_track_level)
                interrupted = not completed and self._barge_in_triggered.is_set()
        except Exception as exc:
            logger.exception("[TTS_ERROR] %s", exc)
        finally:
            if paused_for_speech and self._media_playing:
                time.sleep(0.15)
                self._toggle_media_play_pause()
            self._last_timings["tts_ms"] = (time.monotonic() - tts_started) * 1000.0
            self._speaking_out_level = 0.0
            if interrupted:
                self._mute_mic_until = 0.0
                self._is_speaking.clear()
                self._barge_in_triggered.clear()
                self.on_speaking_level(0.0)
                self.on_state(OrbState.LISTENING)
            else:
                self._mute_mic_until = time.monotonic() + self.tts_mute_cooldown_sec
                self._drain_queue()
                self._preroll.clear()
                self.vosk.reset_wake()
                self._is_speaking.clear()
                self.on_speaking_level(0.0)
                self.on_state(final_state)
        return interrupted

    def _handle_command(self, text: str, confidence: float, audio: np.ndarray) -> bool:
        logger.info("[HEARD] text=%r conf=%.2f samples=%d", text, confidence, audio.size)
        norm_text = normalize_pt(text)
        ctrl = self.emergency_controller
        is_emergency = (
            self.emergency_phrase in norm_text
            or (ctrl is not None and ctrl.is_emergency_phrase(text))
            or EmergencyStopController.is_emergency_phrase(text)
        )
        if is_emergency:
            self._continuous_mode.clear()
            stop_tts = getattr(self.tts, "stop", None)
            if callable(stop_tts):
                try:
                    stop_tts()
                except Exception:
                    pass
            if self.gemini_live is not None:
                try:
                    self.gemini_live.stop()
                except Exception:
                    pass
            if ctrl is not None:
                ctrl.trigger(reason=f"voice:{text.strip()}")
            self.on_emergency_pause()
            return False

        if any(p == norm_text or p in norm_text.split() for p in SLEEP_PHRASES) or norm_text in SLEEP_PHRASES:
            logger.info("[CONVERSATION_WINDOW] Usuário pediu para dormir; voltando ao modo de espera.")
            self._dictation_active.clear()
            self._dictation_paused.clear()
            self._continuous_mode.clear()
            return self._speak("Tudo bem, estou em modo de espera.", final_state=OrbState.SLEEPING)

        if norm_text in ("modo ditado", "comecar ditado", "iniciar ditado"):
            self._dictation_active.set()
            self._dictation_paused.clear()
            self._continuous_mode.set()
            return self._speak("Modo ditado ativado. Pode falar; diga pausar ditado ou terminar ditado.", final_state=OrbState.LISTENING)
        if self._dictation_active.is_set():
            if norm_text in ("pausar ditado", "pausa ditado"):
                self._dictation_paused.set()
                return self._speak("Ditado pausado.", final_state=OrbState.LISTENING)
            if norm_text in ("retomar ditado", "continuar ditado"):
                self._dictation_paused.clear()
                return self._speak("Ditado retomado.", final_state=OrbState.LISTENING)
            if norm_text in ("terminar ditado", "parar ditado", "encerrar ditado"):
                self._dictation_active.clear()
                self._dictation_paused.clear()
                return self._speak("Modo ditado encerrado.", final_state=OrbState.LISTENING if self._continuous_mode.is_set() else OrbState.SLEEPING)
            if not self._dictation_paused.is_set() and len(text.strip()) >= 2:
                self._last_user_activity_at = time.monotonic()
                get_os_adapter().type_text(text.strip() + " ")
                self.on_state(OrbState.LISTENING)
                return False

        if len(text.strip()) < 3 or confidence < 0.42:
            logger.info("[IGNORED_NOISE] Comando muito curto ou baixa confiança (conf=%.2f)", confidence)
            self.on_state(OrbState.LISTENING if self._continuous_mode.is_set() else OrbState.SLEEPING)
            return False

        self._last_user_activity_at = time.monotonic()
        self._idle_checkin_sent = False
        self._emit_chat("user", text)

        self.on_state(OrbState.THINKING)
        self._maybe_save_raw_audio(audio)

        self._identity_resolver.enforce_verification = self.enforce_verification
        identity = self._identity_resolver.resolve(audio)
        logger.info(
            "[IDENTITY] role=%s verified=%s method=%s enforce=%s voice_score=%.3f face_score=%.3f reason=%s",
            identity.role,
            identity.verified,
            identity.auth_method,
            self.enforce_verification,
            identity.voice_score,
            identity.face_score,
            identity.reason,
        )
        speaker_verified = identity.verified
        self._last_speaker_verified = speaker_verified
        self._last_speaker_enrolled = identity.voice_enrolled
        self._last_speaker_score = identity.voice_score

        prosody = _extract_voice_prosody(audio, text, self.sample_rate)
        brain_started = time.monotonic()
        resp = self.brain.request(
            {
                "type": "command",
                "text": text,
                "confidence": confidence,
                "speakerVerified": speaker_verified,
                "speakerEnrolled": identity.voice_enrolled,
                "speakerScore": identity.voice_score,
                "faceScore": identity.face_score,
                "actorRole": identity.role,
                "authMethod": identity.auth_method,
                "voiceProsody": prosody,
                "timestamp": datetime.now().isoformat(),
            }
        )
        brain_ms = (time.monotonic() - brain_started) * 1000.0
        self._last_timings["brain_ms"] = brain_ms
        logger.info("[BRAIN] resp=%s", resp)
        interrupted = self._process_brain_response(resp)
        cap_ms = self._last_timings.get("capture_ms", 0.0)
        stt_ms = self._last_timings.get("stt_ms", 0.0)
        tts_ms = self._last_timings.get("tts_ms", 0.0)
        logger.info(
            "[TIMING] capture=%.0fms stt=%.0fms brain=%.0fms tts=%.0fms total=%.0fms",
            cap_ms,
            stt_ms,
            brain_ms,
            tts_ms,
            cap_ms + stt_ms + brain_ms + tts_ms,
        )
        return interrupted

    def _process_brain_response(self, resp: dict[str, Any], *, speak_reply: bool = True) -> bool:
        status = resp.get("status", "error")
        reply = str(resp.get("reply", ""))

        if status == "needs_confirmation":
            interrupted = self._deliver_reply(
                reply or "Confirma esta ação?",
                final_state=OrbState.LISTENING,
                speak_reply=speak_reply,
            )
            if not interrupted:
                self._drain_queue()
            self._typed_confirm_text = ""
            self._typed_confirm_speak = None
            self._typed_confirm_received.clear()
            self._waiting_confirmation.set()
            follow_speak = speak_reply
            try:
                answer_text, _, _ = self._listen_utterance(timeout_sec=10.0 if not speak_reply else 5.5)
                if self._typed_confirm_received.is_set() and self._typed_confirm_text:
                    answer_text = self._typed_confirm_text
                    if self._typed_confirm_speak is not None:
                        follow_speak = self._typed_confirm_speak
            finally:
                self._waiting_confirmation.clear()
                self._typed_confirm_received.clear()
                self._typed_confirm_text = ""
                self._typed_confirm_speak = None
            norm = normalize_pt(answer_text)
            logger.info("[CONFIRM_HEARD] %r", answer_text)
            confirmed = any(w in norm.split() or w in norm for w in CONFIRM_WORDS) and not any(
                w in norm.split() for w in DENY_WORDS
            )
            self.on_state(OrbState.THINKING)
            follow = self.brain.request(
                {
                    "type": "confirm",
                    "requestId": resp.get("requestId"),
                    "confirmed": confirmed,
                }
            )
            return self._process_brain_response(follow, speak_reply=follow_speak)

        if status == "needs_pin":
            action_summary = str(resp.get("actionSummary", resp.get("reply", "Ação sensível")))
            challenge = resp.get("challengePhrase")
            req_id = resp.get("requestId")
            if reply:
                self._deliver_reply(reply, final_state=OrbState.THINKING, speak_reply=speak_reply)
            accepted, pin, challenge_answer = self.request_pin(action_summary, challenge)
            if not accepted and req_id:
                try:
                    pstat = self.brain.request({"type": "pending_status", "requestId": req_id}, timeout=2.0)
                    if pstat.get("status") == "resolved" and isinstance(pstat.get("response"), dict):
                        return self._process_brain_response(pstat["response"], speak_reply=speak_reply)
                except Exception:
                    pass
            pin_ok = bool(accepted and self.vault.verify_pin(pin))
            follow = self.brain.request(
                {
                    "type": "pin_verify",
                    "requestId": req_id,
                    "confirmed": accepted,
                    "pinOk": pin_ok,
                    "challengeAnswer": challenge_answer,
                }
            )
            return self._process_brain_response(follow, speak_reply=speak_reply)

        if status == "offline":
            return self._deliver_reply(
                reply or "Estou offline no momento.",
                final_state=OrbState.OFFLINE,
                speak_reply=speak_reply,
            )
        if status == "rate_limited":
            next_st = OrbState.LISTENING if self._continuous_mode.is_set() else OrbState.SLEEPING
            return self._deliver_reply(
                reply or "Atingi o limite temporário da API do Gemini. Tente novamente em alguns segundos.",
                final_state=next_st,
                speak_reply=speak_reply,
            )
        if status == "needs_info":
            if self.stay_attentive_after_wake:
                self._continuous_mode.set()
            return self._deliver_reply(
                reply or "Pode me passar mais detalhes?",
                final_state=OrbState.LISTENING,
                speak_reply=speak_reply,
            )
        if status in ("error", "denied"):
            next_st = OrbState.LISTENING if self._continuous_mode.is_set() else OrbState.SLEEPING
            return self._deliver_reply(
                reply or "Ação não autorizada.",
                final_state=OrbState.ERROR if not self._continuous_mode.is_set() else next_st,
                speak_reply=speak_reply,
            )

        ctrl = resp.get("controlAction")
        if ctrl == "reply_chat_only":
            self._chat_only_mode = True
            if self.on_reply_mode_changed is not None:
                self.on_reply_mode_changed(False)
            next_st = OrbState.LISTENING if self._continuous_mode.is_set() else OrbState.SLEEPING
            return self._deliver_reply(reply, final_state=next_st, speak_reply=False)
        if ctrl == "reply_voice_on":
            self._chat_only_mode = False
            if self.on_reply_mode_changed is not None:
                self.on_reply_mode_changed(True)
            next_st = OrbState.LISTENING if self._continuous_mode.is_set() else OrbState.SLEEPING
            return self._deliver_reply(reply, final_state=next_st, speak_reply=True)
        if ctrl == "continuous_on":
            self._continuous_mode.set()
            return self._deliver_reply(reply, final_state=OrbState.LISTENING, speak_reply=speak_reply)
        if ctrl == "continuous_off":
            self._continuous_mode.clear()
            return self._deliver_reply(reply, final_state=OrbState.SLEEPING, speak_reply=speak_reply)
        if ctrl in ("media_started", "media_resumed"):
            self._media_playing = True
        elif ctrl == "media_paused":
            self._media_playing = False
        elif ctrl == "tts_speed_slow":
            self.tts.length_scale = 1.45
        elif ctrl == "tts_speed_very_slow":
            self.tts.length_scale = 1.65
        elif ctrl == "tts_speed_normal":
            self.tts.length_scale = 1.0
        elif ctrl == "tts_speed_fast":
            self.tts.length_scale = 0.88

        next_st = OrbState.LISTENING if self._continuous_mode.is_set() else OrbState.SLEEPING
        if ctrl == "tts_pace_once_slow":
            prev_scale = self.tts.length_scale
            self.tts.length_scale = max(prev_scale, 1.50)
            try:
                interrupted = self._deliver_reply(reply, final_state=next_st, speak_reply=speak_reply)
            finally:
                self.tts.length_scale = prev_scale
            return interrupted

        interrupted = self._deliver_reply(reply, final_state=next_st, speak_reply=speak_reply)
        if ctrl == "quit_app" and self.on_quit_app is not None:
            self.on_quit_app()
        return interrupted

    def _capture_barge_in_followup(self) -> bool:
        """Immediately capture and process the interrupting utterance without draining queued audio."""
        self.on_state(OrbState.LISTENING)
        text, conf, audio = self._listen_utterance(
            timeout_sec=self.listen_timeout_sec,
            preroll_chunks=None,
        )
        if not text:
            return False
        return self._handle_command(text, conf, audio)

    def _get_wake_greeting(self) -> str:
        """Fetch dynamic Jarvis greeting/briefing from Brain with instant offline fallback."""
        is_first = not self._has_greeted_session
        self._has_greeted_session = True
        if self.dynamic_greeting_enabled and self.brain is not None and getattr(self.brain, "is_connected", False):
            try:
                resp = self.brain.request(
                    {
                        "type": "wake_greeting",
                        "isFirstWake": is_first,
                        "ownerName": self.owner_name,
                    },
                    timeout=4.5,
                )
                if resp.get("status") == "ok" and resp.get("isGreeting") and resp.get("reply"):
                    return str(resp["reply"]).strip()
            except Exception as exc:
                logger.debug("[WAKE_GREETING] Fallback local: %s", exc)
        return build_time_greeting(self.owner_name)

    def _activate_listening(self, include_preroll: bool, from_wake_word: bool = False) -> None:
        self._last_user_activity_at = time.monotonic()
        self._idle_checkin_sent = False
        if self.stay_attentive_after_wake:
            self._continuous_mode.set()
        self.on_state(OrbState.LISTENING)

        continued_chunks: list[np.ndarray] = []
        user_continuing_speech = False
        if from_wake_word:
            # Check briefly (~220ms) if user kept speaking continuously right after "Ônix, ..."
            probe_until = time.monotonic() + 0.22
            voiced_hits = 0
            while not self._stop_event.is_set() and time.monotonic() < probe_until:
                try:
                    c = self._queue.get(timeout=0.04)
                except queue.Empty:
                    continue
                if c is None:
                    break
                continued_chunks.append(c)
                is_v, _ = self._vad.is_speech(c, fallback_rms_thresh=0.045)
                if is_v:
                    voiced_hits += 1
            user_continuing_speech = voiced_hits >= 2

        if user_continuing_speech:
            logger.info("[WAKE] Fala contínua detectada (%d chunks); pulando saudação.", len(continued_chunks))
            preroll = list(continued_chunks)
        else:
            self._is_speaking.set()
            try:
                play_listening_chime()
                time.sleep(0.06)
                self._drain_queue()
            finally:
                self._is_speaking.clear()
            greeting_text = self._get_wake_greeting()
            greeting_interrupted = self._speak(greeting_text, final_state=OrbState.LISTENING)
            preroll = (
                list(continued_chunks) + list(self._preroll)
                if (include_preroll and not greeting_interrupted)
                else []
            )

        text, conf, audio = self._listen_utterance(
            timeout_sec=self.listen_timeout_sec,
            preroll_chunks=preroll,
        )
        interrupted = False
        if text:
            interrupted = self._handle_command(text, conf, audio)
        else:
            logger.info("[LISTEN_TIMEOUT] Nenhuma fala detectada após ativação.")
            self.on_state(OrbState.LISTENING if self._continuous_mode.is_set() else OrbState.SLEEPING)
        while interrupted and not self._stop_event.is_set():
            interrupted = self._capture_barge_in_followup()
        if not interrupted:
            time.sleep(0.35)
            self._preroll.clear()
            self._drain_queue()
            self.vosk.reset_wake()

    def _is_in_quiet_hours(self, now: datetime | None = None) -> bool:
        def _to_min(hhmm: str) -> int | None:
            parts = str(hhmm or "").strip().split(":")
            if len(parts) != 2 or not (parts[0].isdigit() and parts[1].isdigit()):
                return None
            h, m = int(parts[0]), int(parts[1])
            if not (0 <= h <= 23 and 0 <= m <= 59):
                return None
            return h * 60 + m

        start = _to_min(self.quiet_hours_start)
        end = _to_min(self.quiet_hours_end)
        if start is None or end is None or start == end:
            return False
        dt = now or datetime.now()
        cur = dt.hour * 60 + dt.minute
        if start < end:
            return start <= cur < end
        return cur >= start or cur < end

    def _run(self) -> None:
        last_notif_poll = 0.0
        last_health_recover = 0.0
        while not self._stop_event.is_set():
            try:
                now = time.monotonic()
                if now - last_health_recover >= 3.0:
                    last_health_recover = now
                    if self.mic_monitor is not None:
                        self.mic_monitor.ensure_alive()
                    if not self.brain.is_connected:
                        self.brain.connect(timeout=1.5)
                if (
                    self.proactivity_enabled
                    and self.idle_checkin_enabled
                    and self.idle_checkin_sec > 0
                    and not self._is_in_quiet_hours()
                    and (self.mic_monitor is None or not self.mic_monitor.is_paused)
                    and not self._idle_checkin_sent
                    and (now - self._last_user_activity_at) >= self.idle_checkin_sec
                ):
                    self._idle_checkin_sent = True
                    msg = build_empathetic_checkin(self.owner_name, self._checkin_idx)
                    self._checkin_idx += 1
                    play_listening_chime()
                    if self.stay_attentive_after_wake:
                        self._continuous_mode.set()
                    interrupted = self._speak(
                        msg,
                        final_state=OrbState.LISTENING if self._continuous_mode.is_set() else OrbState.SLEEPING,
                    )
                    self._last_user_activity_at = time.monotonic()
                    while interrupted and not self._stop_event.is_set():
                        interrupted = self._capture_barge_in_followup()
                if now - last_notif_poll >= 1.5 and self.brain.is_connected:
                    last_notif_poll = now
                    resp = self.brain.request({"type": "poll_notifications"}, timeout=1.5)
                    for alert in resp.get("notifications") or []:
                        play_listening_chime()
                        interrupted = self._speak(str(alert), final_state=OrbState.LISTENING if self._continuous_mode.is_set() else OrbState.SLEEPING)
                        while interrupted and not self._stop_event.is_set():
                            interrupted = self._capture_barge_in_followup()

                if self._continuous_mode.is_set():
                    if self.conversation_window_sec > 0 and (now - self._last_user_activity_at) >= self.conversation_window_sec:
                        logger.info(
                            "[CONVERSATION_WINDOW] Janela de %.0fs expirada; voltando ao modo de espera.",
                            self.conversation_window_sec,
                        )
                        self._continuous_mode.clear()
                        self.on_state(OrbState.SLEEPING)
                        self._preroll.clear()
                        self._drain_queue()
                        self.vosk.reset_wake()
                        continue
                    if self._can_use_gemini_live():
                        started_at = time.monotonic()
                        live_ok = self.gemini_live.run_session_sync(
                            audio_queue=self._queue,
                            stop_event=self._stop_event,
                            should_continue=self._continuous_mode.is_set,
                        )
                        if time.monotonic() - started_at >= 15.0:
                            self._live_backoff_sec = 0.0
                        if self._stop_event.is_set() or not self._continuous_mode.is_set():
                            continue
                        if live_ok:
                            self._live_backoff_sec = (
                                2.0
                                if self._live_backoff_sec <= 0.0
                                else min(30.0, self._live_backoff_sec * 2.0)
                            )
                            self._live_retry_after = time.monotonic() + self._live_backoff_sec
                            logger.info(
                                "[LIVE_RECONNECT_BACKOFF] Sessão Live encerrada (%s); aguardando %.1fs.",
                                getattr(self.gemini_live, "last_close_reason", "completed"),
                                self._live_backoff_sec,
                            )
                        else:
                            self._live_backoff_sec = (
                                15.0
                                if self._live_backoff_sec < 15.0
                                else min(60.0, self._live_backoff_sec * 2.0)
                            )
                            self._live_retry_after = time.monotonic() + self._live_backoff_sec
                            logger.warning(
                                "[LIVE_FALLBACK] Alternando para pipeline local Vosk/Whisper/Piper (retry em %.1fs).",
                                self._live_backoff_sec,
                            )
                        self._preroll.clear()
                        self._drain_queue()
                    self.on_state(OrbState.LISTENING)
                    text, conf, audio = self._listen_utterance(
                        timeout_sec=8.0,
                        preroll_chunks=None,
                    )
                    if not self._continuous_mode.is_set() or self._stop_event.is_set():
                        continue
                    interrupted = False
                    if text:
                        interrupted = self._handle_command(text, conf, audio)
                    while interrupted and not self._stop_event.is_set():
                        interrupted = self._capture_barge_in_followup()
                    if not interrupted:
                        self._preroll.clear()
                        self._drain_queue()
                    continue

                if self._manual_trigger.is_set():
                    self._manual_trigger.clear()
                    self._drain_queue()
                    if self.vosk.is_ready:
                        logger.info("[WAKE] Acionamento manual pelo usuário")
                        self._activate_listening(include_preroll=False)
                    else:
                        self._speak("Modelo de voz offline não carregado.", final_state=OrbState.ERROR)
                    continue

                try:
                    chunk = self._queue.get(timeout=0.15)
                except queue.Empty:
                    continue
                if chunk is None:
                    break
                self._preroll.append(chunk)
                if not self.vosk.is_ready:
                    continue

                wake_hit = self.vosk.process_wake_chunk(chunk)
                if wake_hit == "emergency":
                    logger.info("[EMERGENCY] Frase de emergência detectada")
                    self._continuous_mode.clear()
                    stop_tts = getattr(self.tts, "stop", None)
                    if callable(stop_tts):
                        try:
                            stop_tts()
                        except Exception:
                            pass
                    if self.gemini_live is not None:
                        try:
                            self.gemini_live.stop()
                        except Exception:
                            pass
                    if self.emergency_controller is not None:
                        self.emergency_controller.trigger(reason="wake_emergency")
                    self.on_emergency_pause()
                    self._preroll.clear()
                    self._drain_queue()
                    continue
                if wake_hit == "wake":
                    # Require actual voice energy in preroll to prevent silent room noise triggers
                    recent = list(self._preroll)[-20:]
                    peak_rms = max(
                        (compute_normalized_rms(c, noise_floor=0.002, gain=12.0) for c in recent),
                        default=0.0,
                    )
                    if peak_rms < 0.008:
                        logger.info("[WAKE_IGNORED] Energia muito baixa (rms=%.3f)", peak_rms)
                        self._preroll.clear()
                        self.vosk.reset_wake()
                        continue
                    logger.info("[WAKE] Palavra de ativação detectada (rms=%.3f)", peak_rms)
                    self._activate_listening(include_preroll=False, from_wake_word=True)
            except Exception as exc:
                logger.exception("[PIPELINE_ERROR] %s", exc)
                self.on_state(OrbState.ERROR)
                time.sleep(0.4)
                self.on_state(OrbState.SLEEPING)
