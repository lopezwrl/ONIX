"""Tests for Phase 2: Sherpa-ONNX speaker ID, optional Face ID, guest mode, and mobile approval fallback."""

from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from python.audio.voice_pipeline import VoicePipeline
from python.security.vault import SecretVault
from python.voiceprint.face_id import FaceVerifier, OwnerIdentityResolver
from python.voiceprint.speaker_id import SpeakerVerifier


class _MemoryVaultBackend:
    def __init__(self) -> None:
        self.store: dict[tuple[str, str], str] = {}

    def get_password(self, service: str, key: str) -> str | None:
        return self.store.get((service, key))

    def set_password(self, service: str, key: str, value: str) -> None:
        self.store[(service, key)] = value

    def delete_password(self, service: str, key: str) -> None:
        self.store.pop((service, key), None)


def test_speaker_verifier_diagnostics_multi_template_and_silence_guard(tmp_path: Path) -> None:
    vault = SecretVault(backend=_MemoryVaultBackend())
    store = tmp_path / "voiceprint.enc"
    verifier = SpeakerVerifier(
        onnx_model_path=tmp_path / "missing.onnx",
        store_path=store,
        threshold=0.55,
        vault=vault,
    )

    diag = verifier.get_diagnostics()
    assert diag["engine"] == "sherpa-onnx"
    assert diag["license"] == "Apache-2.0"
    assert diag["is_enrolled"] is False

    # Enroll multi-template with fake extractor
    emb_owner_1 = np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32)
    emb_owner_2 = np.array([0.92, 0.39, 0.0, 0.0], dtype=np.float32)
    emb_guest = np.array([0.0, 0.0, 1.0, 0.0], dtype=np.float32)

    seq = iter([emb_owner_1, emb_owner_2])
    verifier._extractor = object()
    verifier.extract_embedding = lambda _audio: next(seq)  # type: ignore[method-assign]

    sr = 16000
    voiced = 0.25 * np.sin(2.0 * np.pi * 220.0 * np.arange(sr, dtype=np.float32) / sr)
    dim = verifier.enroll([voiced, voiced])
    assert dim == 4
    assert verifier.template_count == 2
    assert store.exists()
    assert b"0.92" not in store.read_bytes()

    # Reload from encrypted disk
    reloaded = SpeakerVerifier(
        onnx_model_path=tmp_path / "missing.onnx",
        store_path=store,
        threshold=0.55,
        vault=vault,
    )
    reloaded._enrolled_embedding = reloaded._load_encrypted_voiceprint()
    reloaded._extractor = object()
    assert reloaded.template_count == 2

    # Silent/short audio is rejected safely
    silence = np.zeros(sr, dtype=np.float32)
    res_silent = reloaded.verify(silence)
    assert res_silent.verified is False
    assert res_silent.reason == "audio_too_short_or_silent"

    # Matching owner voice passes
    reloaded.extract_embedding = lambda _a: emb_owner_1  # type: ignore[method-assign]
    res_owner = reloaded.verify(voiced)
    assert res_owner.verified is True
    assert res_owner.score > 0.9

    # Different voice fails
    reloaded.extract_embedding = lambda _a: emb_guest  # type: ignore[method-assign]
    res_guest = reloaded.verify(voiced)
    assert res_guest.verified is False
    assert res_guest.reason == "speaker_mismatch"


def test_face_verifier_optional_and_encrypted_roundtrip(tmp_path: Path) -> None:
    vault = SecretVault(backend=_MemoryVaultBackend())

    # Without OpenCV/models, load() gracefully returns False without crashing
    plain_face = FaceVerifier(
        detector_model_path=tmp_path / "missing_yunet.onnx",
        recognizer_model_path=tmp_path / "missing_sface.onnx",
        store_path=tmp_path / "faceprint.enc",
        vault=vault,
    )
    assert plain_face.load() is False
    assert plain_face.is_enrolled is False

    # With injected backend, enrolls encrypted faceprint and verifies owner vs stranger
    owner_vec = np.array([0.8, 0.6, 0.0, 0.0], dtype=np.float32)
    stranger_vec = np.array([0.0, 0.0, 0.8, 0.6], dtype=np.float32)

    class _FakeFaceBackend:
        def __init__(self, vec: np.ndarray) -> None:
            self.vec = vec

        def extract_embedding(self, _frame: np.ndarray) -> np.ndarray:
            return self.vec

        def capture_frame(self) -> np.ndarray:
            return np.zeros((32, 32, 3), dtype=np.uint8)

    backend = _FakeFaceBackend(owner_vec)
    face_store = tmp_path / "faceprint.enc"
    fv = FaceVerifier(store_path=face_store, threshold=0.38, vault=vault, backend=backend)
    dim = fv.enroll_frames([np.zeros((32, 32, 3), dtype=np.uint8)])
    assert dim == 4
    assert face_store.exists()
    assert b"0.8" not in face_store.read_bytes()

    # Reload encrypted faceprint in a fresh instance
    fv2 = FaceVerifier(store_path=face_store, threshold=0.38, vault=vault, backend=backend)
    assert fv2.load() is True
    assert fv2.is_enrolled is True
    assert fv2.verify_from_camera().verified is True

    backend.vec = stranger_vec
    res_stranger = fv2.verify_from_camera()
    assert res_stranger.verified is False
    assert res_stranger.reason == "face_mismatch"


def test_owner_identity_resolver_voice_face_guest_and_strict() -> None:
    audio = np.ones(8000, dtype=np.float32) * 0.1

    fake_voice_ok = SimpleNamespace(
        verify=lambda _a: SimpleNamespace(verified=True, score=0.88, enrolled=True, reason="ok")
    )
    fake_voice_fail = SimpleNamespace(
        verify=lambda _a: SimpleNamespace(verified=False, score=0.21, enrolled=True, reason="speaker_mismatch")
    )
    fake_face_ok = SimpleNamespace(
        is_enrolled=True,
        verify_from_camera=lambda: SimpleNamespace(verified=True, score=0.71, enrolled=True, available=True, reason="ok"),
    )
    fake_face_fail = SimpleNamespace(
        is_enrolled=True,
        verify_from_camera=lambda: SimpleNamespace(verified=False, score=0.12, enrolled=True, available=True, reason="face_mismatch"),
    )

    # 1. Owner via voice
    r1 = OwnerIdentityResolver(fake_voice_ok, enforce_verification=True, guest_mode_on_unrecognized=True)
    d1 = r1.resolve(audio)
    assert d1.role == "owner" and d1.verified is True and d1.auth_method == "voice"

    # 2. Voice mismatch + optional face match -> owner via face
    r2 = OwnerIdentityResolver(
        fake_voice_fail,
        face_verifier=fake_face_ok,  # type: ignore[arg-type]
        enforce_verification=True,
        guest_mode_on_unrecognized=True,
        face_enabled=True,
    )
    d2 = r2.resolve(audio)
    assert d2.role == "owner" and d2.verified is True and d2.auth_method == "face"

    # 3. Neither voice nor face recognized -> guest mode
    r3 = OwnerIdentityResolver(
        fake_voice_fail,
        face_verifier=fake_face_fail,  # type: ignore[arg-type]
        enforce_verification=True,
        guest_mode_on_unrecognized=True,
        face_enabled=True,
    )
    d3 = r3.resolve(audio)
    assert d3.role == "guest" and d3.verified is False and d3.auth_method == "none"

    # 4. Strict mode (guest_mode_on_unrecognized=False) -> denied
    r4 = OwnerIdentityResolver(
        fake_voice_fail,
        enforce_verification=True,
        guest_mode_on_unrecognized=False,
    )
    d4 = r4.resolve(audio)
    assert d4.role == "denied" and d4.verified is False


def test_voice_pipeline_sends_guest_role_and_honors_mobile_approval() -> None:
    sent_payloads: list[dict[str, object]] = []
    spoken: list[str] = []

    class _FakeBrain:
        is_connected = True

        def request(self, payload: dict[str, object], timeout: float = 5.0) -> dict[str, object]:
            del timeout
            sent_payloads.append(payload)
            if payload.get("type") == "pending_status":
                return {
                    "status": "resolved",
                    "resolution": "approved",
                    "via": "mobile_pwa",
                    "response": {"status": "ok", "reply": "Ação executada após aprovação no celular."},
                }
            return {"status": "ok", "reply": "São 14 horas."}

    fake_voice_fail = SimpleNamespace(
        is_enrolled=True,
        verify=lambda _a: SimpleNamespace(verified=False, score=0.18, enrolled=True, reason="speaker_mismatch"),
    )
    pipeline = VoicePipeline(
        config={
            "voiceprint": {"enforce_verification": True, "guest_mode_on_unrecognized": True},
            "face_id": {"enabled": False},
            "integrations": {"gemini_live": {"enabled": False}},
        },
        mic_monitor=None,
        vosk_engine=SimpleNamespace(is_ready=True, reset_wake=lambda: None),  # type: ignore[arg-type]
        speaker_verifier=fake_voice_fail,  # type: ignore[arg-type]
        tts=SimpleNamespace(is_ready=True, speak=lambda txt, on_level=None: (spoken.append(txt), True)[1], stop=lambda: None),  # type: ignore[arg-type]
        brain_client=_FakeBrain(),  # type: ignore[arg-type]
        vault=SimpleNamespace(verify_pin=lambda _p: False),  # type: ignore[arg-type]
        on_state=lambda _s: None,
        on_speaking_level=lambda _l: None,
        on_emergency_pause=lambda: None,
        request_pin=lambda _s, _c: (False, "", ""),  # user closed desktop PIN dialog after approving on phone
    )

    pipeline._handle_command("que horas são", 0.92, np.ones(8000, dtype=np.float32) * 0.2)
    assert sent_payloads[0]["actorRole"] == "guest"
    assert sent_payloads[0]["speakerVerified"] is False

    # Mobile approval resolves a needs_pin flow cleanly when desktop dialog is closed
    pipeline._process_brain_response(
        {
            "status": "needs_pin",
            "requestId": "req-mobile-1",
            "actionSummary": "Enviar e-mail",
            "mobileApprovalAvailable": True,
            "reply": "Informe seu PIN ou aprove pelo celular.",
        }
    )
    assert any(p.get("type") == "pending_status" and p.get("requestId") == "req-mobile-1" for p in sent_payloads)
    assert any("aprovação no celular" in line for line in spoken)
