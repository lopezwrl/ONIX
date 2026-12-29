"""Optional local face recognition (OpenCV Zoo: YuNet + SFace) and owner identity resolver.

All face embeddings stay strictly local, encrypted with AES-GCM in data/faceprint.enc,
and are never sent to Gemini or saved as raw camera photos.
"""

from __future__ import annotations

import base64
import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from python.security.vault import SecretVault
from python.voiceprint.speaker_id import SpeakerVerifier, VerificationResult, cosine_similarity


@dataclass(frozen=True)
class FaceVerificationResult:
    verified: bool
    score: float
    enrolled: bool
    available: bool
    reason: str = ""


@dataclass(frozen=True)
class IdentityDecision:
    role: str  # "owner" | "guest" | "denied"
    verified: bool
    auth_method: str  # "voice" | "face" | "bypass" | "none"
    voice_score: float = 0.0
    face_score: float = 0.0
    voice_enrolled: bool = False
    face_enrolled: bool = False
    reason: str = ""


class FaceVerifier:
    """Optional YuNet (detection) + SFace (recognition) verifier with AES-GCM storage."""

    VAULT_KEY_NAME = "faceprint_aes_key"

    def __init__(
        self,
        detector_model_path: str | Path = "models/face/face_detection_yunet_2023mar.onnx",
        recognizer_model_path: str | Path = "models/face/face_recognition_sface_2021dec.onnx",
        store_path: str | Path = "data/faceprint.enc",
        threshold: float = 0.38,
        camera_index: int = 0,
        vault: SecretVault | None = None,
        backend: Any | None = None,
    ) -> None:
        self.detector_model_path = Path(detector_model_path)
        self.recognizer_model_path = Path(recognizer_model_path)
        self.store_path = Path(store_path)
        self.threshold = float(threshold)
        self.camera_index = int(camera_index)
        self.vault = vault or SecretVault()
        self._backend = backend

        self._detector: Any = None
        self._recognizer: Any = None
        self._enrolled_embedding: np.ndarray | None = None
        self._enrolled_templates: list[np.ndarray] = []

    @property
    def models_available(self) -> bool:
        if self._backend is not None:
            return True
        return self.detector_model_path.exists() and self.recognizer_model_path.exists()

    @property
    def is_enrolled(self) -> bool:
        return self._enrolled_embedding is not None

    @property
    def is_ready(self) -> bool:
        if self._backend is not None:
            return True
        return self._detector is not None and self._recognizer is not None

    def load(self) -> bool:
        """Load encrypted faceprint and lazily initialize OpenCV YuNet + SFace if installed."""
        if self.store_path.exists():
            self._enrolled_embedding = self._load_encrypted_faceprint()

        if self._backend is not None:
            return True

        if not self.models_available:
            return False

        try:
            import cv2
        except ImportError:
            return False

        if not hasattr(cv2, "FaceDetectorYN") or not hasattr(cv2, "FaceRecognizerSF"):
            return False

        try:
            self._detector = cv2.FaceDetectorYN.create(
                str(self.detector_model_path),
                "",
                (320, 320),
                0.85,
                0.3,
                5000,
            )
            self._recognizer = cv2.FaceRecognizerSF.create(
                str(self.recognizer_model_path),
                "",
            )
            return True
        except Exception:
            self._detector = None
            self._recognizer = None
            return False

    def extract_embedding(self, frame_bgr: np.ndarray) -> np.ndarray | None:
        """Extract a normalized 128-D SFace embedding from a single BGR image frame."""
        if self._backend is not None:
            emb = self._backend.extract_embedding(frame_bgr)
            if emb is None:
                return None
            return self._normalize_embedding(emb)

        if self._detector is None or self._recognizer is None:
            return None

        if frame_bgr is None or getattr(frame_bgr, "ndim", 0) < 2:
            return None

        height, width = int(frame_bgr.shape[0]), int(frame_bgr.shape[1])
        if height <= 0 or width <= 0:
            return None

        self._detector.setInputSize((width, height))
        _, faces = self._detector.detect(frame_bgr)
        if faces is None or len(faces) == 0:
            return None

        # Pick highest-confidence face
        best_face = max(faces, key=lambda f: float(f[-1]))
        aligned = self._recognizer.alignCrop(frame_bgr, best_face)
        feat = self._recognizer.feature(aligned)
        return self._normalize_embedding(feat)

    @staticmethod
    def _normalize_embedding(raw: np.ndarray) -> np.ndarray:
        emb = np.asarray(raw, dtype=np.float32).reshape(-1)
        emb = np.nan_to_num(emb, nan=0.0, posinf=0.0, neginf=0.0)
        norm = float(np.linalg.norm(emb))
        if norm > 0.0:
            emb = emb / norm
        return emb

    def enroll_embeddings(self, embeddings: list[np.ndarray]) -> int:
        """Store encrypted average + individual face embeddings locally."""
        if not embeddings:
            raise ValueError("Nenhum embedding facial fornecido.")
        normalized = [self._normalize_embedding(e) for e in embeddings]
        mean_emb = self._normalize_embedding(np.mean(np.stack(normalized, axis=0), axis=0))
        self._enrolled_embedding = mean_emb
        self._enrolled_templates = normalized
        self._save_encrypted_faceprint(mean_emb, templates=normalized)
        return int(mean_emb.shape[0])

    def enroll_frames(self, frames: list[np.ndarray]) -> int:
        """Extract face embeddings from BGR frames and store encrypted faceprint."""
        embs: list[np.ndarray] = []
        for frame in frames:
            emb = self.extract_embedding(frame)
            if emb is not None:
                embs.append(emb)
        if not embs:
            raise ValueError("Nenhum rosto detectado nas amostras fornecidas.")
        return self.enroll_embeddings(embs)

    def verify_embedding(self, emb: np.ndarray) -> FaceVerificationResult:
        if self._enrolled_embedding is None:
            return FaceVerificationResult(
                verified=False,
                score=0.0,
                enrolled=False,
                available=self.is_ready,
                reason="faceprint_not_enrolled",
            )
        norm_emb = self._normalize_embedding(emb)
        centroid = cosine_similarity(self._enrolled_embedding, norm_emb)
        if self._enrolled_templates:
            best_tpl = max(cosine_similarity(t, norm_emb) for t in self._enrolled_templates)
            score = float(max(-1.0, min(1.0, 0.65 * centroid + 0.35 * best_tpl)))
        else:
            score = centroid
        return FaceVerificationResult(
            verified=score >= self.threshold,
            score=score,
            enrolled=True,
            available=True,
            reason="ok" if score >= self.threshold else "face_mismatch",
        )

    def verify_frame(self, frame_bgr: np.ndarray) -> FaceVerificationResult:
        if self._enrolled_embedding is None:
            return FaceVerificationResult(
                verified=False,
                score=0.0,
                enrolled=False,
                available=self.is_ready,
                reason="faceprint_not_enrolled",
            )
        if not self.is_ready:
            return FaceVerificationResult(
                verified=False,
                score=0.0,
                enrolled=True,
                available=False,
                reason="face_models_or_opencv_missing",
            )
        emb = self.extract_embedding(frame_bgr)
        if emb is None:
            return FaceVerificationResult(
                verified=False,
                score=0.0,
                enrolled=True,
                available=True,
                reason="no_face_detected",
            )
        return self.verify_embedding(emb)

    def verify_from_camera(self, max_frames: int = 3) -> FaceVerificationResult:
        """Capture up to max_frames from the local camera, verify, and immediately release it."""
        if self._enrolled_embedding is None:
            return FaceVerificationResult(
                verified=False,
                score=0.0,
                enrolled=False,
                available=self.is_ready,
                reason="faceprint_not_enrolled",
            )
        if self._backend is not None and hasattr(self._backend, "capture_frame"):
            frame = self._backend.capture_frame()
            if frame is None:
                return FaceVerificationResult(
                    verified=False,
                    score=0.0,
                    enrolled=True,
                    available=True,
                    reason="camera_frame_unavailable",
                )
            return self.verify_frame(frame)

        if not self.is_ready:
            return FaceVerificationResult(
                verified=False,
                score=0.0,
                enrolled=True,
                available=False,
                reason="face_models_or_opencv_missing",
            )

        try:
            import cv2
        except ImportError:
            return FaceVerificationResult(
                verified=False,
                score=0.0,
                enrolled=True,
                available=False,
                reason="opencv_not_installed",
            )

        cap = cv2.VideoCapture(self.camera_index)
        if not cap or not cap.isOpened():
            return FaceVerificationResult(
                verified=False,
                score=0.0,
                enrolled=True,
                available=False,
                reason="camera_unavailable",
            )
        best = FaceVerificationResult(
            verified=False,
            score=0.0,
            enrolled=True,
            available=True,
            reason="no_face_detected",
        )
        try:
            for _ in range(max(1, int(max_frames))):
                ok, frame = cap.read()
                if not ok or frame is None:
                    continue
                res = self.verify_frame(frame)
                if res.score >= best.score:
                    best = res
                if res.verified:
                    return res
        finally:
            cap.release()
        return best

    def _get_aes_key(self) -> bytes:
        raw_b64 = self.vault.get_or_create_key(self.VAULT_KEY_NAME, num_bytes=32)
        return base64.urlsafe_b64decode(raw_b64.encode("ascii"))[:32]

    def _save_encrypted_faceprint(
        self,
        embedding: np.ndarray,
        templates: list[np.ndarray] | None = None,
    ) -> None:
        self.store_path.parent.mkdir(parents=True, exist_ok=True)
        aes = AESGCM(self._get_aes_key())
        nonce = os.urandom(12)
        payload_obj: dict[str, Any] = {
            "version": 1,
            "dim": int(embedding.shape[0]),
            "vec": embedding.tolist(),
        }
        if templates:
            payload_obj["templates"] = [t.tolist() for t in templates]
        payload = json.dumps(payload_obj).encode("utf-8")
        ciphertext = aes.encrypt(nonce, payload, b"assistente-voz-faceprint-v1")
        self.store_path.write_bytes(nonce + ciphertext)

    def _load_encrypted_faceprint(self) -> np.ndarray | None:
        try:
            blob = self.store_path.read_bytes()
            if len(blob) < 13:
                return None
            nonce, ciphertext = blob[:12], blob[12:]
            aes = AESGCM(self._get_aes_key())
            plain = aes.decrypt(nonce, ciphertext, b"assistente-voz-faceprint-v1")
            data = json.loads(plain.decode("utf-8"))
            vec = np.asarray(data["vec"], dtype=np.float32)
            raw_templates = data.get("templates")
            if isinstance(raw_templates, list) and raw_templates:
                self._enrolled_templates = [np.asarray(t, dtype=np.float32) for t in raw_templates]
            else:
                self._enrolled_templates = [vec]
            return vec
        except Exception:
            return None


class OwnerIdentityResolver:
    """Combines voiceprint (primary) + optional face verification into owner/guest/denied."""

    def __init__(
        self,
        speaker_verifier: SpeakerVerifier | Any,
        face_verifier: FaceVerifier | None = None,
        *,
        enforce_verification: bool = False,
        guest_mode_on_unrecognized: bool = True,
        face_enabled: bool = False,
    ) -> None:
        self.speaker_verifier = speaker_verifier
        self.face_verifier = face_verifier
        self.enforce_verification = bool(enforce_verification)
        self.guest_mode_on_unrecognized = bool(guest_mode_on_unrecognized)
        self.face_enabled = bool(face_enabled)

    def resolve(self, audio_float32: np.ndarray) -> IdentityDecision:
        vr: VerificationResult = self.speaker_verifier.verify(audio_float32)
        face_enrolled = bool(self.face_verifier is not None and self.face_verifier.is_enrolled)

        if not self.enforce_verification:
            return IdentityDecision(
                role="owner",
                verified=True,
                auth_method="voice" if vr.verified else "bypass",
                voice_score=vr.score,
                voice_enrolled=vr.enrolled,
                face_enrolled=face_enrolled,
                reason="verification_not_enforced",
            )

        if not vr.enrolled and not (self.face_enabled and face_enrolled):
            return IdentityDecision(
                role="owner",
                verified=True,
                auth_method="bypass",
                voice_score=vr.score,
                voice_enrolled=False,
                face_enrolled=face_enrolled,
                reason="owner_biometrics_not_enrolled",
            )

        if vr.enrolled and vr.verified:
            return IdentityDecision(
                role="owner",
                verified=True,
                auth_method="voice",
                voice_score=vr.score,
                voice_enrolled=True,
                face_enrolled=face_enrolled,
                reason="ok",
            )

        face_score = 0.0
        face_reason = ""
        if self.face_enabled and self.face_verifier is not None and self.face_verifier.is_enrolled:
            fr = self.face_verifier.verify_from_camera()
            face_score = fr.score
            face_reason = fr.reason
            if fr.verified:
                return IdentityDecision(
                    role="owner",
                    verified=True,
                    auth_method="face",
                    voice_score=vr.score,
                    face_score=fr.score,
                    voice_enrolled=vr.enrolled,
                    face_enrolled=True,
                    reason="ok_via_face",
                )

        role = "guest" if self.guest_mode_on_unrecognized else "denied"
        return IdentityDecision(
            role=role,
            verified=False,
            auth_method="none",
            voice_score=vr.score,
            face_score=face_score,
            voice_enrolled=vr.enrolled,
            face_enrolled=face_enrolled,
            reason=face_reason or vr.reason or "unrecognized_speaker",
        )
