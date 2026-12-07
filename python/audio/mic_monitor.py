"""Lightweight microphone RMS monitor with exponential smoothing."""

from __future__ import annotations

import logging
import math
import threading
import time
import weakref
from collections.abc import Callable
from typing import Any

import numpy as np
import sounddevice as sd

logger = logging.getLogger("assistente.audio")

AUDIO_DEVICE_LOCK = threading.RLock()
_ACTIVE_OUTPUT_STREAMS = 0
_REGISTERED_MONITORS: weakref.WeakSet[MicMonitor] = weakref.WeakSet()


def register_output_stream(delta: int) -> int:
    """Track active OutputStream count under AUDIO_DEVICE_LOCK so refresh won't kill playback."""
    global _ACTIVE_OUTPUT_STREAMS
    with AUDIO_DEVICE_LOCK:
        _ACTIVE_OUTPUT_STREAMS = max(0, _ACTIVE_OUTPUT_STREAMS + delta)
        return _ACTIVE_OUTPUT_STREAMS


def get_active_output_streams() -> int:
    with AUDIO_DEVICE_LOCK:
        return _ACTIVE_OUTPUT_STREAMS


def _snapshot_audio_devices() -> tuple[Any, ...] | None:
    """Capture a comparable snapshot of available audio devices and defaults."""
    with AUDIO_DEVICE_LOCK:
        query = getattr(sd, "query_devices", None)
        if not callable(query):
            return None
        try:
            devs = query()
            default_obj = getattr(sd, "default", None)
            raw_default = getattr(default_obj, "device", None) if default_obj is not None else None
            try:
                default_dev = tuple(raw_default) if raw_default is not None else ()
            except TypeError:
                default_dev = (raw_default,)
            if isinstance(devs, (list, tuple)):
                sig = tuple(
                    (
                        d.get("name") if isinstance(d, dict) else str(d),
                        d.get("max_input_channels", 0) if isinstance(d, dict) else 0,
                        d.get("max_output_channels", 0) if isinstance(d, dict) else 0,
                    )
                    for d in devs
                )
                return (default_dev, sig)
            return (default_dev, str(devs))
        except Exception:
            return None


def refresh_audio_devices(*, force: bool = False) -> bool:
    """Safely reinitialize PortAudio while coordinating with active input/output streams."""
    with AUDIO_DEVICE_LOCK:
        if _ACTIVE_OUTPUT_STREAMS > 0 and not force:
            logger.debug("[AUDIO] Adiando reinicialização PortAudio: OutputStream ativo.")
            return False
        terminate = getattr(sd, "_terminate", None)
        initialize = getattr(sd, "_initialize", None)
        if not callable(terminate) or not callable(initialize):
            return False

        # Close active MicMonitor streams before Pa_Terminate so PortAudio doesn't tear down live streams
        monitors_to_restore: list[MicMonitor] = []
        for mon in list(_REGISTERED_MONITORS):
            if mon._has_stream() and not mon.is_paused:
                monitors_to_restore.append(mon)
                mon.stop()
            elif mon._has_stream():
                mon.stop()

        try:
            terminate()
            initialize()
            logger.info("[AUDIO] Dispositivos PortAudio reinicializados.")
            ok = True
        except Exception as exc:
            logger.warning("[AUDIO] Falha ao reinicializar PortAudio: %s", exc)
            ok = False

        for mon in monitors_to_restore:
            try:
                mon._open_only()
            except Exception as exc:
                logger.warning("[AUDIO] Falha ao reabrir MicMonitor após refresh: %s", exc)
        return ok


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
        self._device_snapshot: tuple[Any, ...] | None = None
        with AUDIO_DEVICE_LOCK:
            _REGISTERED_MONITORS.add(self)

    def _has_stream(self) -> bool:
        with AUDIO_DEVICE_LOCK:
            return self._stream is not None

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

    def _open_stream(self) -> None:
        with AUDIO_DEVICE_LOCK:
            self._stream = sd.InputStream(
                samplerate=self.sample_rate,
                blocksize=self.block_size,
                channels=1,
                dtype="float32",
                device=self.device,
                callback=self._audio_callback,
            )
            self._stream.start()

    def _open_only(self) -> bool:
        """Open stream without triggering refresh_audio_devices (called from refresh)."""
        with AUDIO_DEVICE_LOCK:
            if self._stream is not None:
                return True
            current_snapshot = _snapshot_audio_devices()
            try:
                self._open_stream()
                with self._lock:
                    self._last_error = None
                    self._paused = False
                    self._last_callback_at = time.monotonic()
                    self._device_snapshot = current_snapshot
                return True
            except Exception as exc:
                self._stream = None
                with self._lock:
                    self._last_error = str(exc)
                return False

    def start(self) -> bool:
        """Start microphone input stream. Redetects devices automatically if opening fails."""
        with AUDIO_DEVICE_LOCK:
            if self._stream is not None:
                return True
            current_snapshot = _snapshot_audio_devices()
            with self._lock:
                prev_snapshot = self._device_snapshot
            if (
                prev_snapshot is not None
                and current_snapshot is not None
                and current_snapshot != prev_snapshot
            ):
                refresh_audio_devices()
                current_snapshot = _snapshot_audio_devices()
            try:
                self._open_stream()
                with self._lock:
                    self._last_error = None
                    self._paused = False
                    self._last_callback_at = time.monotonic()
                    self._device_snapshot = current_snapshot
                return True
            except Exception as first_exc:
                self._stream = None
                logger.warning(
                    "[MIC] Falha ao abrir microfone (%s); tentando redetectar dispositivos.",
                    first_exc,
                )
                refresh_audio_devices()
                try:
                    self._open_stream()
                    with self._lock:
                        self._last_error = None
                        self._paused = False
                        self._last_callback_at = time.monotonic()
                        self._device_snapshot = _snapshot_audio_devices()
                    return True
                except Exception as exc:
                    self._stream = None
                    with self._lock:
                        self._last_error = str(exc)
                    return False

    def stop(self) -> None:
        """Stop and close the microphone stream safely even if device was unplugged."""
        with AUDIO_DEVICE_LOCK:
            stream = self._stream
            self._stream = None
            if stream is not None:
                try:
                    stream.stop()
                except Exception as exc:
                    logger.warning("[MIC] Erro ao parar stream (dispositivo removido?): %s", exc)
                try:
                    stream.close()
                except Exception as exc:
                    logger.warning("[MIC] Erro ao fechar stream (dispositivo removido?): %s", exc)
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
        """Restart the input stream if sleep/lock or USB device change stalled PortAudio."""
        with AUDIO_DEVICE_LOCK:
            with self._lock:
                if self._paused:
                    return True
                last_cb = self._last_callback_at
                prev_snapshot = self._device_snapshot
            stream = self._stream
            if stream is None:
                refresh_audio_devices()
                return self.start()
            current_snapshot = _snapshot_audio_devices()
            devices_changed = (
                prev_snapshot is not None
                and current_snapshot is not None
                and current_snapshot != prev_snapshot
            )
            if devices_changed:
                logger.info("[MIC] Mudança de dispositivo de áudio detectada; reabrindo stream.")
                self.stop()
                refresh_audio_devices()
                return self.start()
            try:
                active = bool(stream.active)
            except Exception:
                active = False
            if not active or (last_cb > 0.0 and (time.monotonic() - last_cb) > stale_after_sec):
                self.stop()
                refresh_audio_devices()
                return self.start()
            return True
