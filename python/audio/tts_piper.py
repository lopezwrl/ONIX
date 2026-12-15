"""Offline Portuguese TTS with Piper and live RMS pulse callback."""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np
import sounddevice as sd

from python.audio.mic_monitor import (
    AUDIO_DEVICE_LOCK,
    compute_normalized_rms,
    refresh_audio_devices,
    register_output_stream,
)

logger = logging.getLogger("assistente.tts")


def _load_piper_classes() -> tuple[Any, Any | None]:
    """Import PiperVoice and SynthesisConfig from piper_tts (with fallback to piper)."""
    try:
        from piper_tts import PiperVoice, SynthesisConfig

        return PiperVoice, SynthesisConfig
    except ImportError:
        try:
            from piper import PiperVoice, SynthesisConfig

            return PiperVoice, SynthesisConfig
        except ImportError:
            from piper import PiperVoice

            return PiperVoice, None


class PiperTTS:
    """Synthesizes speech offline via Piper and drives orb pulse while speaking."""

    def __init__(
        self,
        model_path: str | Path,
        config_path: str | Path | None = None,
        speaker_id: int = 0,
        length_scale: float = 1.0,
    ) -> None:
        self.model_path = Path(model_path)
        self.config_path = Path(config_path) if config_path else Path(f"{model_path}.json")
        self.speaker_id = int(speaker_id)
        self.length_scale = float(length_scale)
        self._voice: Any = None
        self._lock = threading.Lock()
        self._abort_event = threading.Event()

    def stop(self) -> None:
        """Immediately abort ongoing TTS playback (barge-in)."""
        self._abort_event.set()

    @property
    def is_ready(self) -> bool:
        return self._voice is not None

    def load(self) -> bool:
        if not self.model_path.exists():
            return False
        PiperVoice, _ = _load_piper_classes()

        cfg = str(self.config_path) if self.config_path.exists() else None
        self._voice = PiperVoice.load(str(self.model_path), config_path=cfg, use_cuda=False)
        return True

    def _build_synthesis_config(self) -> Any | None:
        try:
            _, SynthesisConfig = _load_piper_classes()
        except ImportError:
            return None
        if SynthesisConfig is None:
            return None
        return SynthesisConfig(
            speaker_id=self.speaker_id,
            length_scale=self.length_scale,
            sentence_silence=0.45 if self.length_scale >= 1.25 else 0.15,
        )

    def synthesize_pcm(self, text: str) -> tuple[np.ndarray, int]:
        """Synthesize text into (float32 mono samples, sample_rate), honoring '...' pauses."""
        if self._voice is None:
            raise RuntimeError("Modelo Piper TTS não carregado.")

        chunks: list[np.ndarray] = []
        sample_rate = 22050
        syn_cfg = self._build_synthesis_config()
        segments = [seg.strip() for seg in str(text or "").split("...") if seg.strip()] or [str(text or "")]
        pause_sec = 0.55 if self.length_scale >= 1.25 else 0.32

        for idx, seg_text in enumerate(segments):
            stream_iter = (
                self._voice.synthesize(seg_text, syn_config=syn_cfg)
                if syn_cfg is not None
                else self._voice.synthesize(seg_text)
            )
            for audio_chunk in stream_iter:
                if hasattr(audio_chunk, "sample_rate"):
                    sample_rate = int(audio_chunk.sample_rate)
                if hasattr(audio_chunk, "audio_float_array"):
                    chunks.append(np.asarray(audio_chunk.audio_float_array, dtype=np.float32))
                elif hasattr(audio_chunk, "audio_int16_array"):
                    arr = np.asarray(audio_chunk.audio_int16_array, dtype=np.float32) / 32768.0
                    chunks.append(arr)
                elif isinstance(audio_chunk, (bytes, bytearray)):
                    arr = np.frombuffer(audio_chunk, dtype=np.int16).astype(np.float32) / 32768.0
                    chunks.append(arr)
            if idx < len(segments) - 1 and chunks:
                chunks.append(np.zeros(int(sample_rate * pause_sec), dtype=np.float32))

        if not chunks:
            return np.zeros(0, dtype=np.float32), sample_rate
        return np.concatenate(chunks), sample_rate

    def speak(
        self,
        text: str,
        on_level: Callable[[float], None] | None = None,
    ) -> bool:
        """Speak text synchronously and emit RMS levels for orb animation."""
        clean = text.strip()
        if not clean or self._voice is None:
            return False

        with self._lock:
            self._abort_event.clear()
            samples, sample_rate = self.synthesize_pcm(clean)
            if samples.size == 0:
                return False

            block = max(256, int(sample_rate / 30))
            pos = 0

            def _play_chunked() -> None:
                nonlocal pos
                with AUDIO_DEVICE_LOCK:
                    cm = sd.OutputStream(samplerate=sample_rate, channels=1, dtype="float32")
                    out = cm.__enter__()
                    register_output_stream(1)
                try:
                    while pos < samples.size and not self._abort_event.is_set():
                        chunk = samples[pos : pos + block]
                        if on_level is not None:
                            level = compute_normalized_rms(chunk, noise_floor=0.002, gain=5.0)
                            on_level(level)
                        out.write(chunk.reshape(-1, 1))
                        pos += block
                finally:
                    with AUDIO_DEVICE_LOCK:
                        register_output_stream(-1)
                        try:
                            cm.__exit__(None, None, None)
                        except Exception:
                            pass
                    if on_level is not None:
                        on_level(0.0)

            try:
                _play_chunked()
            except Exception as exc:
                if self._abort_event.is_set():
                    return False
                logger.warning("[TTS] Falha no dispositivo de saída (%s); redetectando dispositivos.", exc)
                refresh_audio_devices()
                try:
                    _play_chunked()
                except Exception as retry_exc:
                    logger.warning("[TTS] Falha persistente no dispositivo de saída após retry: %s", retry_exc)
                    return False
            return not self._abort_event.is_set()
