"""Lightweight Windows global emergency hotkey using user32 RegisterHotKey."""

from __future__ import annotations

import ctypes
import sys
from collections.abc import Callable
from ctypes import wintypes

from PyQt6.QtCore import QAbstractNativeEventFilter, QByteArray

WM_HOTKEY = 0x0312
MOD_ALT = 0x0001
MOD_CONTROL = 0x0002
MOD_SHIFT = 0x0004
MOD_WIN = 0x0008
MOD_NOREPEAT = 0x4000


def parse_hotkey(combo: str) -> tuple[int, int] | None:
    """Parse a combo like 'Ctrl+Alt+Shift+K' into (modifiers, virtual_key)."""
    parts = [p.strip().upper() for p in combo.split("+") if p.strip()]
    if not parts:
        return None
    mods = MOD_NOREPEAT
    key_part = parts[-1]
    for mod in parts[:-1]:
        if mod in ("CTRL", "CONTROL"):
            mods |= MOD_CONTROL
        elif mod == "ALT":
            mods |= MOD_ALT
        elif mod == "SHIFT":
            mods |= MOD_SHIFT
        elif mod in ("WIN", "SUPER"):
            mods |= MOD_WIN
        else:
            return None

    if len(key_part) == 1 and key_part.isalnum():
        return mods, ord(key_part)
    if key_part.startswith("F") and key_part[1:].isdigit():
        fn_num = int(key_part[1:])
        if 1 <= fn_num <= 24:
            return mods, 0x6F + fn_num
    return None


class _WinMSG(ctypes.Structure):
    _fields_ = [
        ("hwnd", wintypes.HWND),
        ("message", wintypes.UINT),
        ("wParam", wintypes.WPARAM),
        ("lParam", wintypes.LPARAM),
        ("time", wintypes.DWORD),
        ("pt", wintypes.POINT),
    ]


class GlobalHotkeyFilter(QAbstractNativeEventFilter):
    """Qt native event filter listening for WM_HOTKEY on Windows."""

    def __init__(self, hotkey_id: int, on_trigger: Callable[[], None]) -> None:
        super().__init__()
        self.hotkey_id = hotkey_id
        self.on_trigger = on_trigger
        self._registered = False

    def register(self, combo: str) -> bool:
        if sys.platform != "win32":
            return False
        parsed = parse_hotkey(combo)
        if not parsed:
            return False
        mods, vk = parsed
        ok = bool(ctypes.windll.user32.RegisterHotKey(None, self.hotkey_id, mods, vk))
        self._registered = ok
        return ok

    def unregister(self) -> None:
        if sys.platform == "win32" and self._registered:
            ctypes.windll.user32.UnregisterHotKey(None, self.hotkey_id)
            self._registered = False

    def nativeEventFilter(self, event_type: QByteArray, message: int) -> tuple[bool, int]:
        if sys.platform != "win32" or event_type != b"windows_generic_MSG":
            return False, 0
        msg = ctypes.cast(int(message), ctypes.POINTER(_WinMSG)).contents
        if msg.message == WM_HOTKEY and msg.wParam == self.hotkey_id:
            self.on_trigger()
            return True, 0
        return False, 0
