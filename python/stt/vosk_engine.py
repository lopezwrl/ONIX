"""Offline wake word detection and Portuguese speech recognition with Vosk."""

from __future__ import annotations

import json
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np


_WAKE_DISTRACTORS: tuple[str, ...] = (
    "oi", "olá", "tudo", "bem", "bom", "boa", "dia", "tarde", "noite",
    "que", "como", "está", "estou", "eu", "você", "não", "sim", "vamos",
    "agora", "aqui", "ali", "lá", "para", "com", "sem", "uma", "um",
    "de", "do", "da", "em", "no", "na", "hoje", "ontem", "amanhã",
    "chamada", "ligação", "bonito", "almoçar", "ocupada", "estava",
    "muito", "mais", "menos", "então", "porque", "só", "já", "ainda",
    "falar", "olhar", "casa", "trabalho", "tempo", "coisa", "gente",
    "pessoas", "tá", "certo", "verdade", "obrigado", "obrigada", "valeu",
)


def normalize_pt(text: str) -> str:
    """Lowercase and strip accents for resilient keyword matching."""
    nfkd = unicodedata.normalize("NFKD", text.lower().strip())
    return "".join(ch for ch in nfkd if not unicodedata.combining(ch))


@dataclass(frozen=True)
class TranscriptionResult:
    text: str
    confidence: float
    is_final: bool = True


def _extract_confidence(vosk_payload: dict[str, Any]) -> float:
    words = vosk_payload.get("result")
    if isinstance(words, list) and words:
        confs = [float(w.get("conf", 0.0)) for w in words if isinstance(w, dict)]
        if confs:
            return max(0.0, min(1.0, sum(confs) / len(confs)))
    return 0.85 if vosk_payload.get("text") else 0.0


class VoskEngine:
    """Single-model Vosk engine supporting low-RAM wake-word spotting and full STT."""

    def __init__(
        self,
        model_path: str | Path,
        sample_rate: int = 16000,
        wake_word: str = "ônix",
        wake_words: list[str] | None = None,
        emergency_phrase: str = "silêncio total",
        emergency_phrases: list[str] | None = None,
        openwakeword_model_path: str | Path | None = None,
    ) -> None:
        self.model_path = Path(model_path)
        self.sample_rate = sample_rate
        raw_words = wake_words if wake_words else [wake_word]
        # Keep exact Portuguese lowercase/accents for Vosk lexicon (e.g. "ônix")
        self.wake_words_grammar = [w.lower().strip() for w in raw_words if w.strip()]
        if not self.wake_words_grammar:
            self.wake_words_grammar = ["ônix"]
        self.wake_words = [normalize_pt(w) for w in self.wake_words_grammar]
        self.wake_word = self.wake_words[0]
        self.emergency_phrase_grammar = emergency_phrase.lower().strip()
        self.emergency_phrase = normalize_pt(emergency_phrase)
        default_emergencies = [emergency_phrase, "para tudo", "pare tudo", "cancelar tudo"]
        raw_emergencies = list(emergency_phrases) if emergency_phrases else default_emergencies
        if emergency_phrase not in raw_emergencies:
            raw_emergencies.insert(0, emergency_phrase)
        seen_ep: set[str] = set()
        self.emergency_phrases_grammar: list[str] = []
        self.emergency_phrases: list[str] = []
        for ep in raw_emergencies:
            g = str(ep).lower().strip()
            n = normalize_pt(g)
            if n and n not in seen_ep:
                seen_ep.add(n)
                self.emergency_phrases_grammar.append(g)
                self.emergency_phrases.append(n)
        self.emergency_exact_words: tuple[str, ...] = ("para", "pare")
        self.openwakeword_model_path = Path(openwakeword_model_path) if openwakeword_model_path else None

        self._model: Any = None
        self._wake_rec: Any = None
        self._cmd_rec: Any = None
        self._kaldi_cls: Any = None
        self._wake_grammar: str = ""
        self._oww_session: Any = None
        self._last_partial_wake: str = ""
        self._partial_wake_hits: int = 0

    @property
    def is_ready(self) -> bool:
        return self._model is not None

    def load(self) -> bool:
        """Load the offline Vosk model (and optional custom ONNX wake word)."""
        if not self.model_path.exists():
            return False
        from vosk import KaldiRecognizer, Model, SetLogLevel

        SetLogLevel(-1)
        self._model = Model(str(self.model_path))
        grammar_words: list[str] = []
        for ww in self.wake_words_grammar:
            grammar_words.append(ww)
            for ep in self.emergency_phrases_grammar:
                grammar_words.append(f"{ww} {ep}")
            for ew in self.emergency_exact_words:
                grammar_words.append(f"{ww} {ew}")
        grammar_words.extend(self.emergency_phrases_grammar)
        for ew in self.emergency_exact_words:
            if ew not in grammar_words:
                grammar_words.append(ew)
        reserved = set(self.wake_words) | set(self.emergency_phrases) | set(self.emergency_exact_words)
        for d in _WAKE_DISTRACTORS:
            if normalize_pt(d) not in reserved and d not in grammar_words:
                grammar_words.append(d)
        grammar_words.append("[unk]")
        grammar = json.dumps(grammar_words, ensure_ascii=False)

        self._kaldi_cls = KaldiRecognizer
        self._wake_grammar = grammar
        self._wake_rec = KaldiRecognizer(self._model, float(self.sample_rate), grammar)
        self._cmd_rec = KaldiRecognizer(self._model, float(self.sample_rate))
        self._cmd_rec.SetWords(True)

        if self.openwakeword_model_path and self.openwakeword_model_path.exists():
            import onnxruntime as ort
            self._oww_session = ort.InferenceSession(
                str(self.openwakeword_model_path),
                providers=["CPUExecutionProvider"],
            )
        return True

    def reset_wake(self) -> None:
        self._last_partial_wake = ""
        self._partial_wake_hits = 0
        if self._model is not None and self._kaldi_cls is not None and self._wake_grammar:
            self._wake_rec = self._kaldi_cls(self._model, float(self.sample_rate), self._wake_grammar)
        elif self._wake_rec is not None:
            self._wake_rec.Reset()

    @staticmethod
    def _to_pcm16_bytes(audio_float32: np.ndarray) -> bytes:
        # Boost quiet laptop mics safely toward optimal Vosk dynamic range without clipping
        arr = np.asarray(audio_float32, dtype=np.float32)
        peak = float(np.max(np.abs(arr))) if arr.size else 0.0
        if 0.001 < peak < 0.35:
            gain = min(10.0, 0.45 / peak)
            arr = arr * gain
        clipped = np.clip(arr, -1.0, 1.0)
        pcm16 = (clipped * 32767.0).astype(np.int16)
        return pcm16.tobytes()

    def _matches_emergency(self, text: str, *, allow_bare_exact: bool) -> bool:
        if any(ep in text for ep in self.emergency_phrases):
            return True
        if allow_bare_exact and text in self.emergency_exact_words:
            return True
        return any(
            text == f"{ww} {ew}"
            for ww in self.wake_words
            for ew in self.emergency_exact_words
        )

    def process_wake_chunk(self, audio_float32: np.ndarray) -> str | None:
        """Feed audio while sleeping. Returns 'emergency', 'wake', or None."""
        if self._wake_rec is None:
            return None
        pcm = self._to_pcm16_bytes(audio_float32)
        if self._wake_rec.AcceptWaveform(pcm):
            payload = json.loads(self._wake_rec.Result())
            text = normalize_pt(payload.get("text") or "")
            self._last_partial_wake = ""
            self._partial_wake_hits = 0
            if not text:
                return None
            if self._matches_emergency(text, allow_bare_exact=True):
                self.reset_wake()
                return "emergency"
            tokens = text.split()
            for ww in self.wake_words:
                if ww in tokens:
                    self.reset_wake()
                    return "wake"
            return None

        # Immediate wake response when wake word is sustained across >=2 partials (avoids 1-frame noise blips)
        partial = normalize_pt(json.loads(self._wake_rec.PartialResult()).get("partial") or "")
        if not partial or partial == "[unk]":
            self._last_partial_wake = ""
            self._partial_wake_hits = 0
            return None
        if self._matches_emergency(partial, allow_bare_exact=False):
            self.reset_wake()
            return "emergency"
        tokens = partial.split()
        matched_wake = next((ww for ww in self.wake_words if ww in tokens), None)
        if matched_wake:
            self._partial_wake_hits = self._partial_wake_hits + 1 if matched_wake == self._last_partial_wake else 1
            self._last_partial_wake = matched_wake
            if self._partial_wake_hits >= 2:
                self.reset_wake()
                return "wake"
            return None
        self._last_partial_wake = ""
        self._partial_wake_hits = 0
        return None

    def get_command_partial(self) -> str:
        """Return current partial transcript during active command capture."""
        if self._cmd_rec is None:
            return ""
        return str(json.loads(self._cmd_rec.PartialResult()).get("partial") or "").strip()

    def start_command_capture(self) -> None:
        if self._cmd_rec is not None:
            self._cmd_rec.Reset()

    def process_command_chunk(self, audio_float32: np.ndarray) -> TranscriptionResult | None:
        """Feed audio during active listening. Returns final result if utterance ended."""
        if self._cmd_rec is None:
            return None
        pcm = self._to_pcm16_bytes(audio_float32)
        if self._cmd_rec.AcceptWaveform(pcm):
            payload = json.loads(self._cmd_rec.Result())
            text = str(payload.get("text", "")).strip()
            if text:
                return TranscriptionResult(text=text, confidence=_extract_confidence(payload), is_final=True)
        return None

    def finish_command_capture(self) -> TranscriptionResult:
        """Flush buffered command audio and return transcription."""
        if self._cmd_rec is None:
            return TranscriptionResult(text="", confidence=0.0, is_final=True)
        payload = json.loads(self._cmd_rec.FinalResult())
        text = str(payload.get("text", "")).strip()
        return TranscriptionResult(text=text, confidence=_extract_confidence(payload), is_final=True)
