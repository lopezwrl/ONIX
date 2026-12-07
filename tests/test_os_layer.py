"""Unit tests for Etapa 3: cross-platform OS layer (Windows, macOS, Linux)."""

from __future__ import annotations

import builtins
import platform
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from python.os_layer import (
    LinuxOSAdapter,
    MacOSAdapter,
    OSResult,
    WindowsOSAdapter,
    get_os_adapter,
    is_protected_process,
)


def _install_fake_pyautogui(monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    calls: list[tuple[str, tuple[object, ...], dict[str, object]]] = []
    fake_pg = SimpleNamespace(
        FAILSAFE=False,
        PAUSE=0.0,
        click=lambda **kw: calls.append(("click", (), kw)),
        moveTo=lambda *a, **kw: calls.append(("moveTo", a, kw)),
        scroll=lambda *a, **kw: calls.append(("scroll", a, kw)),
        write=lambda *a, **kw: calls.append(("write", a, kw)),
        hotkey=lambda *a, **kw: calls.append(("hotkey", a, kw)),
        calls=calls,
    )
    monkeypatch.setitem(sys.modules, "pyautogui", fake_pg)
    return fake_pg


def _mock_subprocess_run(
    monkeypatch: pytest.MonkeyPatch,
    handler,
) -> list[tuple[list[str], dict[str, object]]]:
    recorded: list[tuple[list[str], dict[str, object]]] = []

    def fake_run(args, **kwargs):
        assert kwargs.get("shell") is False, f"subprocess.run called without shell=False: {args}, {kwargs}"
        assert isinstance(args, list), f"args must be list, got {type(args)}"
        recorded.append((args, kwargs))
        return handler(args, kwargs)

    monkeypatch.setattr(subprocess, "run", fake_run)
    return recorded


def test_get_os_adapter_selection_and_unknown_error(monkeypatch: pytest.MonkeyPatch) -> None:
    assert isinstance(get_os_adapter("Windows"), WindowsOSAdapter)
    assert isinstance(get_os_adapter("Darwin"), MacOSAdapter)
    assert isinstance(get_os_adapter("Linux"), LinuxOSAdapter)

    monkeypatch.setattr(platform, "system", lambda: "Darwin")
    assert isinstance(get_os_adapter(), MacOSAdapter)

    monkeypatch.setattr(platform, "system", lambda: "Linux")
    assert isinstance(get_os_adapter(), LinuxOSAdapter)

    monkeypatch.setattr(platform, "system", lambda: "Windows")
    assert isinstance(get_os_adapter(), WindowsOSAdapter)

    with pytest.raises(ValueError):
        get_os_adapter("Plan9")


@pytest.mark.parametrize(
    "name",
    [
        "ônix",
        "Ônix - Assistente",
        "assistente",
        "assistente-voz",
        "python",
        "python.exe",
        "python3.12",
        "pythonw",
        "node",
        "node.exe",
        "windowsterminal",
        "WindowsTerminal.exe",
        "cmd",
        "cmd.exe",
        "powershell",
        "pwsh",
        "explorer",
        "explorer.exe",
        "code",
        "Visual Studio Code",
        "terminal",
        "Terminal.app",
        "iterm2",
    ],
)
def test_is_protected_process_blocks_sensitive_names(name: str) -> None:
    assert is_protected_process(name) is True


@pytest.mark.parametrize(
    "name",
    ["notepad", "notepad.exe", "calculator", "firefox", "chrome", "spotify", "xcode", ""],
)
def test_is_protected_process_allows_regular_apps(name: str) -> None:
    assert is_protected_process(name) is False


def test_mouse_and_keyboard_shared_methods_and_hotkey_normalization(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake_pg = _install_fake_pyautogui(monkeypatch)

    win = WindowsOSAdapter()
    mac = MacOSAdapter()
    lin = LinuxOSAdapter()

    r_click = win.mouse_click(100, 200, button="right", clicks=2)
    assert r_click.ok is True
    assert fake_pg.FAILSAFE is True

    assert win.mouse_click(button="invalid").ok is False
    assert win.mouse_move(10, 20).ok is True
    assert win.mouse_scroll(-3, x=50, y=60).ok is True
    assert win.mouse_scroll(5).ok is True
    assert win.type_text("ola").ok is True
    assert win.type_text("").ok is False
    assert win.press_hotkey().ok is False

    win.press_hotkey("ctrl", "c")
    lin.press_hotkey("ctrl", "c")
    mac.press_hotkey("ctrl", "c")

    hotkey_calls = [c[1] for c in fake_pg.calls if c[0] == "hotkey"]
    assert hotkey_calls == [
        ("ctrl", "c"),
        ("ctrl", "c"),
        ("command", "c"),
    ]


def test_pyautogui_missing_or_headless_returns_clear_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delitem(sys.modules, "pyautogui", raising=False)
    real_import = builtins.__import__

    def fake_import(name, *args, **kwargs):
        if name == "pyautogui":
            raise KeyError("DISPLAY")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", fake_import)
    adapter = LinuxOSAdapter()
    res = adapter.mouse_click(10, 10)
    assert res.ok is False
    assert "display" in res.message.lower()


def test_windows_adapter_all_methods_and_self_protection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake_pg = _install_fake_pyautogui(monkeypatch)
    fg_state = {"value": "notepad|Sem título"}

    def handler(args, kwargs):
        cmd_str = " ".join(args)
        if "GetForegroundWindow" in cmd_str:
            return SimpleNamespace(returncode=0, stdout=fg_state["value"], stderr="")
        if "MainWindowHandle" in cmd_str:
            return SimpleNamespace(returncode=0, stdout="notepad|Notas\nchrome|Browser\n", stderr="")
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    recorded = _mock_subprocess_run(monkeypatch, handler)
    win = WindowsOSAdapter()

    assert win.open_app("notepad.exe").ok is True
    assert win.open_app("shell:AppsFolder\\WhatsApp!App").ok is True
    assert win.open_app("").ok is False

    # Protected close_app
    blocked = win.close_app("WindowsTerminal.exe")
    assert blocked.ok is False
    assert blocked.data and blocked.data.get("protected") is True

    assert win.close_app("notepad").ok is True
    assert ["taskkill", "/IM", "notepad.exe", "/F"] in [r[0] for r in recorded]

    wins = win.list_windows()
    assert wins.ok is True
    assert len(wins.data["windows"]) == 2

    assert win.open_folder("C:\\Users\\Demo\\Documents").ok is True
    assert win.get_system_info().ok is True

    # window_action allowed when foreground is notepad
    for act in ("minimize", "maximize", "restore", "switch", "desktop", "new_tab", "close_tab", "close_window"):
        assert win.window_action(act).ok is True
    assert win.window_action("invalid_act").ok is False

    # window_action blocked when foreground is protected
    fg_state["value"] = "WindowsTerminal|PowerShell"
    assert win.window_action("close_window").ok is False
    assert win.window_action("close_tab").ok is False
    assert fake_pg.FAILSAFE is True


def test_macos_adapter_all_methods_and_self_protection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake_pg = _install_fake_pyautogui(monkeypatch)
    fg_state = {"value": "Safari|Apple"}

    def handler(args, kwargs):
        cmd_str = " ".join(args)
        if "frontmost is true" in cmd_str and "pName" in cmd_str:
            return SimpleNamespace(returncode=0, stdout=fg_state["value"], stderr="")
        if "background only is false" in cmd_str:
            return SimpleNamespace(returncode=0, stdout="Finder, Safari, Notes", stderr="")
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    recorded = _mock_subprocess_run(monkeypatch, handler)
    mac = MacOSAdapter()

    assert mac.open_app("Safari").ok is True
    assert ["open", "-a", "Safari"] in [r[0] for r in recorded]

    assert mac.close_app("iTerm2").ok is False
    assert mac.close_app("Safari").ok is True

    wins = mac.list_windows()
    assert wins.ok is True
    assert [w["process"] for w in wins.data["windows"]] == ["Finder", "Safari", "Notes"]

    assert mac.open_folder("/Users/demo/Documents").ok is True
    assert mac.get_system_info().ok is True

    for act in ("minimize", "maximize", "restore", "switch", "desktop", "new_tab", "close_tab", "close_window"):
        assert mac.window_action(act).ok is True

    # Verify new_tab / close_tab sent command+t / command+w on macOS
    hotkeys = [c[1] for c in fake_pg.calls if c[0] == "hotkey"]
    assert ("command", "t") in hotkeys
    assert ("command", "w") in hotkeys

    # Auto-protection on close_window / close_tab
    fg_state["value"] = "Terminal|zsh"
    assert mac.window_action("close_window").ok is False
    assert mac.window_action("close_tab").ok is False


def test_linux_adapter_all_methods_and_missing_tool_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake_pg = _install_fake_pyautogui(monkeypatch)
    fg_state = {"value": "Mozilla Firefox"}
    missing_tools: set[str] = set()

    def handler(args, kwargs):
        if args[0] in missing_tools:
            raise FileNotFoundError(args[0])
        if args[:2] == ["xdotool", "getactivewindow"] and "getwindowname" in args:
            return SimpleNamespace(returncode=0, stdout=fg_state["value"], stderr="")
        if args == ["wmctrl", "-l"]:
            return SimpleNamespace(
                returncode=0,
                stdout="0x01  0 host Mozilla Firefox\n0x02  0 host Terminal\n",
                stderr="",
            )
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    _mock_subprocess_run(monkeypatch, handler)
    lin = LinuxOSAdapter()

    assert lin.open_app("firefox").ok is True
    assert lin.close_app("python3").ok is False
    assert lin.close_app("firefox").ok is True

    wins = lin.list_windows()
    assert wins.ok is True
    assert len(wins.data["windows"]) == 2

    assert lin.open_folder("/home/user/Documents").ok is True
    assert lin.get_system_info().ok is True

    for act in ("minimize", "maximize", "restore", "switch", "desktop", "new_tab", "close_tab", "close_window"):
        assert lin.window_action(act).ok is True

    hotkeys = [c[1] for c in fake_pg.calls if c[0] == "hotkey"]
    assert ("ctrl", "t") in hotkeys
    assert ("ctrl", "w") in hotkeys

    # Auto-protection when foreground window is Terminal / Ônix
    fg_state["value"] = "Ônix - Assistente"
    assert lin.window_action("close_window").ok is False
    assert lin.window_action("close_tab").ok is False

    # Friendly error when wmctrl / xdg-open are missing
    missing_tools.update({"wmctrl", "xdg-open"})
    res_list = lin.list_windows()
    assert res_list.ok is False
    assert "wmctrl" in res_list.message.lower()

    res_folder = lin.open_folder("/home/user")
    assert res_folder.ok is False
    assert "xdg-open" in res_folder.message.lower()
