"""High-accuracy offline multilingual STT via faster-whisper (int8 CTranslate2)."""

from __future__ import annotations

from pathlib import Path
import re
from typing import Any

import numpy as np

from python.stt.vosk_engine import TranscriptionResult


def normalize_speech_audio(audio_float32: np.ndarray, target_peak: float = 0.65) -> np.ndarray:
    """Automatic gain control so quiet/distant or loud/close speech stays clear."""
    arr = np.asarray(audio_float32, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        return arr
    if arr.size > 32:
        arr = arr - float(np.mean(arr))
    peak = float(np.max(np.abs(arr)))
    if peak < 1e-4:
        return arr
    if arr.size > 32:
        rms = float(np.sqrt(np.mean(np.square(arr))))
        desired_gain = (0.14 / rms) if rms > 1e-4 else 1.0
        gain = max(1.0, min(desired_gain, 10.0, target_peak / peak))
    else:
        gain = min(14.0, target_peak / peak)
    return np.clip(arr * gain, -1.0, 1.0).astype(np.float32)


class WhisperEngine:
    """Offline faster-whisper engine (~150 MB+ RAM in int8) for PT-BR fallback."""

    def __init__(
        self,
        model_size: str = "base",
        download_root: str | Path = "models/whisper",
        language: str = "pt",
        initial_prompt: str = "Ônix, Loreny, Nicoly, Brave, Word, Excel, PowerPoint. Transcrição fiel em português do Brasil.",
        beam_size: int = 3,
        vad_filter: bool = False,
    ) -> None:
        self.model_size = model_size
        self.download_root = Path(download_root)
        self.language = language
        self.initial_prompt = initial_prompt
        self.beam_size = max(1, int(beam_size))
        self.vad_filter = bool(vad_filter)
        self._model: Any = None

    @property
    def is_ready(self) -> bool:
        return self._model is not None

    def load(self) -> bool:
        try:
            from faster_whisper import WhisperModel

            self.download_root.mkdir(parents=True, exist_ok=True)
            kwargs: dict[str, Any] = {
                "device": "cpu",
                "compute_type": "int8",
                "cpu_threads": 4,
                "download_root": str(self.download_root),
            }
            try:
                self._model = WhisperModel(self.model_size, local_files_only=True, **kwargs)
            except Exception:
                self._model = WhisperModel(self.model_size, local_files_only=False, **kwargs)
            return True
        except Exception:
            self._model = None
            return False

    def transcribe(self, audio_float32: np.ndarray) -> TranscriptionResult:
        if self._model is None or audio_float32.size == 0:
            return TranscriptionResult(text="", confidence=0.0, is_final=True)

        norm_audio = normalize_speech_audio(audio_float32)
        kwargs: dict[str, Any] = {
            "language": self.language,
            "initial_prompt": self.initial_prompt,
            "beam_size": self.beam_size,
            "temperature": 0.0,
            "no_speech_threshold": 0.60,
            "without_timestamps": True,
            "vad_filter": self.vad_filter,
            "condition_on_previous_text": False,
        }
        if self.vad_filter:
            kwargs["vad_parameters"] = {"min_silence_duration_ms": 500}
        segments, _info = self._model.transcribe(norm_audio, **kwargs)
        texts: list[str] = []
        probs: list[float] = []
        for seg in segments:
            if getattr(seg, "no_speech_prob", 0.0) > 0.60:
                continue
            avg_lp = float(getattr(seg, "avg_logprob", -0.25))
            if avg_lp < -1.1:
                continue
            t = str(seg.text or "").strip()
            if t:
                texts.append(t)
                probs.append(float(np.exp(avg_lp)))

        full_text = " ".join(texts).strip()
        if full_text:
            full_text = re.sub(
                r"^((?:oi|olá|ola|ei|hey)[,\s]+)?(?:phonics|fônix|fonix|onex|ônis|onis|onyxs?|ônibus|onibus|ónix|unix)\b",
                r"\1Ônix",
                full_text,
                count=1,
                flags=re.IGNORECASE,
            )
        conf = max(0.0, min(1.0, sum(probs) / len(probs))) if probs else 0.0
        return TranscriptionResult(text=full_text, confidence=conf, is_final=True)
