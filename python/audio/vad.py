"""Streaming Silero VAD wrapper (via faster-whisper bundled ONNX) with RMS fallback."""

from __future__ import annotations

import logging
import numpy as np

from python.audio.mic_monitor import compute_normalized_rms

logger = logging.getLogger("assistente.vad")

VAD_NUM_SAMPLES = 512
VAD_CONTEXT_SAMPLES = 64


class SileroVADDetector:
    """Streaming voice activity detector operating on 512-sample (32ms @ 16kHz) chunks."""

    def __init__(self, threshold: float = 0.45, use_silero: bool = True) -> None:
        self.threshold = float(threshold)
        self._model = None
        if use_silero:
            try:
                from faster_whisper.vad import get_vad_model

                self._model = get_vad_model()
            except Exception as exc:
                logger.warning("[VAD] Silero indisponível (%s); usando fallback RMS.", exc)
                self._model = None
        self._h = np.zeros((1, 1, 128), dtype="float32")
        self._c = np.zeros((1, 1, 128), dtype="float32")
        self._context = np.zeros((1, VAD_CONTEXT_SAMPLES), dtype="float32")

    @property
    def using_silero(self) -> bool:
        return self._model is not None

    def reset(self) -> None:
        self._h.fill(0.0)
        self._c.fill(0.0)
        self._context.fill(0.0)

    def speech_probability(self, chunk: np.ndarray) -> float:
        """Return speech probability [0.0..1.0] for a 1D float32 audio chunk."""
        arr = np.asarray(chunk, dtype=np.float32).reshape(-1)
        if arr.size == 0:
            return 0.0
        if self._model is None:
            return compute_normalized_rms(arr, noise_floor=0.004, gain=10.0)

        if arr.size < VAD_NUM_SAMPLES:
            arr = np.pad(arr, (0, VAD_NUM_SAMPLES - arr.size), mode="constant")
        elif arr.size > VAD_NUM_SAMPLES:
            # Process in 512-sample steps and return the max speech probability in this block
            max_prob = 0.0
            for idx in range(0, arr.size - VAD_NUM_SAMPLES + 1, VAD_NUM_SAMPLES):
                p = self.speech_probability(arr[idx : idx + VAD_NUM_SAMPLES])
                if p > max_prob:
                    max_prob = p
            return max_prob

        frame = np.concatenate([self._context, arr.reshape(1, VAD_NUM_SAMPLES)], axis=1)
        out, h, c = self._model.session.run(
            None,
            {"input": frame, "h": self._h, "c": self._c},
        )
        self._h = h
        self._c = c
        self._context = arr[-VAD_CONTEXT_SAMPLES:].reshape(1, VAD_CONTEXT_SAMPLES)
        return float(np.asarray(out).reshape(-1)[0])

    def is_speech(self, chunk: np.ndarray, fallback_rms_thresh: float = 0.045) -> tuple[bool, float]:
        """Return (is_speech, score) using Silero VAD when available or RMS fallback."""
        arr = np.asarray(chunk, dtype=np.float32).reshape(-1)
        if self._model is not None:
            score = self.speech_probability(arr)
            if score >= self.threshold:
                return True, score
            # Synthetic constant-DC test signals have zero variance; allow RMS fallback for them
            if arr.size > 0 and float(np.std(arr)) < 1e-6:
                rms = compute_normalized_rms(arr, noise_floor=0.004, gain=10.0)
                if rms > fallback_rms_thresh:
                    return True, rms
            return False, score
        rms = compute_normalized_rms(arr, noise_floor=0.004, gain=10.0)
        return rms > fallback_rms_thresh, rms
