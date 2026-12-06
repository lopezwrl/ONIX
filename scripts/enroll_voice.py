"""Interactive voiceprint enrollment and PIN setup script."""

from __future__ import annotations

import getpass
import sys
from pathlib import Path

import numpy as np
import sounddevice as sd

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from python.config import load_config
from python.security.vault import SecretVault
from python.voiceprint.speaker_id import SpeakerVerifier


def record_phrase(prompt: str, seconds: float = 3.5, sample_rate: int = 16000) -> np.ndarray:
    input(f"\nPressione ENTER e diga: \"{prompt}\" ")
    print("Gravando...")
    audio = sd.rec(int(seconds * sample_rate), samplerate=sample_rate, channels=1, dtype="float32")
    sd.wait()
    print("Ok!")
    return audio[:, 0]


def main() -> int:
    cfg = load_config()
    vault = SecretVault()
    vp_cfg = cfg["voiceprint"]
    sample_rate = int(cfg["audio"]["sample_rate"])

    verifier = SpeakerVerifier(
        onnx_model_path=ROOT_DIR / vp_cfg["onnx_model_path"],
        store_path=ROOT_DIR / vp_cfg["store_path"],
        threshold=float(vp_cfg["similarity_threshold"]),
        sample_rate=sample_rate,
        vault=vault,
    )
    if not verifier.load():
        print(f"Modelo ONNX não encontrado em: {verifier.onnx_model_path}")
        print("Execute primeiro: python\\scripts\\download_models.py")
        return 1

    samples = [record_phrase(p, sample_rate=sample_rate) for p in vp_cfg["enroll_phrases"]]
    dim = verifier.enroll(samples)
    print(f"\nVoiceprint criptografado salvo ({dim} dimensões) em {verifier.store_path}")

    if not vault.has_pin():
        while True:
            pin = getpass.getpass("Cadastre seu PIN numérico (4-12 dígitos) para ações de alto risco: ")
            try:
                vault.set_pin(pin)
                print("PIN salvo com hash PBKDF2 no cofre do sistema.")
                break
            except ValueError as exc:
                print(exc)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
