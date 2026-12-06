"""OS keyring secret storage (Windows Credential Manager / Keychain / libsecret)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import secrets
from typing import Protocol

SERVICE_NAME = "AssistenteVozPersonal"


class SecretBackend(Protocol):
    def get_password(self, service: str, key: str) -> str | None: ...
    def set_password(self, service: str, key: str, value: str) -> None: ...
    def delete_password(self, service: str, key: str) -> None: ...


class SecretVault:
    """Manages secrets strictly in the OS credential vault, never in plaintext files."""

    def __init__(self, service: str = SERVICE_NAME, backend: SecretBackend | None = None) -> None:
        self.service = service
        if backend is None:
            import keyring
            self._backend: SecretBackend = keyring
        else:
            self._backend = backend

    def get(self, name: str) -> str | None:
        return self._backend.get_password(self.service, name)

    def set(self, name: str, value: str) -> None:
        self._backend.set_password(self.service, name, value)

    def delete(self, name: str) -> None:
        try:
            self._backend.delete_password(self.service, name)
        except Exception:
            pass

    def get_or_create_key(self, name: str, num_bytes: int = 32) -> str:
        existing = self.get(name)
        if existing:
            return existing
        token = base64.urlsafe_b64encode(os.urandom(num_bytes)).decode("ascii")
        self.set(name, token)
        return token

    def set_pin(self, pin: str) -> None:
        clean = pin.strip()
        if not clean.isdigit() or not (4 <= len(clean) <= 12):
            raise ValueError("PIN deve ter entre 4 e 12 dígitos numéricos.")
        salt = secrets.token_hex(16)
        digest = hashlib.pbkdf2_hmac("sha256", clean.encode("utf-8"), salt.encode("ascii"), 150_000).hex()
        self.set("user_pin_hash", f"{salt}${digest}")

    def verify_pin(self, pin: str) -> bool:
        stored = self.get("user_pin_hash")
        if not stored or "$" not in stored:
            return False
        salt, expected = stored.split("$", 1)
        actual = hashlib.pbkdf2_hmac("sha256", pin.strip().encode("utf-8"), salt.encode("ascii"), 150_000).hex()
        return hmac.compare_digest(actual, expected)

    def has_pin(self) -> bool:
        return bool(self.get("user_pin_hash"))
