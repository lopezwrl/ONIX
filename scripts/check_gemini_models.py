"""List text models enabled on the user's stored Gemini API key (never prints the key)."""

from __future__ import annotations

import json
import os
import sys
import urllib.request
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from python.security.vault import SecretVault

EXCLUDED = ("-image", "-tts", "-audio", "-live", "-robotics", "-computer", "embedding", "imagen", "veo", "aqa")


def main() -> int:
    key = os.environ.get("GEMINI_API_KEY") or SecretVault().get("gemini_api_key")
    if not key:
        print("Nenhuma chave encontrada. Cadastre com: scripts\\set_secret.py gemini")
        return 1

    req = urllib.request.Request(
        "https://generativelanguage.googleapis.com/v1beta/models",
        headers={"x-goog-api-key": key},
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        data = json.loads(resp.read().decode("utf-8"))

    models = data.get("models", [])
    text_models = []
    for m in models:
        methods = m.get("supportedGenerationMethods", [])
        name = str(m.get("name", "")).replace("models/", "")
        if "generateContent" in methods and not any(tag in name.lower() for tag in EXCLUDED):
            text_models.append(name)

    print("Modelos de texto disponíveis na sua chave:")
    for name in text_models:
        print(f" - {name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
