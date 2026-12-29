"""Small PyQt6 dialog for high-risk PIN and optional anti-replay challenge."""

from __future__ import annotations

from PyQt6.QtCore import Qt
from PyQt6.QtWidgets import (
    QDialog,
    QDialogButtonBox,
    QLabel,
    QLineEdit,
    QVBoxLayout,
    QWidget,
)


class PinVerificationDialog(QDialog):
    """Modal prompt asking for PIN (and optional challenge phrase) on high-risk actions."""

    def __init__(
        self,
        action_summary: str,
        challenge_phrase: str | None = None,
        parent: QWidget | None = None,
    ) -> None:
        super().__init__(parent)
        self.setWindowTitle("Confirmação de Segurança")
        self.setWindowFlags(self.windowFlags() | Qt.WindowType.WindowStaysOnTopHint)
        self.setMinimumWidth(340)

        layout = QVBoxLayout(self)

        title = QLabel(f"Ação de risco alto:\n{action_summary}")
        title.setWordWrap(True)
        layout.addWidget(title)

        hint = QLabel("Digite seu PIN abaixo ou aprove pelo celular no Ônix Mobile.")
        hint.setWordWrap(True)
        layout.addWidget(hint)

        pin_label = QLabel("Digite seu PIN:")
        layout.addWidget(pin_label)
        self.pin_input = QLineEdit()
        self.pin_input.setEchoMode(QLineEdit.EchoMode.Password)
        self.pin_input.setPlaceholderText("PIN numérico")
        layout.addWidget(self.pin_input)

        self.challenge_input: QLineEdit | None = None
        if challenge_phrase:
            ch_label = QLabel(f'Repita a frase-desafio: "{challenge_phrase}"')
            ch_label.setWordWrap(True)
            layout.addWidget(ch_label)
            self.challenge_input = QLineEdit()
            self.challenge_input.setPlaceholderText("Digite ou dite exatamente")
            layout.addWidget(self.challenge_input)

        buttons = QDialogButtonBox(
            QDialogButtonBox.StandardButton.Ok | QDialogButtonBox.StandardButton.Cancel
        )
        buttons.accepted.connect(self.accept)
        buttons.rejected.connect(self.reject)
        layout.addWidget(buttons)

    def get_values(self) -> tuple[str, str]:
        pin = self.pin_input.text().strip()
        challenge = self.challenge_input.text().strip() if self.challenge_input else ""
        return pin, challenge
