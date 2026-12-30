"""Tests for Phase 6 extras in Python UI: enhanced HistoryDialog (tabs, live filter, undo)."""

from __future__ import annotations

import os

import pytest
from PyQt6.QtWidgets import QApplication

from python.ui.history_dialog import HistoryDialog


@pytest.fixture(scope="module")
def qt_app():
    os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
    app = QApplication.instance()
    if app is None:
        app = QApplication([])
    return app


def test_history_dialog_tabs_filter_and_undo_button(qt_app) -> None:
    entries = [
        {
            "created_at": "2026-12-30 15:00",
            "transcript": "que horas são",
            "speaker_verified": 1,
            "action_name": "clock",
            "status": "ok",
        },
        {
            "created_at": "2026-12-30 15:01",
            "transcript": "lembra disso: café sem açúcar",
            "speaker_verified": 1,
            "action_name": "personal_memory",
            "status": "ok",
        },
    ]
    actions = [
        {
            "id": 7,
            "created_at": "2026-12-30 15:01",
            "action_name": "personal_memory",
            "autonomy_level": "livre",
            "status": "ok",
            "undone": 0,
            "summary": "Memória salva",
        }
    ]
    undo_calls = {"n": 0}

    def _undo():
        undo_calls["n"] += 1
        return {"status": "ok", "reply": "Ação #7 desfeita com sucesso."}

    dlg = HistoryDialog(entries, actions=actions, on_undo=_undo)
    assert dlg.tabs.count() == 2
    assert "que horas são" in dlg.commands_view.toPlainText()
    assert "personal_memory" in dlg.actions_view.toPlainText()

    # Live filter narrows results
    dlg.filter_input.setText("café")
    assert "café sem açúcar" in dlg.commands_view.toPlainText()
    assert "que horas são" not in dlg.commands_view.toPlainText()

    # Undo button invokes callback and displays feedback
    assert dlg.undo_btn.isEnabled() is True
    dlg.undo_btn.click()
    assert undo_calls["n"] == 1
    assert "desfeita" in dlg.status_label.text().lower()
    dlg.close()


def test_profile_owner_auto_detects_local_os_user_and_keeps_developer() -> None:
    from python.config import detect_local_user_name, resolve_profile_identity

    local_user = detect_local_user_name()
    assert len(local_user) > 0

    cfg_auto = resolve_profile_identity({"profile": {"owner_name": "auto"}})
    assert cfg_auto["profile"]["owner_name"] == local_user
    assert cfg_auto["profile"]["developer_name"] == "Loreny"

    cfg_custom = resolve_profile_identity({"profile": {"owner_name": "Maria"}})
    assert cfg_custom["profile"]["owner_name"] == "Maria"
    assert cfg_custom["profile"]["developer_name"] == "Loreny"
