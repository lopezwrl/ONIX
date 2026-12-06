"""Entrypoint for the voice assistant floating orb (Phase 1)."""

from __future__ import annotations

import argparse
import ctypes
from ctypes import wintypes
import os
import signal
import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from PyQt6.QtCore import QTimer
from PyQt6.QtWidgets import QApplication

from python.audio.mic_monitor import MicMonitor
from python.config import load_config
from python.ui.hotkey import GlobalHotkeyFilter
from python.ui.orb_window import FloatingOrbWindow
from python.ui.states import OrbState


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Assistente de Voz - Bolinha")
    parser.add_argument("--no-mic", action="store_true", help="Desativa captura do microfone")
    parser.add_argument(
        "--state",
        choices=[s.value for s in OrbState],
        default=OrbState.SLEEPING.value,
        help="Estado inicial da bolinha",
    )
    parser.add_argument(
        "--auto-exit",
        type=float,
        default=0.0,
        help="Encerra automaticamente após N segundos (para testes)",
    )
    parser.add_argument(
        "--print-ram",
        action="store_true",
        help="Imprime consumo de RAM (WorkingSet/Private) antes de encerrar",
    )
    return parser.parse_args(argv)


def get_process_ram_mb() -> tuple[float, float]:
    """Return (working_set_mb, private_mb) for the current process on Windows."""
    if sys.platform != "win32":
        return 0.0, 0.0

    class _PMCEx(ctypes.Structure):
        _fields_ = [
            ("cb", wintypes.DWORD),
            ("PageFaultCount", wintypes.DWORD),
            ("PeakWorkingSetSize", ctypes.c_size_t),
            ("WorkingSetSize", ctypes.c_size_t),
            ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
            ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
            ("PagefileUsage", ctypes.c_size_t),
            ("PeakPagefileUsage", ctypes.c_size_t),
            ("PrivateUsage", ctypes.c_size_t),
        ]

    k32 = ctypes.windll.kernel32
    k32.GetCurrentProcess.restype = wintypes.HANDLE
    psapi = ctypes.windll.psapi
    psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PMCEx), wintypes.DWORD]
    psapi.GetProcessMemoryInfo.restype = wintypes.BOOL

    pmc = _PMCEx()
    pmc.cb = ctypes.sizeof(_PMCEx)
    if not psapi.GetProcessMemoryInfo(k32.GetCurrentProcess(), ctypes.byref(pmc), pmc.cb):
        return 0.0, 0.0
    return pmc.WorkingSetSize / 1048576.0, pmc.PrivateUsage / 1048576.0


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    config = load_config()

    app = QApplication(sys.argv)
    app.setQuitOnLastWindowClosed(False)

    mic_monitor: MicMonitor | None = None
    mic_ok = True
    if not args.no_mic:
        audio_cfg = config.get("audio", {})
        mic_monitor = MicMonitor(
            sample_rate=int(audio_cfg.get("sample_rate", 16000)),
            block_size=int(audio_cfg.get("block_size", 512)),
            smoothing=float(audio_cfg.get("rms_smoothing", 0.25)),
            gain=float(audio_cfg.get("rms_gain", 8.0)),
            noise_floor=float(audio_cfg.get("noise_floor", 0.005)),
            device=audio_cfg.get("device"),
        )
        mic_ok = mic_monitor.start()

    def quit_app() -> None:
        if args.print_ram:
            ws_mb, priv_mb = get_process_ram_mb()
            print(f"RAM_REPORT WorkingSet={ws_mb:.2f} MB | Private={priv_mb:.2f} MB", flush=True)
        hotkey_filter.unregister()
        orb.cleanup()
        app.quit()

    orb = FloatingOrbWindow(config=config, mic_monitor=mic_monitor, on_quit=quit_app)
    initial_state = OrbState(args.state)
    if not mic_ok and initial_state == OrbState.SLEEPING:
        initial_state = OrbState.ERROR
    orb.set_state(initial_state)

    hotkey_combo = str(config.get("ui", {}).get("emergency_hotkey", "Ctrl+Alt+Shift+K"))
    hotkey_filter = GlobalHotkeyFilter(hotkey_id=1, on_trigger=lambda: os._exit(0))
    if hotkey_filter.register(hotkey_combo):
        app.installNativeEventFilter(hotkey_filter)

    signal.signal(signal.SIGINT, lambda *_: quit_app())

    if args.auto_exit > 0:
        QTimer.singleShot(int(args.auto_exit * 1000), quit_app)

    orb.show()
    exit_code = app.exec()
    hotkey_filter.unregister()
    orb.cleanup()
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
