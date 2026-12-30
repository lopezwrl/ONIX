"""Enhanced dialog displaying recent encrypted history and action journal from the Node brain."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from PyQt6.QtWidgets import (
    QDialog,
    QHBoxLayout,
    QLabel,
    QLineEdit,
    QPushButton,
    QTabWidget,
    QTextEdit,
    QVBoxLayout,
    QWidget,
)


def _format_command_lines(entries: list[dict[str, Any]], query: str = "") -> str:
    q = query.strip().lower()
    lines: list[str] = []
    for item in entries:
        ts = str(item.get("created_at", ""))
        heard = str(item.get("transcript", ""))
        verified = "voz OK" if item.get("speaker_verified") else "voz não verificada"
        action = str(item.get("action_name") or "-")
        status = str(item.get("status") or "-")
        line = f"[{ts}] ({verified}) \"{heard}\" -> {action} [{status}]"
        if not q or q in line.lower():
            lines.append(line)
    return "\n".join(lines) if lines else "Nenhum registro encontrado."


def _format_action_lines(actions: list[dict[str, Any]], query: str = "") -> str:
    q = query.strip().lower()
    lines: list[str] = []
    for item in actions:
        aid = item.get("id", "-")
        ts = str(item.get("created_at", ""))
        action = str(item.get("action_name") or "-")
        autonomy = str(item.get("autonomy_level") or "-")
        status = str(item.get("status") or "-")
        undone = " (desfeita)" if item.get("undone") else ""
        summary = str(item.get("summary") or item.get("result_text") or "").strip()
        line = f"#{aid} [{ts}] {action} ({autonomy}) [{status}]{undone}"
        if summary:
            line = f"{line} — {summary}"
        if not q or q in line.lower():
            lines.append(line)
    return "\n".join(lines) if lines else "Nenhuma ação registrada."


class HistoryDialog(QDialog):
    """Read-only viewer for recent commands, action journal, live filtering, and undo."""

    def __init__(
        self,
        entries: list[dict[str, Any]],
        parent: QWidget | None = None,
        *,
        actions: list[dict[str, Any]] | None = None,
        on_undo: Callable[[], dict[str, Any] | str] | None = None,
    ) -> None:
        super().__init__(parent)
        self.setWindowTitle("Histórico e Registro de Ações — Ônix")
        self.resize(620, 440)

        self._entries = list(entries or [])
        self._actions = list(actions or [])
        self._on_undo = on_undo

        layout = QVBoxLayout(self)

        self.filter_input = QLineEdit()
        self.filter_input.setPlaceholderText("Filtrar por comando, ação ou status...")
        self.filter_input.textChanged.connect(self._apply_filter)
        layout.addWidget(self.filter_input)

        self.tabs = QTabWidget()
        self.commands_view = QTextEdit()
        self.commands_view.setReadOnly(True)
        self.actions_view = QTextEdit()
        self.actions_view.setReadOnly(True)

        self.tabs.addTab(self.commands_view, f"Comandos ({len(self._entries)})")
        self.tabs.addTab(self.actions_view, f"Registro de Ações ({len(self._actions)})")
        layout.addWidget(self.tabs)

        self.status_label = QLabel("")
        layout.addWidget(self.status_label)

        btn_row = QHBoxLayout()
        self.undo_btn = QPushButton("Desfazer última ação")
        self.undo_btn.setEnabled(self._on_undo is not None)
        self.undo_btn.clicked.connect(self._handle_undo)
        btn_row.addWidget(self.undo_btn)

        close_btn = QPushButton("Fechar")
        close_btn.clicked.connect(self.accept)
        btn_row.addWidget(close_btn)
        layout.addLayout(btn_row)

        self._apply_filter("")

    def _apply_filter(self, query: str) -> None:
        self.commands_view.setPlainText(_format_command_lines(self._entries, query))
        self.actions_view.setPlainText(_format_action_lines(self._actions, query))

    def _handle_undo(self) -> None:
        if self._on_undo is None:
            return
        resp = self._on_undo()
        if isinstance(resp, dict):
            msg = str(resp.get("reply") or resp.get("message") or "Ação processada.")
        else:
            msg = str(resp or "Ação processada.")
        self.status_label.setText(msg)
