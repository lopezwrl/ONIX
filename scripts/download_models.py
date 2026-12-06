"""Download lightweight offline models (Vosk PT-BR, Piper PT-BR, ONNX voiceprint)."""

from __future__ import annotations

import shutil
import urllib.request
import zipfile
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
MODELS_DIR = ROOT_DIR / "models"

VOSK_URL = "https://alphacephei.com/vosk/models/vosk-model-small-pt-0.3.zip"
PIPER_ONNX_URL = (
    "https://huggingface.co/rhasspy/piper-voices/resolve/main/"
    "pt/pt_BR/faber/medium/pt_BR-faber-medium.onnx"
)
PIPER_JSON_URL = (
    "https://huggingface.co/rhasspy/piper-voices/resolve/main/"
    "pt/pt_BR/faber/medium/pt_BR-faber-medium.onnx.json"
)
SPEAKER_ONNX_URL = (
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/"
    "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx"
)


def download_file(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        print(f"[skip] Já existe: {dest.name}")
        return
    print(f"[download] {url} -> {dest}")
    urllib.request.urlretrieve(url, dest)


def main() -> int:
    MODELS_DIR.mkdir(parents=True, exist_ok=True)

    vosk_target = MODELS_DIR / "vosk-model-small-pt-0.3"
    if not vosk_target.exists():
        zip_path = MODELS_DIR / "vosk-model-small-pt-0.3.zip"
        download_file(VOSK_URL, zip_path)
        print("[extract] Extraindo Vosk PT-BR...")
        with zipfile.ZipFile(zip_path, "r") as zf:
            zf.extractall(MODELS_DIR)
        zip_path.unlink(missing_ok=True)
    else:
        print(f"[skip] Já existe: {vosk_target}")

    piper_dir = MODELS_DIR / "piper"
    download_file(PIPER_ONNX_URL, piper_dir / "pt_BR-faber-medium.onnx")
    download_file(PIPER_JSON_URL, piper_dir / "pt_BR-faber-medium.onnx.json")

    vp_dir = MODELS_DIR / "voiceprint"
    download_file(
        SPEAKER_ONNX_URL,
        vp_dir / "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx",
    )
    print("\nModelos offline prontos em:", MODELS_DIR)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
