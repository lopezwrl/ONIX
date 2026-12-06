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

    def __init__(
        self,
        onnx_model_path: str | Path,
        store_path: str | Path,
        threshold: float = 0.65,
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

    @property
    def model_available(self) -> bool:
        return self.onnx_model_path.exists()

    @property
    def is_enrolled(self) -> bool:
        return self._enrolled_embedding is not None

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
        """Create and save encrypted average voiceprint from multiple utterances."""
        if not audio_samples:
            raise ValueError("Nenhuma amostra de áudio fornecida.")
        embeddings = [self.extract_embedding(samples) for samples in audio_samples]
        mean_emb = np.mean(np.stack(embeddings, axis=0), axis=0).astype(np.float32)
        norm = float(np.linalg.norm(mean_emb))
        if norm > 0.0:
            mean_emb = mean_emb / norm
        self._enrolled_embedding = mean_emb
        self._save_encrypted_voiceprint(mean_emb)
        return int(mean_emb.shape[0])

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
        emb = self.extract_embedding(audio_float32)
        score = cosine_similarity(self._enrolled_embedding, emb)
        return VerificationResult(
            verified=score >= self.threshold,
            score=score,
            enrolled=True,
            reason="ok" if score >= self.threshold else "speaker_mismatch",
        )

    def _get_aes_key(self) -> bytes:
        raw_b64 = self.vault.get_or_create_key(self.VAULT_KEY_NAME, num_bytes=32)
        return base64.urlsafe_b64decode(raw_b64.encode("ascii"))[:32]

    def _save_encrypted_voiceprint(self, embedding: np.ndarray) -> None:
        self.store_path.parent.mkdir(parents=True, exist_ok=True)
        aes = AESGCM(self._get_aes_key())
        nonce = os.urandom(12)
        payload = json.dumps({"dim": int(embedding.shape[0]), "vec": embedding.tolist()}).encode("utf-8")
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
            return np.asarray(data["vec"], dtype=np.float32)
        except Exception:
            return None
