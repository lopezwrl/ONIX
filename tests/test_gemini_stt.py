"""Tests for cloud-first GeminiSTTEngine, lazy Whisper fallback, dynamic greeting, and log rotation."""

from __future__ import annotations

import io
import wave
from pathlib import Path
from types import SimpleNamespace

import numpy as np

from python.audio.voice_pipeline import VoicePipeline
from python.security.guardrails import AuditLogger
from python.stt.gemini_stt import GeminiSTTEngine, audio_to_wav_bytes
from python.ui.states import OrbState


def test_audio_to_wav_bytes_encodes_valid_16khz_mono_pcm() -> None:
    tone = 0.05 * np.sin(2.0 * np.pi * 440.0 * np.linspace(0.0, 0.25, 4000, endpoint=False, dtype=np.float32))
    wav_bytes = audio_to_wav_bytes(tone, sample_rate=16000)
    assert wav_bytes[:4] == b"RIFF"
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getsampwidth() == 2
        assert wf.getframerate() == 16000
        assert wf.getnframes() == 4000


def test_gemini_stt_model_fallback_and_vazio_handling() -> None:
    calls: list[str] = []

    class FakeModels:
        def list(self):
            return [
                SimpleNamespace(name="models/gemma-4-26b-a4b-it", supported_actions=["generateContent"]),
                SimpleNamespace(name="models/gemini-3.8-flash", supported_actions=["generateContent"]),
            ]

        def generate_content(self, *, model: str, contents, config):
            del contents, config
            calls.append(model)
            if model == "gemini-3.5-transcribe":
                raise RuntimeError("404 NOT_FOUND")
            if len(calls) == 2:
                return SimpleNamespace(text='"Me mostra a minha mão"')
            return SimpleNamespace(text="VAZIO")

    fake_client = SimpleNamespace(models=FakeModels())
    engine = GeminiSTTEngine(api_key="test-key-123456", client_factory=lambda api_key: fake_client)
    assert engine.is_ready is True
    assert all("gemma" not in m for m in engine._candidate_models(fake_client, discover=True))

    audio = np.full(4800, 0.1, dtype=np.float32)
    res1 = engine.transcribe(audio, sample_rate=16000)
    assert res1.text == "Me mostra a minha mão"
    assert res1.confidence >= 0.9
    assert calls == ["gemini-3.5-transcribe", "gemini-transcribe-1"]

    # Cached model is reused directly on the next call; VAZIO maps to empty transcript
    res2 = engine.transcribe(audio, sample_rate=16000)
    assert res2.text == ""
    assert res2.confidence == 0.0
    assert calls[-1] == "gemini-transcribe-1"


def test_voice_pipeline_prefers_gemini_stt_and_lazy_loads_whisper_on_fallback(monkeypatch) -> None:
    from python.audio import voice_pipeline as vp_mod

    fake_now = {"t": 10.0}
    monkeypatch.setattr(vp_mod.time, "monotonic", lambda: fake_now["t"])

    class DummyVosk:
        is_ready = True
        def start_command_capture(self) -> None: pass
        def process_command_chunk(self, _c: np.ndarray): return None
        def get_command_partial(self) -> str: return ""
        def finish_command_capture(self):
            # Contains "pausa" substring, must NOT trigger fast-path exact match
            return SimpleNamespace(text="pausa na tela e abre meu email", confidence=0.88)
        def reset_wake(self) -> None: pass

    class FakeGeminiSTT:
        def __init__(self, reply_text: str) -> None:
            self.is_ready = True
            self.reply_text = reply_text
            self.calls = 0

        def transcribe(self, audio: np.ndarray, sample_rate: int = 16000):
            del audio, sample_rate
            self.calls += 1
            return SimpleNamespace(text=self.reply_text, confidence=0.94, is_final=True)

    class LazyWhisper:
        def __init__(self) -> None:
            self.is_ready = False
            self.load_calls = 0
            self.transcribe_calls = 0

        def load(self) -> bool:
            self.load_calls += 1
            self.is_ready = True
            return True

        def transcribe(self, audio: np.ndarray):
            del audio
            self.transcribe_calls += 1
            return SimpleNamespace(text="transcricao offline whisper", confidence=0.82, is_final=True)

    class DummyBrain:
        is_connected = True
        def request(self, payload: dict[str, object], timeout: float = 5.0) -> dict[str, object]:
            del timeout
            if payload.get("type") == "wake_greeting":
                return {"status": "ok", "isGreeting": True, "reply": "Oi, senhora! Tudo pronto."}
            return {"status": "ok", "reply": "Ok."}

    def run_utterance(pipeline: VoicePipeline) -> tuple[str, float, np.ndarray]:
        speech_chunk = np.full(512, 0.25, dtype=np.float32)
        silence_chunk = np.zeros(512, dtype=np.float32)
        step = {"i": 0}
        orig_get = pipeline._queue.get

        def _fake_get(timeout: float = 0.1) -> np.ndarray:
            del timeout
            i = step["i"]
            step["i"] += 1
            if i < 9:
                fake_now["t"] += 0.1
                return speech_chunk
            fake_now["t"] += 2.0
            return silence_chunk

        pipeline._queue.get = _fake_get  # type: ignore[method-assign]
        try:
            return pipeline._listen_utterance(timeout_sec=5.0)
        finally:
            pipeline._queue.get = orig_get  # type: ignore[method-assign]

    gem_stt = FakeGeminiSTT("abre a minha mão direita")
    whisper = LazyWhisper()
    pipeline = VoicePipeline(
        config={
            "stt": {"silence_end_sec": 1.4, "whisper_enabled": True, "whisper_preload": False},
            "voiceprint": {"enforce_verification": False},
            "integrations": {"gemini_live": {"enabled": False}},
        },
        mic_monitor=None,
        vosk_engine=DummyVosk(),  # type: ignore[arg-type]
        speaker_verifier=SimpleNamespace(is_enrolled=False, verify=lambda _a: SimpleNamespace(enrolled=False, verified=True, score=1.0, reason="disabled")),  # type: ignore[arg-type]
        tts=SimpleNamespace(is_ready=True, speak=lambda _t, on_level=None: True, stop=lambda: None),  # type: ignore[arg-type]
        brain_client=DummyBrain(),  # type: ignore[arg-type]
        vault=SimpleNamespace(verify_pin=lambda _p: False),  # type: ignore[arg-type]
        on_state=lambda _s: None,
        on_speaking_level=lambda _l: None,
        on_emergency_pause=lambda: None,
        request_pin=lambda _s, _c: (False, "", ""),
        whisper_engine=whisper,  # type: ignore[arg-type]
        gemini_stt=gem_stt,  # type: ignore[arg-type]
    )

    text1, conf1, _ = run_utterance(pipeline)
    assert text1 == "abre a minha mão direita"
    assert conf1 >= 0.9
    assert gem_stt.calls == 1
    assert whisper.load_calls == 0  # Whisper stayed unloaded to save RAM

    # Now Gemini returns empty -> Whisper lazy-loads and handles offline fallback
    gem_stt.reply_text = ""
    text2, _, _ = run_utterance(pipeline)
    assert text2 == "transcricao offline whisper"
    assert whisper.load_calls == 1
    assert whisper.transcribe_calls == 1

    # Dynamic greeting from Brain works and falls back cleanly when disconnected
    assert pipeline._get_wake_greeting() == "Oi, senhora! Tudo pronto."
    pipeline.brain = SimpleNamespace(is_connected=False)  # type: ignore[assignment]
    assert "Loreny" in pipeline._get_wake_greeting()


def test_audit_logger_rotates_when_exceeding_max_bytes(tmp_path: Path) -> None:
    log_file = tmp_path / "actions_audit.jsonl"
    logger = AuditLogger(log_path=log_file, max_bytes=450)
    for i in range(12):
        logger.log(action="answer", status="executed", reason=f"evento-{i}")

    entries = logger.read_entries()
    assert len(entries) < 12
    assert entries[-1]["reason"] == "evento-11"
    assert log_file.stat().st_size <= 600


def test_clean_transcript_normalizes_wake_mishearing_and_vosk_partial_debounce() -> None:
    import json
    from python.stt.gemini_stt import _clean_transcript
    from python.stt.vosk_engine import VoskEngine

    assert _clean_transcript("Phonics, me explica o que é geometria") == "Ônix, me explica o que é geometria"
    assert _clean_transcript("Oi Onis o que temos para hoje") == "Oi Ônix o que temos para hoje"

    class FakePartialWake:
        def AcceptWaveform(self, _pcm: bytes) -> bool:
            return False

        def PartialResult(self) -> str:
            return json.dumps({"partial": "ônix"})

        def Reset(self) -> None:
            pass

    eng = VoskEngine("models/missing")
    eng._wake_rec = FakePartialWake()
    chunk = np.ones(512, dtype=np.float32) * 0.1
    assert eng.process_wake_chunk(chunk) is None  # 1st partial blip ignored
    assert eng.process_wake_chunk(chunk) == "wake"  # sustained across 2nd partial triggers wake


def test_gemini_stt_retries_on_429_with_backoff() -> None:
    calls: list[str] = []
    waits: list[float] = []

    class FakeModels429:
        def generate_content(self, model: str, contents: object, config: object):
            del contents, config
            calls.append(model)
            if len(calls) == 1:
                raise RuntimeError("429 RESOURCE_EXHAUSTED")
            return SimpleNamespace(text="lembra que eu prefiro café sem açúcar")

        def list(self):
            return []

    class FakeClient429:
        def __init__(self, api_key: str) -> None:
            self.api_key = api_key
            self.models = FakeModels429()

    eng = GeminiSTTEngine(
        api_key="fake-key-for-test",
        model="gemini-flash-lite-latest",
        client_factory=FakeClient429,
        rate_limit_retries=1,
        rate_limit_delay_sec=0.5,
        sleep_fn=waits.append,
    )
    audio = np.sin(np.linspace(0, 40, 4000, dtype=np.float32)) * 0.25
    res = eng.transcribe(audio, sample_rate=16000)

    assert res.text == "lembra que eu prefiro café sem açúcar"
    assert calls == ["gemini-flash-lite-latest", "gemini-flash-lite-latest"]
    assert waits == [0.5]
    assert eng.last_rate_limited is False
