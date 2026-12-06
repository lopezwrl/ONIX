"""Compact dialog displaying recent encrypted history fetched from the Node brain."""

from __future__ import annotations

from typing import Any

from PyQt6.QtWidgets import (
    QDialog,
    QPushButton,
    QTextEdit,
    QVBoxLayout,
    QWidget,
)


class HistoryDialog(QDialog):
    """Lightweight read-only viewer for recent commands and executed actions."""

    def __init__(self, entries: list[dict[str, Any]], parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self.setWindowTitle("Histórico do Assistente")
        self.resize(520, 360)

        layout = QVBoxLayout(self)
        text = QTextEdit()
        text.setReadOnly(True)

        if not entries:
            text.setPlainText("Nenhum registro encontrado.")
        else:
            lines: list[str] = []
            for item in entries:
                ts = item.get("created_at", "")
                heard = item.get("transcript", "")
                verified = "voz OK" if item.get("speaker_verified") else "voz não verificada"
                action = item.get("action_name") or "-"
                status = item.get("status") or "-"
                lines.append(f"[{ts}] ({verified}) \"{heard}\" -> {action} [{status}]")
            text.setPlainText("\n".join(lines))

        layout.addWidget(text)
        close_btn = QPushButton("Fechar")
        close_btn.clicked.connect(self.accept)
        layout.addWidget(close_btn)
