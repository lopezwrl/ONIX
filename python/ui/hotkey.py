"""Emergency global hotkey (Win32 RegisterHotKey on Windows + Qt QShortcut fallback elsewhere)."""

from __future__ import annotations

import ctypes
import sys
from collections.abc import Callable
from ctypes import wintypes

from PyQt6.QtCore import QAbstractNativeEventFilter, QByteArray, QCoreApplication, Qt
from PyQt6.QtGui import QKeySequence, QShortcut
from PyQt6.QtWidgets import QWidget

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


class CrossPlatformEmergencyHotkey:
    """Cross-platform emergency hotkey: Win32 native filter on Windows, QShortcut fallback elsewhere."""

    def __init__(
        self,
        on_trigger: Callable[[], None],
        combo: str = "Ctrl+Alt+Shift+K",
        parent: QWidget | None = None,
        hotkey_id: int = 1,
        platform_name: str | None = None,
    ) -> None:
        self.on_trigger = on_trigger
        self.combo = combo
        self.parent = parent
        self.hotkey_id = hotkey_id
        self._platform = platform_name
        self._win_filter: GlobalHotkeyFilter | None = None
        self._app: QCoreApplication | None = None
        self._shortcut: QShortcut | None = None
        self.backend: str | None = None
        self._registered = False

    @property
    def is_registered(self) -> bool:
        return self._registered

    def register(
        self,
        combo: str | None = None,
        *,
        app: QCoreApplication | None = None,
        parent: QWidget | None = None,
    ) -> bool:
        self.unregister()
        active_combo = (combo or self.combo).strip()
        if not active_combo:
            return False
        self.combo = active_combo
        target_parent = parent if parent is not None else self.parent
        current_platform = self._platform or sys.platform

        if current_platform == "win32":
            win_filter = GlobalHotkeyFilter(hotkey_id=self.hotkey_id, on_trigger=self.on_trigger)
            if win_filter.register(active_combo):
                self._win_filter = win_filter
                target_app = app or QCoreApplication.instance()
                if target_app is not None:
                    target_app.installNativeEventFilter(win_filter)
                    self._app = target_app
                self.backend = "win32"
                self._registered = True
                return True

        if target_parent is None:
            return False

        seq = QKeySequence(active_combo)
        if seq.isEmpty():
            return False

        shortcut = QShortcut(seq, target_parent)
        shortcut.setContext(Qt.ShortcutContext.ApplicationShortcut)
        shortcut.activated.connect(self.on_trigger)
        self._shortcut = shortcut
        self.backend = "qshortcut"
        self._registered = True
        return True

    def unregister(self) -> None:
        if self._win_filter is not None:
            if self._app is not None:
                try:
                    self._app.removeNativeEventFilter(self._win_filter)
                except Exception:
                    pass
                self._app = None
            self._win_filter.unregister()
            self._win_filter = None

        if self._shortcut is not None:
            try:
                self._shortcut.setEnabled(False)
                self._shortcut.setParent(None)
            except Exception:
                pass
            self._shortcut = None

        self.backend = None
        self._registered = False

    def trigger(self) -> None:
        self.on_trigger()
