"""Python unit tests for Phases 2, 3, 5, 6, and 7."""

from __future__ import annotations

import os
import sys
from pathlib import Path

import numpy as np
import pytest

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from python.audio.tts_piper import PiperTTS
from python.bridge.ws_client import BrainClient
from python.security.vault import SecretVault
from python.stt.vosk_engine import VoskEngine, _extract_confidence, normalize_pt
from python.voiceprint.speaker_id import SpeakerVerifier, cosine_similarity


class _MemoryBackend:
    def __init__(self) -> None:
        self.data: dict[tuple[str, str], str] = {}

    def get_password(self, service: str, key: str) -> str | None:
        return self.data.get((service, key))

    def set_password(self, service: str, key: str, value: str) -> None:
        self.data[(service, key)] = value

    def delete_password(self, service: str, key: str) -> None:
        self.data.pop((service, key), None)


def test_vosk_helpers_and_missing_model(tmp_path: Path) -> None:
    assert normalize_pt("Computador, Silêncio Total!") == "computador, silencio total!"
    engine = VoskEngine(model_path=tmp_path / "missing-vosk", wake_words=["ônix", "computador", "assistente"])
    assert engine.wake_words == ["onix", "computador", "assistente"]
    assert engine.wake_words_grammar == ["ônix", "computador", "assistente"]
    assert engine.load() is False
    assert engine.is_ready is False
    pcm = engine._to_pcm16_bytes(np.array([0.0, 0.5, -0.5], dtype=np.float32))
    assert len(pcm) == 6
    assert _extract_confidence({"text": "que horas sao", "result": [{"conf": 0.9}, {"conf": 0.7}]}) == pytest.approx(0.8)


def test_cosine_similarity_guards_nan() -> None:
    a = np.array([1.0, 0.0], dtype=np.float32)
    b = np.array([np.nan, 1.0], dtype=np.float32)
    assert cosine_similarity(a, b) == 0.0


def test_extract_voiced_audio_strips_long_silence() -> None:
    sr = 16000
    silence = np.zeros(sr * 3, dtype=np.float32)
    speech = 0.25 * np.sin(2.0 * np.pi * 220.0 * np.arange(sr, dtype=np.float32) / sr)
    combined = np.concatenate([silence, speech, silence])
    voiced = SpeakerVerifier._extract_voiced_audio(combined, sr)
    assert voiced.size < combined.size * 0.4
    assert voiced.size >= int(0.8 * sr)


def test_vault_pin_and_keys() -> None:
    vault = SecretVault(backend=_MemoryBackend())
    k1 = vault.get_or_create_key("sqlite_db_key")
    k2 = vault.get_or_create_key("sqlite_db_key")
    assert k1 == k2 and len(k1) >= 32

    with pytest.raises(ValueError):
        vault.set_pin("12")
    vault.set_pin("4829")
    assert vault.has_pin() is True
    assert vault.verify_pin("4829") is True
    assert vault.verify_pin("0000") is False


def test_speaker_verifier_encrypted_voiceprint_roundtrip(tmp_path: Path) -> None:
    vault = SecretVault(backend=_MemoryBackend())
    store = tmp_path / "voiceprint.enc"
    verifier = SpeakerVerifier(
        onnx_model_path=tmp_path / "missing.onnx",
        store_path=store,
        threshold=0.65,
        vault=vault,
    )
    vec = np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32)
    verifier._save_encrypted_voiceprint(vec)
    assert store.exists()
    raw_bytes = store.read_bytes()
    assert b"1.0" not in raw_bytes  # must be encrypted ciphertext

    verifier2 = SpeakerVerifier(
        onnx_model_path=tmp_path / "missing.onnx",
        store_path=store,
        threshold=0.65,
        vault=vault,
    )
    loaded = verifier2._load_encrypted_voiceprint()
    assert loaded is not None
    assert cosine_similarity(vec, loaded) == pytest.approx(1.0)


def test_brain_client_restricts_to_localhost() -> None:
    with pytest.raises(ValueError):
        BrainClient(host="0.0.0.0", port=8765, session_token="abc")
    client = BrainClient(host="127.0.0.1", port=8765, session_token="abc")
    assert client.url == "ws://127.0.0.1:8765"


def test_piper_tts_missing_model_graceful(tmp_path: Path) -> None:
    tts = PiperTTS(model_path=tmp_path / "missing.onnx")
    assert tts.load() is False
    assert tts.speak("olá") is False


def test_google_oauth_pkce_helper() -> None:
    from scripts.google_oauth_login import SCOPE_PRESETS, build_pkce_pair

    verifier, challenge = build_pkce_pair()
    assert len(verifier) >= 40
    assert len(challenge) >= 40
    assert verifier != challenge
    assert "gmail.readonly" in SCOPE_PRESETS["all"][0]


def test_whisper_agc_normalization() -> None:
    from python.stt.whisper_engine import WhisperEngine, normalize_speech_audio

    quiet = np.array([0.01, -0.02, 0.015], dtype=np.float32)
    boosted = normalize_speech_audio(quiet)
    assert float(np.max(np.abs(boosted))) > 0.2

    w = WhisperEngine(model_size="base", download_root="models/whisper")
    assert w.is_ready is False


def test_time_greeting_and_tts_stop() -> None:
    from python.audio.voice_pipeline import build_time_greeting

    assert build_time_greeting("Loreny", hour=9) == "Bom dia, Loreny!"
    assert build_time_greeting("Loreny", hour=14) == "Boa tarde, Loreny!"
    assert build_time_greeting("Loreny", hour=20) == "Boa noite, Loreny!"

    tts = PiperTTS(model_path="models/piper/missing.onnx")
    tts.stop()
    assert tts._abort_event.is_set() is True


def test_empathetic_checkin_phrases() -> None:
    from python.audio.voice_pipeline import build_empathetic_checkin

    msg0 = build_empathetic_checkin("Loreny", 0)
    msg1 = build_empathetic_checkin("Loreny", 1)
    assert "Loreny" in msg0 and "ajuda" in msg0.lower()
    assert "Loreny" in msg1 and msg0 != msg1
