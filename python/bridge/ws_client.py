"""Secure localhost WebSocket client bridging Python voice UI to Node brain."""

from __future__ import annotations

import json
import threading
import time
import uuid
from typing import Any


class BrainClient:
    """Synchronous-friendly WebSocket client bound strictly to 127.0.0.1."""

    def __init__(self, host: str = "127.0.0.1", port: int = 8765, session_token: str = "") -> None:
        if host not in ("127.0.0.1", "localhost"):
            raise ValueError("Bridge só pode conectar em 127.0.0.1/localhost.")
        self.url = f"ws://{host}:{int(port)}"
        self.session_token = session_token
        self._lock = threading.Lock()
        self._ws: Any = None

    @property
    def is_connected(self) -> bool:
        return self._ws is not None

    def connect(self, timeout: float = 3.0) -> bool:
        from websockets.sync.client import connect

        deadline = time.monotonic() + max(0.5, timeout)
        while True:
            with self._lock:
                if self._ws is not None:
                    return True
                try:
                    self._ws = connect(
                        self.url,
                        additional_headers={"X-Session-Token": self.session_token},
                        open_timeout=min(2.0, max(0.5, timeout)),
                        close_timeout=2.0,
                    )
                    return True
                except Exception:
                    self._ws = None
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.25)

    def close(self) -> None:
        with self._lock:
            if self._ws is not None:
                try:
                    self._ws.close()
                except Exception:
                    pass
                self._ws = None

    def request(self, payload: dict[str, Any], timeout: float = 20.0) -> dict[str, Any]:
        """Send a JSON request and await its matching JSON response."""
        req_id = str(payload.get("id") or uuid.uuid4().hex)
        msg = {**payload, "id": req_id}

        with self._lock:
            if self._ws is None and not self._connect_locked():
                return {"id": req_id, "status": "offline", "reply": "Cérebro Node desconectado."}
            try:
                self._ws.send(json.dumps(msg, ensure_ascii=False))
                raw = self._ws.recv(timeout=timeout)
                return json.loads(raw)
            except Exception as exc:
                try:
                    self._ws.close()
                except Exception:
                    pass
                self._ws = None
                return {"id": req_id, "status": "offline", "reply": f"Erro na ponte local: {exc}"}

    def _connect_locked(self) -> bool:
        from websockets.sync.client import connect

        try:
            self._ws = connect(
                self.url,
                additional_headers={"X-Session-Token": self.session_token},
                open_timeout=2.0,
                close_timeout=2.0,
            )
            return True
        except Exception:
            self._ws = None
            return False
