"""Offline-first voice pipeline: wake word -> Vosk STT -> speaker verify -> Brain -> Piper TTS."""

from __future__ import annotations

import queue
import threading
import time
import wave
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from typing import Any

import numpy as np

from python.audio.mic_monitor import MicMonitor, compute_normalized_rms
from python.audio.tts_piper import PiperTTS
from python.bridge.ws_client import BrainClient
from python.security.vault import SecretVault
from python.stt.vosk_engine import VoskEngine, normalize_pt
from python.ui.states import OrbState
from python.voiceprint.speaker_id import SpeakerVerifier

CONFIRM_WORDS = ("sim", "confirmo", "confirmar", "pode", "positivo", "autorizo", "ok")
DENY_WORDS = ("nao", "cancelar", "cancela", "negativo", "pare")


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
    ) -> None:
        self.config = config
        self.mic_monitor = mic_monitor
        self.vosk = vosk_engine
        self.verifier = speaker_verifier
        self.tts = tts
        self.brain = brain_client
        self.vault = vault
        self.on_state = on_state
        self.on_speaking_level = on_speaking_level
        self.on_emergency_pause = on_emergency_pause
        self.request_pin = request_pin

        stt_cfg = config.get("stt", {})
        self.listen_timeout_sec = float(stt_cfg.get("listen_timeout_sec", 7.0))
        self.silence_end_sec = float(stt_cfg.get("silence_end_sec", 1.2))
        self.emergency_phrase = normalize_pt(str(stt_cfg.get("emergency_phrase", "silêncio total")))

        priv_cfg = config.get("privacy", {})
        self.record_raw_audio = bool(priv_cfg.get("record_raw_audio", False))
        self.raw_audio_dir = Path(str(priv_cfg.get("raw_audio_dir", "data/recordings")))

        vp_cfg = config.get("voiceprint", {})
        self.enforce_verification = bool(vp_cfg.get("enforce_verification", True))

        self._queue: queue.Queue[np.ndarray | None] = queue.Queue(maxsize=128)
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None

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
        if self.mic_monitor is not None:
            self.mic_monitor.set_chunk_callback(None)
        try:
            self._queue.put_nowait(None)
        except queue.Full:
            pass
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None

    def _enqueue_chunk(self, chunk: np.ndarray) -> None:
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

    def _listen_utterance(self, timeout_sec: float) -> tuple[str, float, np.ndarray]:
        self.vosk.start_command_capture()
        buffers: list[np.ndarray] = []
        started = time.monotonic()
        last_speech = started
        heard_speech = False

        while not self._stop_event.is_set():
            now = time.monotonic()
            if now - started >= timeout_sec:
                break
            if heard_speech and (now - last_speech) >= self.silence_end_sec:
                break
            try:
                chunk = self._queue.get(timeout=0.1)
            except queue.Empty:
                continue
            if chunk is None:
                break
            buffers.append(chunk)
            if compute_normalized_rms(chunk, noise_floor=0.008, gain=8.0) > 0.05:
                heard_speech = True
                last_speech = time.monotonic()

            res = self.vosk.process_command_chunk(chunk)
            if res is not None and res.text:
                audio = np.concatenate(buffers) if buffers else np.zeros(0, dtype=np.float32)
                return res.text, res.confidence, audio

        final_res = self.vosk.finish_command_capture()
        audio = np.concatenate(buffers) if buffers else np.zeros(0, dtype=np.float32)
        return final_res.text, final_res.confidence, audio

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

    def _speak(self, text: str, final_state: OrbState = OrbState.SLEEPING) -> None:
        if not text:
            self.on_state(final_state)
            return
        if self.tts.is_ready:
            self.on_state(OrbState.SPEAKING)
            self.tts.speak(text, on_level=self.on_speaking_level)
        self.on_speaking_level(0.0)
        self.on_state(final_state)

    def _handle_command(self, text: str, confidence: float, audio: np.ndarray) -> None:
        if self.emergency_phrase in normalize_pt(text):
            self.on_emergency_pause()
            return

        self.on_state(OrbState.THINKING)
        self._maybe_save_raw_audio(audio)

        vr = self.verifier.verify(audio)
        speaker_verified = vr.verified if (vr.enrolled and self.enforce_verification) else (not self.enforce_verification or not vr.enrolled)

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
        self._process_brain_response(resp)

    def _process_brain_response(self, resp: dict[str, Any]) -> None:
        status = resp.get("status", "error")
        reply = str(resp.get("reply", ""))

        if status == "needs_confirmation":
            self._speak(reply or "Confirma esta ação?", final_state=OrbState.LISTENING)
            self._drain_queue()
            answer_text, _, _ = self._listen_utterance(timeout_sec=5.0)
            norm = normalize_pt(answer_text)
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
            self._process_brain_response(follow)
            return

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
            self._process_brain_response(follow)
            return

        if status == "offline":
            self._speak(reply or "Estou offline no momento.", final_state=OrbState.OFFLINE)
            return
        if status in ("error", "denied"):
            self._speak(reply or "Ação não autorizada.", final_state=OrbState.ERROR)
            return
        self._speak(reply, final_state=OrbState.SLEEPING)

    def _run(self) -> None:
        while not self._stop_event.is_set():
            try:
                chunk = self._queue.get(timeout=0.2)
            except queue.Empty:
                continue
            if chunk is None:
                break
            if not self.vosk.is_ready:
                continue

            wake_hit = self.vosk.process_wake_chunk(chunk)
            if wake_hit == "emergency":
                self.on_emergency_pause()
                self._drain_queue()
                continue
            if wake_hit == "wake":
                self.on_state(OrbState.LISTENING)
                self._drain_queue()
                text, conf, audio = self._listen_utterance(timeout_sec=self.listen_timeout_sec)
                if text:
                    self._handle_command(text, conf, audio)
                else:
                    self.on_state(OrbState.SLEEPING)
                self._drain_queue()
