"""High-accuracy cloud STT via Google Gemini (F5-style, ~0 MB local model RAM)."""

from __future__ import annotations

import io
import logging
import os
import re
import time
import wave
from collections.abc import Callable
from typing import Any

import numpy as np

from python.stt.vosk_engine import TranscriptionResult

logger = logging.getLogger("assistente.stt.gemini")

_DEFAULT_MODELS: tuple[str, ...] = (
    "gemini-3.5-transcribe",
    "gemini-transcribe-1",
    "gemini-flash-lite-latest",
    "gemini-3.5-flash-lite",
    "gemini-flash-latest",
)

_EXCLUDED_MODEL_TAGS: tuple[str, ...] = (
    "gemma",
    "-image",
    "-tts",
    "-live",
    "-robotics",
    "-computer",
    "embedding",
    "imagen",
    "veo",
    "aqa",
    "lyria",
    "deep-research",
    "nano-banana",
    "antigravity",
)


def prepare_speech_pcm16(audio_float32: np.ndarray) -> np.ndarray:
    """Clean DC offset and gently normalize speech audio without blasting background noise."""
    arr = np.asarray(audio_float32, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        return np.zeros(0, dtype=np.int16)
    if arr.size > 32:
        arr = arr - float(np.mean(arr))
    peak = float(np.max(np.abs(arr)))
    if peak > 1e-4:
        rms = float(np.sqrt(np.mean(np.square(arr))))
        desired_gain = (0.14 / rms) if rms > 1e-4 else 1.0
        max_safe_gain = min(8.0, 0.85 / peak)
        gain = max(1.0, min(desired_gain, max_safe_gain))
        arr = arr * gain
    clipped = np.clip(arr, -1.0, 1.0)
    return (clipped * 32767.0).astype(np.int16)


def audio_to_wav_bytes(audio_float32: np.ndarray, sample_rate: int = 16000) -> bytes:
    """Encode mono float32 audio into in-memory 16-bit PCM WAV bytes."""
    pcm16 = prepare_speech_pcm16(audio_float32)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


def _extract_response_text(resp: Any) -> str:
    """Extract text cleanly from GenerateContentResponse without non-text part warnings."""
    cands = getattr(resp, "candidates", None) or []
    if cands:
        content = getattr(cands[0], "content", None)
        parts = getattr(content, "parts", None) or []
        chunks: list[str] = []
        for p in parts:
            t = getattr(p, "text", None)
            if t:
                chunks.append(str(t))
                continue
            at = getattr(p, "audio_transcription", None)
            if at is not None:
                at_txt = getattr(at, "text", None) or (at if isinstance(at, str) else "")
                if at_txt:
                    chunks.append(str(at_txt))
        if chunks:
            return " ".join(chunks).strip()
    return str(getattr(resp, "text", "") or "").strip()


def _clean_transcript(raw: str) -> str:
    text = str(raw or "").strip()
    if not text:
        return ""
    if len(text) >= 2 and text[0] == text[-1] and text[0] in ('"', "'", "`"):
        text = text[1:-1].strip()
    upper = text.upper().strip(" .!?:;[]()")
    if upper in {"", "VAZIO", "EMPTY", "SILENCIO", "SILÊNCIO", "INAUDIVEL", "INAUDÍVEL", "NONE"}:
        return ""
    text = re.sub(
        r"^((?:oi|olá|ola|ei|hey)[,\s]+)?(?:phonics|fônix|fonix|onex|ônis|onis|onyxs?|ônibus|onibus|ónix|unix)\b",
        r"\1Ônix",
        text,
        count=1,
        flags=re.IGNORECASE,
    )
    text = re.sub(r"\b(abrir|abre|fechar|fecha)\s+(?:o\s+)?(?:breivi|brav)\b", r"\1 Brave", text, flags=re.IGNORECASE)
    text = re.sub(r"\bpower\s+point\b", "PowerPoint", text, flags=re.IGNORECASE)
    return text


class GeminiSTTEngine:
    """Cloud-first speech-to-text using google-genai with automatic model fallback."""

    def __init__(
        self,
        api_key: str | None = None,
        vault: Any | None = None,
        model: str = "auto",
        language: str = "pt-BR",
        custom_vocab: list[str] | None = None,
        client_factory: Callable[..., Any] | None = None,
        timeout_sec: float = 12.0,
        rate_limit_retries: int = 1,
        rate_limit_delay_sec: float = 0.8,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self._explicit_api_key = api_key
        self.vault = vault
        self.model = str(model or "auto").strip() or "auto"
        self.language = str(language or "pt-BR").strip()
        self.custom_vocab = list(
            custom_vocab
            or [
                "Ônix",
                "Loreny",
                "Nicoly",
                "WhatsApp",
                "YouTube Music",
                "Gmail",
                "GitHub",
                "Brave",
                "Word",
                "Excel",
                "PowerPoint",
                "Wikipédia",
                "TeamViewer",
            ]
        )
        self._client_factory = client_factory
        self.timeout_sec = float(timeout_sec)
        self.rate_limit_retries = max(0, int(rate_limit_retries))
        self.rate_limit_delay_sec = max(0.0, float(rate_limit_delay_sec))
        self._sleep = sleep_fn
        self.last_rate_limited: bool = False
        self._client: Any = None
        self._cached_model: str | None = None
        self._discovered_models: list[str] | None = None

    def _resolve_api_key(self) -> str | None:
        if self._explicit_api_key is not None:
            return self._explicit_api_key.strip() or None
        env_key = os.environ.get("GEMINI_API_KEY", "").strip()
        if env_key:
            return env_key
        if self.vault is not None and callable(getattr(self.vault, "get", None)):
            try:
                val = self.vault.get("gemini_api_key")
                if isinstance(val, str) and val.strip():
                    return val.strip()
            except Exception:
                return None
        return None

    @property
    def is_ready(self) -> bool:
        if not self._resolve_api_key():
            return False
        if self._client_factory is not None:
            return True
        try:
            import google.genai  # noqa: F401

            return True
        except ImportError:
            return False

    def _get_client(self) -> Any:
        if self._client is not None:
            return self._client
        key = self._resolve_api_key()
        if not key:
            raise RuntimeError("GEMINI_API_KEY não configurada.")
        if self._client_factory is not None:
            self._client = self._client_factory(api_key=key)
            return self._client
        from google import genai
        from google.genai import types

        if hasattr(types, "HttpOptions"):
            http_kwargs: dict[str, Any] = {
                "api_version": "v1beta",
                "timeout": max(10500, int(self.timeout_sec * 1000)),
            }
            if hasattr(types, "HttpRetryOptions"):
                http_kwargs["retry_options"] = types.HttpRetryOptions(attempts=1)
            http_opts: Any = types.HttpOptions(**http_kwargs)
        else:
            http_opts = {"api_version": "v1beta"}
        self._client = genai.Client(api_key=key, http_options=http_opts)
        return self._client

    def _build_prompt(self) -> str:
        vocab = ", ".join(self.custom_vocab)
        return (
            f"Transcreva literalmente em português brasileiro ({self.language}) exatamente o que a pessoa falou neste áudio. "
            "Idioma obrigatório: português do Brasil — nunca converta palavras para italiano, espanhol ou outro idioma "
            "(mantenha apenas nomes de apps/sites como WhatsApp, YouTube, Gmail, GitHub). "
            f"Termos e nomes comuns neste contexto: {vocab}. "
            "Se o chamado inicial parecer 'ônibus', 'ónix', 'unix' ou 'fônix', transcreva como 'Ônix'. "
            "Mantenha pontuação natural, não responda à pergunta, não explique e não invente palavras. "
            "Se houver apenas silêncio, ruído ambiente ou fala ininteligível, responda exatamente: VAZIO."
        )

    def _candidate_models(self, client: Any, *, discover: bool = False) -> list[str]:
        ordered: list[str] = []
        if self._cached_model:
            ordered.append(self._cached_model)
        if self.model and self.model != "auto":
            ordered.append(self.model)
        else:
            ordered.extend(_DEFAULT_MODELS)

        if discover and self.model == "auto" and self._discovered_models is None:
            discovered: list[str] = []
            try:
                for m in client.models.list():
                    name = str(getattr(m, "name", "") or "").replace("models/", "")
                    methods = list(getattr(m, "supported_actions", None) or getattr(m, "supported_generation_methods", None) or [])
                    low = name.lower()
                    if not name or any(tag in low for tag in _EXCLUDED_MODEL_TAGS):
                        continue
                    if ("gemini" in low) and (not methods or "generateContent" in methods):
                        discovered.append(name)
            except Exception:
                discovered = []
            discovered.sort(
                key=lambda n: (
                    0 if "flash-lite" in n else 1 if "transcribe" in n else 2 if "flash" in n else 3,
                    n,
                )
            )
            self._discovered_models = discovered

        for cand in (self._discovered_models or []):
            if cand not in ordered:
                ordered.append(cand)

        seen: set[str] = set()
        return [m for m in ordered if not (m in seen or seen.add(m))]

    def transcribe(self, audio_float32: np.ndarray, sample_rate: int = 16000) -> TranscriptionResult:
        arr = np.asarray(audio_float32, dtype=np.float32).reshape(-1)
        if arr.size < int(sample_rate * 0.12) or not self.is_ready:
            return TranscriptionResult(text="", confidence=0.0, is_final=True)

        wav_bytes = audio_to_wav_bytes(arr, sample_rate=sample_rate)
        if not wav_bytes:
            return TranscriptionResult(text="", confidence=0.0, is_final=True)

        try:
            client = self._get_client()
            from google.genai import types

            part = types.Part.from_bytes(data=wav_bytes, mime_type="audio/wav")
            cfg_kwargs: dict[str, Any] = {"temperature": 0.0, "max_output_tokens": 220}
            if hasattr(types, "AutomaticFunctionCallingConfig"):
                cfg_kwargs["automatic_function_calling"] = types.AutomaticFunctionCallingConfig(disable=True)
            cfg = types.GenerateContentConfig(**cfg_kwargs)
            prompt = self._build_prompt()
        except Exception as exc:
            logger.warning("[GEMINI_STT] Falha ao preparar requisição: %s", exc)
            return TranscriptionResult(text="", confidence=0.0, is_final=True)

        self.last_rate_limited = False
        tried: set[str] = set()
        for discover_step in (False, True):
            for model_name in self._candidate_models(client, discover=discover_step)[:5]:
                if model_name in tried:
                    continue
                tried.add(model_name)
                for attempt in range(self.rate_limit_retries + 1):
                    try:
                        resp = client.models.generate_content(
                            model=model_name,
                            contents=[part, prompt],
                            config=cfg,
                        )
                        cleaned = _clean_transcript(_extract_response_text(resp))
                        self._cached_model = model_name
                        self.last_rate_limited = False
                        if not cleaned:
                            return TranscriptionResult(text="", confidence=0.0, is_final=True)
                        return TranscriptionResult(text=cleaned, confidence=0.94, is_final=True)
                    except Exception as exc:
                        msg = str(exc)
                        is_rate_limit = "429" in msg or "RESOURCE_EXHAUSTED" in msg
                        if is_rate_limit:
                            self.last_rate_limited = True
                            if attempt < self.rate_limit_retries:
                                delay = self.rate_limit_delay_sec * (2**attempt)
                                logger.warning(
                                    "[GEMINI_STT] Limite 429 em %s; aguardando %.1fs antes de tentar novamente.",
                                    model_name,
                                    delay,
                                )
                                if delay > 0:
                                    self._sleep(delay)
                                continue
                        logger.warning("[GEMINI_STT] Modelo %s falhou: %s", model_name, msg[:160])
                        if any(code in msg for code in ("400", "404", "429", "500", "503", "NOT_FOUND", "RESOURCE_EXHAUSTED")):
                            if self._cached_model == model_name:
                                self._cached_model = None
                            break
                        return TranscriptionResult(text="", confidence=0.0, is_final=True)

        return TranscriptionResult(text="", confidence=0.0, is_final=True)
