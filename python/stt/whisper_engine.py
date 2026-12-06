"""High-accuracy offline multilingual STT via faster-whisper (int8 CTranslate2)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np

from python.stt.vosk_engine import TranscriptionResult


def normalize_speech_audio(audio_float32: np.ndarray, target_peak: float = 0.65) -> np.ndarray:
    """Automatic gain control so quiet/distant or loud/close speech stays clear."""
    arr = np.asarray(audio_float32, dtype=np.float32)
    if arr.size == 0:
        return arr
    peak = float(np.max(np.abs(arr)))
    if peak < 1e-4:
        return arr
    gain = min(14.0, target_peak / peak)
    return np.clip(arr * gain, -1.0, 1.0).astype(np.float32)


class WhisperEngine:
    """Offline faster-whisper engine (~150 MB RAM in int8) for PT-BR + English terms."""

    def __init__(
        self,
        model_size: str = "base",
        download_root: str | Path = "models/whisper",
        language: str = "pt",
        initial_prompt: str = (
            "Conversa em português do Brasil com o assistente Ônix. "
            "Exemplos: qual a sua idade, o que você pode fazer, qual o clima de hoje, "
            "que horas são, abrir WhatsApp, Gmail, GitHub, YouTube Music, Brave, TeamViewer, "
            "anotar nota, marcar timer, descansar."
        ),
    ) -> None:
        self.model_size = model_size
        self.download_root = Path(download_root)
        self.language = language
        self.initial_prompt = initial_prompt
        self._model: Any = None

    @property
    def is_ready(self) -> bool:
        return self._model is not None

    def load(self) -> bool:
        try:
            from faster_whisper import WhisperModel

            self.download_root.mkdir(parents=True, exist_ok=True)
            self._model = WhisperModel(
                self.model_size,
                device="cpu",
                compute_type="int8",
                cpu_threads=4,
                download_root=str(self.download_root),
            )
            return True
        except Exception:
            self._model = None
            return False

    def transcribe(self, audio_float32: np.ndarray) -> TranscriptionResult:
        if self._model is None or audio_float32.size == 0:
            return TranscriptionResult(text="", confidence=0.0, is_final=True)

        norm_audio = normalize_speech_audio(audio_float32)
        segments, _info = self._model.transcribe(
            norm_audio,
            language=self.language,
            initial_prompt=self.initial_prompt,
            beam_size=1,
            temperature=0.0,
            no_speech_threshold=0.55,
            without_timestamps=True,
            vad_filter=False,
            condition_on_previous_text=False,
        )
        texts: list[str] = []
        probs: list[float] = []
        for seg in segments:
            t = str(seg.text or "").strip()
            if t:
                texts.append(t)
                probs.append(float(np.exp(getattr(seg, "avg_logprob", -0.25))))

        full_text = " ".join(texts).strip()
        conf = max(0.0, min(1.0, sum(probs) / len(probs))) if probs else 0.0
        return TranscriptionResult(text=full_text, confidence=conf, is_final=True)
