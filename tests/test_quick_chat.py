"""Tests for minimalist draggable QuickChatDrawer, Orb click toggle, and VoicePipeline flow."""

from __future__ import annotations

import os
import threading
import time
from types import SimpleNamespace

import numpy as np
import pytest
from PyQt6.QtCore import QEvent, QPoint, QPointF, QRect, Qt
from PyQt6.QtGui import QKeyEvent, QMouseEvent
from PyQt6.QtWidgets import QApplication

from python.audio.voice_pipeline import VoicePipeline
from python.config import load_config
from python.ui.orb_window import FloatingOrbWindow
from python.ui.quick_chat import BAR_COMPACT_HEIGHT, BAR_WIDTH, QuickChatDrawer
from python.ui.states import OrbState


@pytest.fixture(scope="module")
def qapp() -> QApplication:
    os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
    app = QApplication.instance()
    if app is None:
        app = QApplication([])
    return app


def test_minimal_command_bar_open_drag_confirm_and_close(qapp: QApplication) -> None:
    drawer = QuickChatDrawer(assistant_name="Ônix", owner_name="Loreny")
    submitted: list[tuple[str, bool]] = []
    drawer.message_submitted.connect(lambda txt, spk: submitted.append((txt, spk)))

    try:
        assert drawer.is_open is False
        assert drawer.speak_replies is True
        assert drawer.width() == BAR_WIDTH
        assert drawer.height() == BAR_COMPACT_HEIGHT

        drawer.animate_open(QRect(900, 620, 106, 106))
        qapp.processEvents()
        assert drawer.is_open is True
        assert drawer.isVisible() is True

        # Typing and pressing Return always submits speak_reply=True and clears input (no chat bubble feed)
        drawer._input.setText("me explica o que é geometria")
        drawer._on_send_clicked()
        assert submitted[-1] == ("me explica o que é geometria", True)
        assert drawer._input.text() == ""

        # Normal assistant replies do not display text popups or confirmation bar (Onyx speaks instead)
        drawer.append_message("assistant", "Geometria é o estudo das formas e espaços.")
        assert drawer._confirm_bar.isHidden() is True

        # Assistant confirmation question reveals compact Yes/No bar
        drawer.append_message("assistant", "Posso limpar os temporários? Diga sim ou não.")
        assert drawer._confirm_bar.isHidden() is False
        drawer._submit_confirm("sim")
        assert submitted[-1] == ("sim", True)
        assert drawer._confirm_bar.isHidden() is True

        # Dragging freely moves bar to another corner and persists across reposition_near & reopen
        press = QMouseEvent(
            QEvent.Type.MouseButtonPress,
            QPointF(10, 10),
            QPointF(drawer.pos().x() + 10, drawer.pos().y() + 10),
            Qt.MouseButton.LeftButton,
            Qt.MouseButton.LeftButton,
            Qt.KeyboardModifier.NoModifier,
        )
        move = QMouseEvent(
            QEvent.Type.MouseMove,
            QPointF(10, 10),
            QPointF(40, 40),
            Qt.MouseButton.LeftButton,
            Qt.MouseButton.LeftButton,
            Qt.KeyboardModifier.NoModifier,
        )
        release = QMouseEvent(
            QEvent.Type.MouseButtonRelease,
            QPointF(10, 10),
            QPointF(40, 40),
            Qt.MouseButton.LeftButton,
            Qt.MouseButton.LeftButton,
            Qt.KeyboardModifier.NoModifier,
        )
        drawer.mousePressEvent(press)
        drawer.mouseMoveEvent(move)
        drawer.mouseReleaseEvent(release)
        assert drawer._custom_pos is not None
        saved_custom = QPoint(drawer._custom_pos)

        # Moving orb does not yank user-positioned bar away
        drawer.reposition_near(QRect(950, 500, 106, 106))
        assert drawer.pos() == saved_custom

        # Reopening honors dragged position; reset_position docks back near orb
        esc = QKeyEvent(QKeyEvent.Type.KeyPress, Qt.Key.Key_Escape, Qt.KeyboardModifier.NoModifier)
        drawer.keyPressEvent(esc)
        assert drawer.is_open is False
        drawer.animate_open(QRect(900, 620, 106, 106))
        qapp.processEvents()
        assert drawer.compute_anchor_pos(QRect(900, 620, 106, 106)) == drawer._clamp_to_screen(saved_custom)

        drawer.reset_position(QRect(900, 620, 106, 106))
        assert drawer._custom_pos is None

        # Silent chat mode: toggles speak_replies=False, expands upward (never clips below screen), SVG-only buttons
        for btn in (drawer._send_btn, drawer._chat_toggle_btn, drawer._mute_btn, drawer._close_btn):
            assert btn.text() == ""
            assert not btn.icon().isNull()

        bottom_before = drawer.pos().y() + drawer.height()
        drawer.set_speak_replies(False)
        assert drawer.speak_replies is False
        assert drawer.chat_expanded is True
        bounds = drawer._current_screen_bounds()
        assert drawer.pos().y() + drawer.height() <= bounds.bottom()
        assert drawer.pos().y() <= bottom_before - drawer.height() + 20
        drawer._input.setText("o que você sabe sobre mim?")
        drawer._on_send_clicked()
        assert submitted[-1] == ("o que você sabe sobre mim?", False)
        drawer.append_message("assistant", "Você prefere café sem açúcar.")
        plain = drawer._chat_view.toPlainText()
        assert "o que você sabe sobre mim?" in plain
        assert "Você prefere café sem açúcar." in plain
    finally:
        drawer.close()


def test_floating_orb_toggles_quick_chat_and_syncs_state(qapp: QApplication) -> None:
    cfg = load_config()
    orb = FloatingOrbWindow(config=cfg, mic_monitor=None)
    try:
        assert orb.quick_chat.is_open is False
        orb.toggle_quick_chat()
        qapp.processEvents()
        assert orb.quick_chat.is_open is True
        assert orb.quick_chat._badge_timer.isActive() is True

        orb.set_state(OrbState.THINKING)
        assert orb.quick_chat._orb_state == OrbState.THINKING

        orb.toggle_quick_chat()
        assert orb.quick_chat.is_open is False
        assert orb.quick_chat._badge_timer.isActive() is False
    finally:
        orb.cleanup()
        orb.close()


def test_voice_pipeline_submit_text_command_and_continuous_wake_capture() -> None:
    spoken: list[str] = []
    chat_log: list[tuple[str, str]] = []
    done_confirm = threading.Event()

    class FakeTTS:
        is_ready = True

        def speak(self, text: str, on_level=None) -> bool:
            del on_level
            spoken.append(text)
            return True

        def stop(self) -> None:
            pass

    class FakeBrain:
        is_connected = True

        def request(self, payload: dict[str, object], timeout: float = 5.0) -> dict[str, object]:
            del timeout
            if payload.get("type") == "command" and payload.get("text") == "limpar computador":
                return {"status": "needs_confirmation", "requestId": "req-1", "reply": "Confirma limpar?"}
            if payload.get("type") == "confirm":
                done_confirm.set()
                return {
                    "status": "ok",
                    "reply": "Limpeza feita!" if payload.get("confirmed") else "Cancelado.",
                }
            return {"status": "ok", "reply": f"Recebi: {payload.get('text')}"}

    class DummyVosk:
        is_ready = True

        def start_command_capture(self) -> None:
            pass

        def process_command_chunk(self, _c):
            return None

        def get_command_partial(self) -> str:
            return ""

        def finish_command_capture(self):
            return SimpleNamespace(text="", confidence=0.0)

        def reset_wake(self) -> None:
            pass

    pipeline = VoicePipeline(
        config={
            "stt": {"silence_end_sec": 0.4, "tts_mute_cooldown_sec": 0.0, "use_silero_vad": False},
            "voiceprint": {"enforce_verification": False},
            "integrations": {"gemini_live": {"enabled": False}},
        },
        mic_monitor=None,
        vosk_engine=DummyVosk(),  # type: ignore[arg-type]
        speaker_verifier=SimpleNamespace(is_enrolled=False, verify=lambda _a: SimpleNamespace(enrolled=False, verified=True, score=1.0, reason="disabled")),  # type: ignore[arg-type]
        tts=FakeTTS(),  # type: ignore[arg-type]
        brain_client=FakeBrain(),  # type: ignore[arg-type]
        vault=SimpleNamespace(verify_pin=lambda _p: False),  # type: ignore[arg-type]
        on_state=lambda _s: None,
        on_speaking_level=lambda _l: None,
        on_emergency_pause=lambda: None,
        request_pin=lambda _s, _c: (False, "", ""),
        on_chat_message=lambda role, text: chat_log.append((role, text)),
    )

    # 1. Typed command speaks via TTS
    pipeline.submit_text_command("que horas são", speak_reply=True)
    deadline = time.monotonic() + 3.0
    while not spoken and time.monotonic() < deadline:
        time.sleep(0.02)
    assert spoken == ["Recebi: que horas são"]

    # 2. Typed confirmation resolves active needs_confirmation promptly
    pipeline.submit_text_command("limpar computador", speak_reply=False)
    deadline = time.monotonic() + 3.0
    while not pipeline._waiting_confirmation.is_set() and time.monotonic() < deadline:
        time.sleep(0.02)
    assert pipeline._waiting_confirmation.is_set() is True

    pipeline.submit_text_command("sim", speak_reply=True)
    assert done_confirm.wait(timeout=3.0) is True
    deadline = time.monotonic() + 3.0
    while "Limpeza feita!" not in spoken and time.monotonic() < deadline:
        time.sleep(0.02)
    assert "Limpeza feita!" in spoken

    # 3. Continuous speech right after wake word skips greeting playback so utterance isn't clipped
    spoken.clear()
    pipeline._mute_mic_until = 0.0
    loud = np.full(512, 0.25, dtype=np.float32)
    for _ in range(4):
        pipeline._enqueue_chunk(loud)

    captured_preroll: list[int] = []

    def fake_listen(timeout_sec: float, preroll_chunks=None, max_utterance_sec=None):
        del timeout_sec, max_utterance_sec
        captured_preroll.append(len(preroll_chunks or []))
        return "", 0.0, np.zeros(0, dtype=np.float32)

    pipeline._listen_utterance = fake_listen  # type: ignore[method-assign]
    pipeline._activate_listening(include_preroll=False, from_wake_word=True)
    assert spoken == []
    assert captured_preroll and captured_preroll[0] >= 2
