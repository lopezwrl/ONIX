"""Tests for Phase 3 (Python side): quiet hours guard, disabled idle check-in default, and needs_info state."""

from __future__ import annotations

import sys
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from python.audio.voice_pipeline import VoicePipeline
from python.ui.states import OrbState


def _make_pipeline(proactivity_cfg: dict[str, object] | None = None) -> tuple[VoicePipeline, list[OrbState], list[str]]:
    states: list[OrbState] = []
    spoken: list[str] = []
    pipeline = VoicePipeline(
        config={
            "stt": {"stay_attentive_after_wake": True},
            "voiceprint": {"enforce_verification": False},
            "proactivity": proactivity_cfg or {},
            "integrations": {"gemini_live": {"enabled": False}},
        },
        mic_monitor=None,
        vosk_engine=SimpleNamespace(is_ready=True, reset_wake=lambda: None),  # type: ignore[arg-type]
        speaker_verifier=SimpleNamespace(
            is_enrolled=False,
            verify=lambda _a: SimpleNamespace(verified=True, score=1.0, enrolled=False, reason="ok"),
        ),  # type: ignore[arg-type]
        tts=SimpleNamespace(
            is_ready=True,
            speak=lambda txt, on_level=None: (spoken.append(txt), True)[1],
            stop=lambda: None,
        ),  # type: ignore[arg-type]
        brain_client=SimpleNamespace(is_connected=True, request=lambda _p, timeout=5.0: {"status": "ok"}),  # type: ignore[arg-type]
        vault=SimpleNamespace(verify_pin=lambda _p: False),  # type: ignore[arg-type]
        on_state=states.append,
        on_speaking_level=lambda _l: None,
        on_emergency_pause=lambda: None,
        request_pin=lambda _s, _c: (False, "", ""),
    )
    return pipeline, states, spoken


def test_voice_pipeline_quiet_hours_and_idle_checkin_default() -> None:
    pipeline, _, _ = _make_pipeline(
        {
            "enabled": True,
            "idle_checkin_enabled": False,
            "quiet_hours_start": "22:00",
            "quiet_hours_end": "07:30",
        }
    )
    assert pipeline.idle_checkin_sec == 0.0
    assert pipeline._is_in_quiet_hours(datetime(2026, 12, 28, 22, 15)) is True
    assert pipeline._is_in_quiet_hours(datetime(2026, 12, 29, 6, 30)) is True
    assert pipeline._is_in_quiet_hours(datetime(2026, 12, 29, 8, 0)) is False


def test_voice_pipeline_needs_info_keeps_listening() -> None:
    pipeline, states, spoken = _make_pipeline({"enabled": True})
    pipeline._process_brain_response(
        {
            "status": "needs_info",
            "intent": "timer",
            "reply": "Para quanto tempo você quer marcar o timer?",
        }
    )
    assert any("Para quanto tempo" in s for s in spoken)
    assert states[-1] == OrbState.LISTENING
    assert pipeline._continuous_mode.is_set() is True
