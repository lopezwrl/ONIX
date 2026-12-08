"""Offline-first voice pipeline: wake word -> chime -> Vosk STT -> speaker verify -> Brain -> Piper TTS."""

from __future__ import annotations

import collections
import logging
import queue
import threading
import time
import wave
from collections.abc import Callable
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
from python.stt.vosk_engine import VoskEngine, normalize_pt
from python.stt.whisper_engine import WhisperEngine
from python.ui.states import OrbState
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
        gemini_live: GeminiLiveAssistant | None = None,
        emergency_controller: EmergencyStopController | None = None,
    ) -> None:
        self.config = config
        self.mic_monitor = mic_monitor
        self.vosk = vosk_engine
        self.whisper = whisper_engine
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

        stt_cfg = config.get("stt", {})
        self.listen_timeout_sec = float(stt_cfg.get("listen_timeout_sec", 25.0))
        self.silence_end_sec = float(stt_cfg.get("silence_end_sec", 0.8))
        self.max_utterance_sec = float(stt_cfg.get("max_utterance_sec", 30.0))
        self.preroll_ms = int(stt_cfg.get("preroll_ms", 300))
        self.conversation_window_sec = float(stt_cfg.get("conversation_window_sec", 30.0))
        self.tts_mute_cooldown_sec = float(stt_cfg.get("tts_mute_cooldown_sec", 0.30))
        self.stay_attentive_after_wake = bool(stt_cfg.get("stay_attentive_after_wake", True))
        self.idle_checkin_sec = float(stt_cfg.get("idle_checkin_sec", 180.0))
        self.owner_name = str(config.get("profile", {}).get("owner_name", "Loreny"))
        self.barge_in_enabled = bool(stt_cfg.get("barge_in_enabled", True))
        self.emergency_phrase = normalize_pt(str(stt_cfg.get("emergency_phrase", "silêncio total")))

        priv_cfg = config.get("privacy", {})
        self.record_raw_audio = bool(priv_cfg.get("record_raw_audio", False))
        self.raw_audio_dir = Path(str(priv_cfg.get("raw_audio_dir", "data/recordings")))

        vp_cfg = config.get("voiceprint", {})
        self.enforce_verification = bool(vp_cfg.get("enforce_verification", True))

        sample_rate = int(config.get("audio", {}).get("sample_rate", 16000))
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
                mic_lvl = compute_normalized_rms(chunk, noise_floor=0.004, gain=10.0)
                # Require sustained speech clearly louder than speaker playback to avoid self-echo
                threshold = max(0.45, self._speaking_out_level * 1.80 + 0.25)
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
                if partial and partial != last_partial:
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

        if not heard_speech or (voiced_chunks < 3 and not vosk_text):
            self._last_timings = {"capture_ms": capture_ms, "stt_ms": 0.0}
            return "", 0.0, audio

        # Fast-path (<50ms): if Vosk already nailed a core local command, skip Whisper
        if vosk_text and vosk_conf >= 0.80 and any(p in vosk_norm for p in FAST_VOSK_PHRASES):
            self._last_timings = {"capture_ms": capture_ms, "stt_ms": 0.0}
            return vosk_text, vosk_conf, audio

        # Prefer high-accuracy offline faster-whisper when loaded (understands WhatsApp, Gmail, normal voice)
        stt_started = time.monotonic()
        if self.whisper is not None and self.whisper.is_ready and audio.size >= 4000:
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

    def _speak(self, text: str, final_state: OrbState = OrbState.SLEEPING) -> bool:
        if not text:
            self.on_state(final_state)
            return False
        logger.info("[SPEAK] %s", text)
        self._barge_in_hits = 0
        self._barge_in_triggered.clear()
        self._speaking_out_level = 0.0
        tts_started = time.monotonic()
        self._is_speaking.set()
        interrupted = False
        try:
            if self.tts.is_ready:
                self.on_state(OrbState.SPEAKING)

                def _track_level(lvl: float) -> None:
                    self._speaking_out_level = lvl
                    self.on_speaking_level(lvl)

                completed = self.tts.speak(text, on_level=_track_level)
                interrupted = not completed and self._barge_in_triggered.is_set()
        except Exception as exc:
            logger.exception("[TTS_ERROR] %s", exc)
        finally:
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
            self.on_state(OrbState.SLEEPING)
            return False

        self._last_user_activity_at = time.monotonic()
        self._idle_checkin_sent = False

        self.on_state(OrbState.THINKING)
        self._maybe_save_raw_audio(audio)

        vr = self.verifier.verify(audio)
        logger.info(
            "[VOICEPRINT] enrolled=%s verified=%s enforce=%s score=%.3f reason=%s",
            vr.enrolled,
            vr.verified,
            self.enforce_verification,
            vr.score,
            vr.reason,
        )
        speaker_verified = (
            vr.verified
            if (vr.enrolled and self.enforce_verification)
            else True
        )
        self._last_speaker_verified = speaker_verified
        self._last_speaker_enrolled = vr.enrolled
        self._last_speaker_score = vr.score

        brain_started = time.monotonic()
        resp = self.brain.request(
            {
                "type": "command",
                "text": text,
                "confidence": confidence,
                "speakerVerified": speaker_verified,
                "speakerEnrolled": vr.enrolled,
                "speakerScore": vr.score,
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

    def _process_brain_response(self, resp: dict[str, Any]) -> bool:
        status = resp.get("status", "error")
        reply = str(resp.get("reply", ""))

        if status == "needs_confirmation":
            interrupted = self._speak(reply or "Confirma esta ação?", final_state=OrbState.LISTENING)
            if not interrupted:
                self._drain_queue()
            answer_text, _, _ = self._listen_utterance(timeout_sec=5.5)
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
            return self._process_brain_response(follow)

        if status == "needs_pin":
            action_summary = str(resp.get("actionSummary", resp.get("reply", "Ação sensível")))
            challenge = resp.get("challengePhrase")
            if reply:
                self._speak(reply, final_state=OrbState.THINKING)
            accepted, pin, challenge_answer = self.request_pin(action_summary, challenge)
            pin_ok = bool(accepted and self.vault.verify_pin(pin))
            follow = self.brain.request(
                {
                    "type": "pin_verify",
                    "requestId": resp.get("requestId"),
                    "confirmed": accepted,
                    "pinOk": pin_ok,
                    "challengeAnswer": challenge_answer,
                }
            )
            return self._process_brain_response(follow)

        if status == "offline":
            return self._speak(reply or "Estou offline no momento.", final_state=OrbState.OFFLINE)
        if status in ("error", "denied"):
            next_st = OrbState.LISTENING if self._continuous_mode.is_set() else OrbState.SLEEPING
            return self._speak(reply or "Ação não autorizada.", final_state=OrbState.ERROR if not self._continuous_mode.is_set() else next_st)

        ctrl = resp.get("controlAction")
        if ctrl == "continuous_on":
            self._continuous_mode.set()
            return self._speak(reply, final_state=OrbState.LISTENING)
        if ctrl == "continuous_off":
            self._continuous_mode.clear()
            return self._speak(reply, final_state=OrbState.SLEEPING)

        next_st = OrbState.LISTENING if self._continuous_mode.is_set() else OrbState.SLEEPING
        interrupted = self._speak(reply, final_state=next_st)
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

    def _activate_listening(self, include_preroll: bool) -> None:
        self._last_user_activity_at = time.monotonic()
        self._idle_checkin_sent = False
        if self.stay_attentive_after_wake:
            self._continuous_mode.set()
        self.on_state(OrbState.LISTENING)
        self._is_speaking.set()
        try:
            play_listening_chime()
            time.sleep(0.08)
            self._drain_queue()
        finally:
            self._is_speaking.clear()
        greeting_interrupted = self._speak(build_time_greeting(self.owner_name), final_state=OrbState.LISTENING)
        preroll = list(self._preroll) if (include_preroll and not greeting_interrupted) else []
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
                    self.idle_checkin_sec > 0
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
                    if peak_rms < 0.018:
                        logger.info("[WAKE_IGNORED] Energia muito baixa (rms=%.3f)", peak_rms)
                        self._preroll.clear()
                        self.vosk.reset_wake()
                        continue
                    logger.info("[WAKE] Palavra de ativação detectada (rms=%.3f)", peak_rms)
                    self._activate_listening(include_preroll=False)
            except Exception as exc:
                logger.exception("[PIPELINE_ERROR] %s", exc)
                self.on_state(OrbState.ERROR)
                time.sleep(0.4)
                self.on_state(OrbState.SLEEPING)
