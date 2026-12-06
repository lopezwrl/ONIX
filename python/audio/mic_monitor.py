"""Lightweight microphone RMS monitor with exponential smoothing."""

from __future__ import annotations

import math
import threading
import time
from collections.abc import Callable
from typing import Any

import numpy as np
import sounddevice as sd


def compute_normalized_rms(
    samples: np.ndarray,
    noise_floor: float = 0.005,
    gain: float = 8.0,
) -> float:
    """Compute normalized RMS amplitude in [0.0, 1.0] from float audio samples."""
    if samples.size == 0:
        return 0.0
    rms = float(np.sqrt(np.mean(np.square(samples, dtype=np.float32))))
    if not math.isfinite(rms):
        return 0.0
    adjusted = max(0.0, rms - noise_floor) * gain
    return min(1.0, adjusted)


class MicMonitor:
    """Reads microphone audio in real time and exposes a smoothed RMS level."""

    def __init__(
        self,
        sample_rate: int = 16000,
        block_size: int = 512,
        smoothing: float = 0.25,
        gain: float = 8.0,
        noise_floor: float = 0.005,
        device: int | str | None = None,
    ) -> None:
        self.sample_rate = sample_rate
        self.block_size = block_size
        self.smoothing = max(0.01, min(1.0, smoothing))
        self.gain = gain
        self.noise_floor = noise_floor
        self.device = device

        self._lock = threading.Lock()
        self._smoothed_level: float = 0.0
        self._last_error: str | None = None
        self._stream: sd.InputStream | None = None
        self._paused: bool = False
        self._last_callback_at: float = 0.0
        self._chunk_callback: Callable[[np.ndarray], None] | None = None

    def set_chunk_callback(self, callback: Callable[[np.ndarray], None] | None) -> None:
        """Register an optional listener receiving mono float32 audio chunks."""
        with self._lock:
            self._chunk_callback = callback

    def _audio_callback(
        self,
        indata: np.ndarray,
        frames: int,
        time_info: Any,
        status: sd.CallbackFlags,
    ) -> None:
        del frames, time_info
        if status:
            with self._lock:
                self._last_error = str(status)
        mono = indata[:, 0] if indata.ndim > 1 else indata
        level = compute_normalized_rms(
            mono,
            noise_floor=self.noise_floor,
            gain=self.gain,
        )
        with self._lock:
            self._last_callback_at = time.monotonic()
            self._smoothed_level = (
                self.smoothing * level + (1.0 - self.smoothing) * self._smoothed_level
            )
            cb = self._chunk_callback
        if cb is not None:
            cb(mono.copy())

    def start(self) -> bool:
        """Start microphone input stream. Returns False if unavailable."""
        if self._stream is not None:
            return True
        try:
            self._stream = sd.InputStream(
                samplerate=self.sample_rate,
                blocksize=self.block_size,
                channels=1,
                dtype="float32",
                device=self.device,
                callback=self._audio_callback,
            )
            self._stream.start()
            with self._lock:
                self._last_error = None
                self._paused = False
                self._last_callback_at = time.monotonic()
            return True
        except Exception as exc:
            self._stream = None
            with self._lock:
                self._last_error = str(exc)
            return False

    def stop(self) -> None:
        """Stop and close the microphone stream."""
        if self._stream is not None:
            try:
                self._stream.stop()
                self._stream.close()
            finally:
                self._stream = None
        with self._lock:
            self._smoothed_level = 0.0

    def pause(self) -> None:
        """Pause microphone capture to save CPU and respect privacy."""
        self.stop()
        with self._lock:
            self._paused = True

    def resume(self) -> bool:
        """Resume microphone capture."""
        with self._lock:
            self._paused = False
        return self.start()

    @property
    def is_paused(self) -> bool:
        with self._lock:
            return self._paused

    @property
    def last_error(self) -> str | None:
        with self._lock:
            return self._last_error

    def get_level(self) -> float:
        """Return current smoothed RMS level in [0.0, 1.0]."""
        with self._lock:
            return self._smoothed_level

    def ensure_alive(self, stale_after_sec: float = 4.0) -> bool:
        """Restart the input stream if Windows sleep/lock stalled PortAudio."""
        with self._lock:
            if self._paused:
                return True
            stream = self._stream
            last_cb = self._last_callback_at
        if stream is None:
            return self.start()
        try:
            active = bool(stream.active)
        except Exception:
            active = False
        if not active or (last_cb > 0.0 and (time.monotonic() - last_cb) > stale_after_sec):
            self.stop()
            return self.start()
        return True
