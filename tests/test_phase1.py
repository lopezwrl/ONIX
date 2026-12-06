"""Phase 1 unit tests: config, RMS calculation, orb states, hotkey parser, and widget."""

from __future__ import annotations

import os
import sys
from pathlib import Path

import numpy as np
import pytest

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from PyQt6.QtWidgets import QApplication

from python.audio.mic_monitor import compute_normalized_rms
from python.config import load_config
from python.ui.hotkey import parse_hotkey
from python.ui.orb_window import FloatingOrbWindow, compute_orb_render_params
from python.ui.states import STATE_VISUALS, OrbState


@pytest.fixture(scope="module")
def qapp() -> QApplication:
    os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
    app = QApplication.instance()
    if app is None:
        app = QApplication([])
    return app


def test_config_loads_defaults() -> None:
    cfg = load_config()
    assert cfg["ui"]["max_fps"] <= 30
    assert cfg["bridge"]["host"] == "127.0.0.1"
    assert cfg["privacy"]["record_raw_audio"] is False


def test_compute_normalized_rms_silence_and_loud() -> None:
    silence = np.zeros(512, dtype=np.float32)
    assert compute_normalized_rms(silence, noise_floor=0.005, gain=8.0) == 0.0

    loud = np.full(512, 0.5, dtype=np.float32)
    assert compute_normalized_rms(loud, noise_floor=0.005, gain=8.0) == 1.0

    mid = np.full(512, 0.055, dtype=np.float32)
    val = compute_normalized_rms(mid, noise_floor=0.005, gain=8.0)
    assert 0.35 < val < 0.45


def test_all_orb_states_have_visuals_and_render_params() -> None:
    for state in OrbState:
        assert state in STATE_VISUALS
        scale, glow, mix = compute_orb_render_params(state, phase=1.0, rms_level=0.5)
        assert 0.5 <= scale <= 1.2
        assert 0.1 <= glow <= 1.0
        assert 0.0 <= mix <= 1.0


def test_parse_hotkey() -> None:
    parsed = parse_hotkey("Ctrl+Alt+Shift+K")
    assert parsed is not None
    mods, vk = parsed
    assert vk == ord("K")
    assert mods != 0
    assert parse_hotkey("InvalidMod+K") is None


def test_floating_orb_window_states_and_pause(qapp: QApplication) -> None:
    del qapp
    cfg = load_config()
    orb = FloatingOrbWindow(config=cfg, mic_monitor=None)
    try:
        assert orb.state == OrbState.SLEEPING
        assert orb.max_fps <= 30

        orb.set_state(OrbState.LISTENING)
        assert orb.state == OrbState.LISTENING

        orb.toggle_pause()
        assert orb.state == OrbState.OFFLINE
        orb.toggle_pause()
        assert orb.state == OrbState.SLEEPING
    finally:
        orb.cleanup()
        orb.close()
