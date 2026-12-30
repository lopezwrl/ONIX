"""Config loader for the voice assistant with automatic local OS account detection."""

from __future__ import annotations

import getpass
import json
import os
import socket
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG_PATH = ROOT_DIR / "config" / "default.json"


def detect_local_user_name() -> str:
    """Detect the active local OS account name (Windows, macOS, Linux)."""
    candidates: list[str] = []
    try:
        candidates.append(getpass.getuser())
    except Exception:
        pass
    for key in ("USERNAME", "USER", "LOGNAME"):
        val = os.environ.get(key)
        if val:
            candidates.append(val)
    for raw in candidates:
        clean = str(raw or "").strip()
        if clean:
            return clean
    return "Usuário"


def resolve_profile_identity(cfg: dict[str, Any]) -> dict[str, Any]:
    """Resolve owner_name='auto' to the local OS user while preserving developer_name."""
    profile = cfg.setdefault("profile", {})
    raw_owner = str(profile.get("owner_name") or "").strip()
    if not raw_owner or raw_owner.lower() == "auto":
        profile["owner_name"] = detect_local_user_name()
    if not str(profile.get("developer_name") or "").strip():
        profile["developer_name"] = "Loreny"
    if not str(profile.get("computer_name") or "").strip():
        try:
            profile["computer_name"] = socket.gethostname()
        except Exception:
            profile["computer_name"] = ""
    return cfg


def load_config(path: Path | None = None) -> dict[str, Any]:
    """Load configuration JSON from disk and resolve dynamic local profile identity."""
    cfg_path = path or DEFAULT_CONFIG_PATH
    with cfg_path.open("r", encoding="utf-8") as f:
        cfg = json.load(f)
    return resolve_profile_identity(cfg)
