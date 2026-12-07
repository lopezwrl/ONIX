"""Cross-platform OS layer factory and exports."""

from __future__ import annotations

import platform

from typing import Any

from python.os_layer.base import OSAdapter, OSResult, is_protected_process
from python.os_layer.os_linux import LinuxOSAdapter
from python.os_layer.os_mac import MacOSAdapter
from python.os_layer.os_windows import WindowsOSAdapter

__all__ = [
    "OSAdapter",
    "OSResult",
    "WindowsOSAdapter",
    "MacOSAdapter",
    "LinuxOSAdapter",
    "get_os_adapter",
    "is_protected_process",
]

_ADAPTER_MAP: dict[str, type[OSAdapter]] = {
    "windows": WindowsOSAdapter,
    "win32": WindowsOSAdapter,
    "darwin": MacOSAdapter,
    "macos": MacOSAdapter,
    "mac": MacOSAdapter,
    "linux": LinuxOSAdapter,
}


def get_os_adapter(
    system_name: str | None = None,
    *,
    guardrails: Any | None = None,
    audit_logger: Any | None = None,
    emergency_controller: Any | None = None,
) -> OSAdapter:
    """Return the OSAdapter matching system_name or platform.system()."""
    raw = platform.system() if system_name is None else str(system_name)
    key = raw.strip().lower()
    adapter_cls = _ADAPTER_MAP.get(key)
    if adapter_cls is None:
        raise ValueError(f"Sistema operacional não suportado: {raw!r}")
    return adapter_cls(
        guardrails=guardrails,
        audit_logger=audit_logger,
        emergency_controller=emergency_controller,
    )
