"""Speaker enrollment and verification using sherpa-onnx + encrypted voiceprint."""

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


def cosine_similarity(a: np.ndarray, b: np.ndarray) -> float:
    """Compute cosine similarity between two 1D embedding vectors."""
    a_clean = np.nan_to_num(a, nan=0.0, posinf=0.0, neginf=0.0)
    b_clean = np.nan_to_num(b, nan=0.0, posinf=0.0, neginf=0.0)
    norm_a = float(np.linalg.norm(a_clean))
    norm_b = float(np.linalg.norm(b_clean))
    if norm_a == 0.0 or norm_b == 0.0:
        return 0.0
    score = float(np.dot(a_clean, b_clean) / (norm_a * norm_b))
    return score if np.isfinite(score) else 0.0


@dataclass(frozen=True)
class VerificationResult:
    verified: bool
    score: float
    enrolled: bool
    reason: str = ""


class SpeakerVerifier:
    """Lightweight ONNX speaker verification with AES-GCM encrypted voiceprint."""

    VAULT_KEY_NAME = "voiceprint_aes_key"
    MIN_VOICED_SECONDS = 0.35
    MIN_ACTIVE_RMS = 0.004

    def __init__(
        self,
        onnx_model_path: str | Path,
        store_path: str | Path,
        threshold: float = 0.52,
        sample_rate: int = 16000,
        vault: SecretVault | None = None,
    ) -> None:
        self.onnx_model_path = Path(onnx_model_path)
        self.store_path = Path(store_path)
        self.threshold = float(threshold)
        self.sample_rate = int(sample_rate)
        self.vault = vault or SecretVault()

        self._extractor: Any = None
        self._enrolled_embedding: np.ndarray | None = None
        self._enrolled_templates: list[np.ndarray] = []

    @property
    def model_available(self) -> bool:
        return self.onnx_model_path.exists()

    @property
    def is_enrolled(self) -> bool:
        return self._enrolled_embedding is not None

    @property
    def template_count(self) -> int:
        if self._enrolled_templates:
            return len(self._enrolled_templates)
        return 1 if self._enrolled_embedding is not None else 0

    def get_diagnostics(self) -> dict[str, Any]:
        """Return local diagnostics for Sherpa-ONNX speaker verification."""
        version = "not_installed"
        try:
            import sherpa_onnx

            version = str(getattr(sherpa_onnx, "__version__", "unknown"))
        except ImportError:
            pass
        return {
            "engine": "sherpa-onnx",
            "license": "Apache-2.0",
            "version": version,
            "model_path": str(self.onnx_model_path),
            "model_available": self.model_available,
            "is_enrolled": self.is_enrolled,
            "template_count": self.template_count,
            "threshold": self.threshold,
        }

    def load(self) -> bool:
        """Load ONNX speaker extractor and decrypt stored voiceprint if present."""
        if self.store_path.exists():
            self._enrolled_embedding = self._load_encrypted_voiceprint()

        if not self.onnx_model_path.exists():
            return False

        import sherpa_onnx

        config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
            model=str(self.onnx_model_path),
            num_threads=1,
            debug=False,
            provider="cpu",
        )
        if not config.validate():
            return False
        self._extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config)
        return True

    @staticmethod
    def _extract_voiced_audio(audio_float32: np.ndarray, sample_rate: int) -> np.ndarray:
        """Keep only active speech frames so long silences don't dilute the voiceprint."""
        samples = np.asarray(audio_float32, dtype=np.float32)
        frame_len = max(160, int(0.02 * sample_rate))  # 20ms frames
        total_frames = samples.size // frame_len
        if total_frames == 0:
            return samples
        trimmed = samples[: total_frames * frame_len].reshape(total_frames, frame_len)
        frame_rms = np.sqrt(np.mean(np.square(trimmed), axis=1))
        peak = float(np.max(frame_rms)) if frame_rms.size else 0.0
        if peak <= 0.0:
            return samples
        thresh = max(0.008, peak * 0.18)
        voiced = trimmed[frame_rms >= thresh]
        if voiced.size < int(0.35 * sample_rate):
            return samples
        return voiced.reshape(-1)

    def extract_embedding(self, audio_float32: np.ndarray) -> np.ndarray:
        """Compute L2-normalized speaker embedding from 16kHz float32 mono audio."""
        if self._extractor is None:
            raise RuntimeError("Modelo ONNX de timbre não carregado.")
        samples = self._extract_voiced_audio(audio_float32, self.sample_rate)
        min_samples = int(0.45 * self.sample_rate)
        if samples.size < min_samples:
            samples = np.pad(samples, (0, min_samples - samples.size), mode="constant")
        stream = self._extractor.create_stream()
        stream.accept_waveform(sample_rate=self.sample_rate, waveform=samples)
        stream.input_finished()
        emb = np.asarray(self._extractor.compute(stream), dtype=np.float32)
        emb = np.nan_to_num(emb, nan=0.0, posinf=0.0, neginf=0.0)
        norm = float(np.linalg.norm(emb))
        if norm > 0.0:
            emb = emb / norm
        return emb

    def enroll(self, audio_samples: list[np.ndarray]) -> int:
        """Create and save encrypted multi-sample voiceprint from multiple utterances."""
        if not audio_samples:
            raise ValueError("Nenhuma amostra de áudio fornecida.")
        embeddings = [self.extract_embedding(samples) for samples in audio_samples]
        mean_emb = np.mean(np.stack(embeddings, axis=0), axis=0).astype(np.float32)
        norm = float(np.linalg.norm(mean_emb))
        if norm > 0.0:
            mean_emb = mean_emb / norm
        self._enrolled_embedding = mean_emb
        self._enrolled_templates = embeddings
        self._save_encrypted_voiceprint(mean_emb, templates=embeddings)
        return int(mean_emb.shape[0])

    def _score_embedding(self, emb: np.ndarray) -> float:
        assert self._enrolled_embedding is not None
        centroid_score = cosine_similarity(self._enrolled_embedding, emb)
        if not self._enrolled_templates:
            return centroid_score
        best_template = max(cosine_similarity(tpl, emb) for tpl in self._enrolled_templates)
        blended = 0.65 * centroid_score + 0.35 * best_template
        return float(max(-1.0, min(1.0, blended)))

    def verify(self, audio_float32: np.ndarray) -> VerificationResult:
        """Verify speaker identity against stored encrypted voiceprint."""
        if self._enrolled_embedding is None:
            return VerificationResult(
                verified=False,
                score=0.0,
                enrolled=False,
                reason="voiceprint_not_enrolled",
            )
        if self._extractor is None:
            return VerificationResult(
                verified=False,
                score=0.0,
                enrolled=True,
                reason="onnx_model_missing",
            )
        voiced = self._extract_voiced_audio(audio_float32, self.sample_rate)
        voiced_rms = float(np.sqrt(np.mean(np.square(voiced)))) if voiced.size else 0.0
        min_active_samples = int(self.MIN_VOICED_SECONDS * self.sample_rate)
        if voiced.size < min_active_samples or voiced_rms < self.MIN_ACTIVE_RMS:
            return VerificationResult(
                verified=False,
                score=0.0,
                enrolled=True,
                reason="audio_too_short_or_silent",
            )
        emb = self.extract_embedding(voiced)
        score = self._score_embedding(emb)
        return VerificationResult(
            verified=score >= self.threshold,
            score=score,
            enrolled=True,
            reason="ok" if score >= self.threshold else "speaker_mismatch",
        )

    def _get_aes_key(self) -> bytes:
        raw_b64 = self.vault.get_or_create_key(self.VAULT_KEY_NAME, num_bytes=32)
        return base64.urlsafe_b64decode(raw_b64.encode("ascii"))[:32]

    def _save_encrypted_voiceprint(
        self,
        embedding: np.ndarray,
        templates: list[np.ndarray] | None = None,
    ) -> None:
        self.store_path.parent.mkdir(parents=True, exist_ok=True)
        aes = AESGCM(self._get_aes_key())
        nonce = os.urandom(12)
        payload_obj: dict[str, Any] = {
            "version": 2 if templates else 1,
            "dim": int(embedding.shape[0]),
            "vec": embedding.tolist(),
        }
        if templates:
            payload_obj["templates"] = [t.tolist() for t in templates]
        payload = json.dumps(payload_obj).encode("utf-8")
        ciphertext = aes.encrypt(nonce, payload, b"assistente-voz-voiceprint-v1")
        self.store_path.write_bytes(nonce + ciphertext)

    def _load_encrypted_voiceprint(self) -> np.ndarray | None:
        try:
            blob = self.store_path.read_bytes()
            if len(blob) < 13:
                return None
            nonce, ciphertext = blob[:12], blob[12:]
            aes = AESGCM(self._get_aes_key())
            plain = aes.decrypt(nonce, ciphertext, b"assistente-voz-voiceprint-v1")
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
