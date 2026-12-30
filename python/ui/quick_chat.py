"""Balãozinho de comando flutuante minimalista, animado e arrastável para o Ônix."""

from __future__ import annotations

import html
import math
from typing import Any

from PyQt6.QtCore import (
    QByteArray,
    QEasingCurve,
    QParallelAnimationGroup,
    QPoint,
    QPointF,
    QPropertyAnimation,
    QRect,
    QRectF,
    QSize,
    Qt,
    QTimer,
    pyqtSignal,
)
from PyQt6.QtGui import QColor, QGuiApplication, QIcon, QKeyEvent, QMouseEvent, QPainter, QPaintEvent, QPen, QPixmap
from PyQt6.QtSvg import QSvgRenderer
from PyQt6.QtWidgets import (
    QFrame,
    QGraphicsOpacityEffect,
    QHBoxLayout,
    QLabel,
    QLineEdit,
    QPushButton,
    QTextEdit,
    QVBoxLayout,
    QWidget,
)

from python.ui.states import OrbState, STATE_VISUALS

BAR_WIDTH = 368
BAR_COMPACT_HEIGHT = 56
BAR_EXPANDED_HEIGHT = 96
BAR_CHAT_HEIGHT = 310
BAR_CHAT_CONFIRM_HEIGHT = 352
SCREEN_MARGIN_PX = 12
ANIM_OPEN_MS = 230
ANIM_CLOSE_MS = 150
BADGE_ANIM_INTERVAL_MS = 45  # ~22 fps only while open (low CPU)

_SVG_ICONS: dict[str, str] = {
    "chat": (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" '
        'stroke="{color}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">'
        '<path d="M21 12a8 8 0 0 1-8 8H7l-4 3 1.2-4.2A8 8 0 1 1 21 12z"/></svg>'
    ),
    "volume_on": (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" '
        'stroke="{color}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">'
        '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>'
        '<path d="M15.5 8.5a5 5 0 0 1 0 7"/>'
        '<path d="M18.8 5.8a9 9 0 0 1 0 12.4"/></svg>'
    ),
    "volume_off": (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" '
        'stroke="{color}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">'
        '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>'
        '<line x1="22" y1="9" x2="16" y2="15"/>'
        '<line x1="16" y1="9" x2="22" y2="15"/></svg>'
    ),
    "send": (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" '
        'stroke="{color}" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">'
        '<line x1="12" y1="19" x2="12" y2="5"/>'
        '<polyline points="6 11 12 5 18 11"/></svg>'
    ),
    "close": (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" '
        'stroke="{color}" stroke-width="2.0" stroke-linecap="round" stroke-linejoin="round">'
        '<line x1="18" y1="6" x2="6" y2="18"/>'
        '<line x1="6" y1="6" x2="18" y2="18"/></svg>'
    ),
}


def _make_svg_icon(name: str, color: str = "#CBD5E1", size: int = 16) -> QIcon:
    """Render an inline SVG icon at 2x DPR for crisp HiDPI display (zero emojis)."""
    svg_xml = _SVG_ICONS[name].format(color=color)
    renderer = QSvgRenderer(QByteArray(svg_xml.encode("utf-8")))
    dpr = 2.0
    px_size = int(size * dpr)
    pixmap = QPixmap(px_size, px_size)
    pixmap.fill(Qt.GlobalColor.transparent)
    painter = QPainter(pixmap)
    painter.setRenderHint(QPainter.RenderHint.Antialiasing, True)
    renderer.render(painter, QRectF(0, 0, px_size, px_size))
    painter.end()
    pixmap.setDevicePixelRatio(dpr)
    return QIcon(pixmap)

_CONFIRM_MARKERS = (
    "diga sim ou não",
    "confirma",
    "quer que eu",
    "posso enviar",
    "posso abrir",
)


class _AnimatedBubbleBadge(QWidget):
    """Mini balão de conversa animado com 3 pontos dinâmicos sincronizados ao estado do Ônix."""

    def __init__(self, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self.setFixedSize(30, 30)
        self._phase: float = 0.0
        self._state: OrbState = OrbState.SLEEPING
        self._thinking_override: bool = False
        self._accent = QColor(59, 130, 246)
        self._secondary = QColor(99, 102, 241)

    def set_visual_state(self, state: OrbState, thinking_override: bool = False) -> None:
        self._state = state
        self._thinking_override = thinking_override
        vis = STATE_VISUALS[OrbState.THINKING if thinking_override else state]
        r, g, b = vis.accent_rgb
        sr, sg, sb = vis.dot_rgb
        self._accent = QColor(r, g, b)
        self._secondary = QColor(sr, sg, sb)
        self.update()

    def advance_phase(self, step: float = 0.22) -> None:
        speed = 0.34 if (self._thinking_override or self._state in (OrbState.LISTENING, OrbState.SPEAKING)) else 0.14
        self._phase = (self._phase + step * (speed / 0.22)) % (2.0 * math.pi)
        self.update()

    def paintEvent(self, event: QPaintEvent) -> None:
        del event
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing, True)

        breath = 0.5 * (1.0 + math.sin(self._phase))
        cx, cy = self.width() / 2.0, self.height() / 2.0

        # Halo sutil pulsante ao redor do balão
        halo_alpha = int(34 + 34 * breath)
        halo_color = QColor(self._accent)
        halo_color.setAlpha(halo_alpha)
        painter.setPen(Qt.PenStyle.NoPen)
        painter.setBrush(halo_color)
        halo_r = 12.2 + 1.6 * breath
        painter.drawEllipse(QPointF(cx, cy), halo_r, halo_r)

        # Corpo do balãozinho de conversa (cápsula com pontinha sutil inferior esquerda)
        bubble_rect = QRectF(4.0, 4.5, 22.0, 19.0)
        fill = QColor(15, 23, 42, 235)
        border = QColor(self._accent)
        border.setAlpha(int(170 + 75 * breath))
        painter.setBrush(fill)
        painter.setPen(QPen(border, 1.4))
        painter.drawRoundedRect(bubble_rect, 9.0, 9.0)

        # Rabinho discreto do balão de conversa
        tail = [QPointF(8.0, 22.0), QPointF(6.0, 26.0), QPointF(12.0, 23.0)]
        painter.setPen(Qt.PenStyle.NoPen)
        painter.setBrush(border)
        painter.drawPolygon(*tail)

        # 3 pontinhos / barras animadas dentro do balão
        active = self._thinking_override or self._state in (OrbState.THINKING, OrbState.LISTENING, OrbState.SPEAKING)
        for idx, dx in enumerate((-4.8, 0.0, 4.8)):
            wave = math.sin(self._phase * (1.8 if active else 1.0) - idx * 0.85)
            dot_color = QColor(self._secondary if idx == 1 else self._accent)
            dot_color.setAlpha(int(165 + 90 * (0.5 * (wave + 1.0))))
            painter.setBrush(dot_color)
            if self._state == OrbState.SPEAKING and not self._thinking_override:
                bar_h = 3.2 + 4.4 * (0.5 * (wave + 1.0))
                painter.drawRoundedRect(QRectF(cx + dx - 1.1, cy - 1.0 - bar_h / 2.0, 2.2, bar_h), 1.1, 1.1)
            else:
                dy = (-2.1 * max(0.0, wave)) if active else (-0.6 * wave)
                dot_r = 1.65 + (0.35 * max(0.0, wave) if active else 0.0)
                painter.drawEllipse(QPointF(cx + dx, cy - 1.0 + dy), dot_r, dot_r)


class _CommandLineEdit(QLineEdit):
    """Input direto para enviar com Enter sem capturar atalhos do sistema."""

    enter_pressed = pyqtSignal()

    def keyPressEvent(self, event: QKeyEvent) -> None:
        if event.key() in (Qt.Key.Key_Return, Qt.Key.Key_Enter):
            self.enter_pressed.emit()
            event.accept()
            return
        super().keyPressEvent(event)


class QuickChatDrawer(QWidget):
    """Balãozinho flutuante minimalista, animado e arrastável para responder ao Ônix."""

    message_submitted = pyqtSignal(str, bool)
    speak_mode_changed = pyqtSignal(bool)
    closed = pyqtSignal()

    def __init__(
        self,
        assistant_name: str = "Ônix",
        owner_name: str = "Loreny",
        parent: QWidget | None = None,
    ) -> None:
        super().__init__(parent)
        self.assistant_name = assistant_name
        self.owner_name = owner_name
        self._is_open = False
        self._closing = False
        self._speak_replies = True
        self._chat_expanded = False
        self._chat_history: list[tuple[str, str]] = []
        self._orb_state = OrbState.SLEEPING
        self._thinking = False
        self._anim_group: QParallelAnimationGroup | None = None
        self._confirm_anim: QPropertyAnimation | None = None
        self._custom_pos: QPoint | None = None
        self._drag_offset: QPoint | None = None

        self.setWindowFlags(
            Qt.WindowType.FramelessWindowHint
            | Qt.WindowType.WindowStaysOnTopHint
            | Qt.WindowType.Tool
        )
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground, True)
        self.setWindowTitle(assistant_name)
        self.setFixedSize(BAR_WIDTH, BAR_COMPACT_HEIGHT)

        root = QVBoxLayout(self)
        root.setContentsMargins(0, 0, 0, 0)
        root.setSpacing(0)

        self._surface = QFrame(self)
        self._surface.setObjectName("QuickBarSurface")
        self._apply_surface_style(focused=False)
        root.addWidget(self._surface)

        self._opacity = QGraphicsOpacityEffect(self._surface)
        self._opacity.setOpacity(0.0)
        self._surface.setGraphicsEffect(self._opacity)

        surface_lay = QVBoxLayout(self._surface)
        surface_lay.setContentsMargins(10, 8, 8, 8)
        surface_lay.setSpacing(6)

        # Área de chat expansível minimalista (sem borda dupla, integrada à superfície)
        self._chat_view = QTextEdit()
        self._chat_view.setReadOnly(True)
        self._chat_view.setPlaceholderText(f"Converse por texto com o {assistant_name}...")
        self._chat_view.setFrameShape(QFrame.Shape.NoFrame)
        self._chat_view.setStyleSheet(
            """
            QTextEdit {
                background: transparent;
                border: none;
                color: #F1F5F9;
                font-family: "Segoe UI", "Inter", sans-serif;
                font-size: 12.5px;
                padding: 4px 6px 2px 6px;
                selection-background-color: #2563EB;
            }
            QScrollBar:vertical {
                background: transparent;
                width: 5px;
                margin: 2px 0;
            }
            QScrollBar::handle:vertical {
                background: rgba(148, 163, 184, 0.28);
                border-radius: 2px;
                min-height: 20px;
            }
            QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical {
                height: 0px;
            }
            """
        )
        self._chat_view.hide()
        surface_lay.addWidget(self._chat_view, 1)

        self._chat_divider = QFrame()
        self._chat_divider.setFixedHeight(1)
        self._chat_divider.setStyleSheet("background-color: rgba(148, 163, 184, 0.14); border: none;")
        self._chat_divider.hide()
        surface_lay.addWidget(self._chat_divider)

        # Linha principal: balão animado (arrastável) + ponto de estado + input + chat + mudo + enviar + fechar
        main_row = QHBoxLayout()
        main_row.setContentsMargins(0, 0, 0, 0)
        main_row.setSpacing(7)

        self._drag_grip = _AnimatedBubbleBadge()
        self._drag_grip.setToolTip("Arrastar para qualquer canto da tela (duplo clique reancora)")
        self._drag_grip.setCursor(Qt.CursorShape.OpenHandCursor)

        self._status_dot = QFrame()
        self._status_dot.setFixedSize(6, 6)
        self._status_dot.setStyleSheet("background-color: #3B82F6; border-radius: 3px;")
        self._status_dot.hide()

        self._input = _CommandLineEdit()
        self._input.setPlaceholderText(f"Converse com o {assistant_name}...")
        self._input.setClearButtonEnabled(False)
        self._input.setMinimumHeight(34)
        self._input.setStyleSheet(
            """
            QLineEdit {
                background: transparent;
                border: none;
                color: #F8FAFC;
                font-family: "Segoe UI", "Inter", sans-serif;
                font-size: 13px;
                padding: 2px 4px;
                selection-background-color: #2563EB;
            }
            """
        )
        self._input.enter_pressed.connect(self._on_send_clicked)
        self._input.textChanged.connect(self._sync_send_enabled)

        orig_focus_in = self._input.focusInEvent
        orig_focus_out = self._input.focusOutEvent

        def _on_focus_in(ev: Any) -> None:
            self._set_surface_focused(True)
            orig_focus_in(ev)

        def _on_focus_out(ev: Any) -> None:
            self._set_surface_focused(False)
            orig_focus_out(ev)

        self._input.focusInEvent = _on_focus_in  # type: ignore[method-assign]
        self._input.focusOutEvent = _on_focus_out  # type: ignore[method-assign]

        icon_btn_style = """
            QPushButton {
                background-color: transparent;
                border: none;
                border-radius: 15px;
                padding: 0px;
            }
            QPushButton:hover {
                background-color: rgba(148, 163, 184, 0.14);
            }
            QPushButton:focus {
                border: 1px solid rgba(56, 189, 248, 0.65);
            }
        """

        self._send_btn = QPushButton("")
        self._send_btn.setAccessibleName("Enviar mensagem")
        self._send_btn.setToolTip("Enviar (Enter)")
        self._send_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self._send_btn.setEnabled(False)
        self._send_btn.setFixedSize(32, 32)
        self._send_btn.setIcon(_make_svg_icon("send", "#FFFFFF", 15))
        self._send_btn.setIconSize(QSize(15, 15))
        self._send_btn.setStyleSheet(
            """
            QPushButton {
                background-color: qlineargradient(x1:0, y1:0, x2:1, y2:1, stop:0 #2563EB, stop:1 #0EA5E9);
                border: none;
                border-radius: 16px;
            }
            QPushButton:hover {
                background-color: qlineargradient(x1:0, y1:0, x2:1, y2:1, stop:0 #3B82F6, stop:1 #38BDF8);
            }
            QPushButton:pressed {
                background-color: #1D4ED8;
            }
            QPushButton:disabled {
                background-color: #1E293B;
            }
            """
        )
        self._send_btn.clicked.connect(self._on_send_clicked)

        self._chat_toggle_btn = QPushButton("")
        self._chat_toggle_btn.setAccessibleName("Alternar histórico do chat")
        self._chat_toggle_btn.setToolTip("Expandir ou recolher chat")
        self._chat_toggle_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self._chat_toggle_btn.setFixedSize(30, 30)
        self._chat_toggle_btn.setIcon(_make_svg_icon("chat", "#94A3B8", 15))
        self._chat_toggle_btn.setIconSize(QSize(15, 15))
        self._chat_toggle_btn.setStyleSheet(icon_btn_style)
        self._chat_toggle_btn.clicked.connect(lambda: self.set_chat_expanded(not self._chat_expanded))

        self._mute_btn = QPushButton("")
        self._mute_btn.setAccessibleName("Alternar voz ou modo silencioso")
        self._mute_btn.setToolTip("Responder falando (clique para modo silencioso)")
        self._mute_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self._mute_btn.setFixedSize(30, 30)
        self._mute_btn.setIcon(_make_svg_icon("volume_on", "#94A3B8", 15))
        self._mute_btn.setIconSize(QSize(15, 15))
        self._mute_btn.setStyleSheet(icon_btn_style)
        self._mute_btn.clicked.connect(lambda: self.set_speak_replies(not self._speak_replies))

        self._close_btn = QPushButton("")
        self._close_btn.setAccessibleName("Fechar barra de chat")
        self._close_btn.setToolTip("Fechar (Esc)")
        self._close_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self._close_btn.setFixedSize(30, 30)
        self._close_btn.setIcon(_make_svg_icon("close", "#94A3B8", 14))
        self._close_btn.setIconSize(QSize(14, 14))
        self._close_btn.setStyleSheet(icon_btn_style)
        self._close_btn.clicked.connect(self.animate_close)

        main_row.addWidget(self._drag_grip)
        main_row.addWidget(self._status_dot)
        main_row.addWidget(self._input, 1)
        main_row.addWidget(self._chat_toggle_btn)
        main_row.addWidget(self._mute_btn)
        main_row.addWidget(self._send_btn)
        main_row.addWidget(self._close_btn)
        surface_lay.addLayout(main_row)

        # Sub-linha discreta: aparece apenas para confirmação Sim/Não ou aviso rápido
        self._confirm_bar = QWidget()
        self._confirm_opacity = QGraphicsOpacityEffect(self._confirm_bar)
        self._confirm_opacity.setOpacity(1.0)
        self._confirm_bar.setGraphicsEffect(self._confirm_opacity)

        confirm_lay = QHBoxLayout(self._confirm_bar)
        confirm_lay.setContentsMargins(14, 0, 4, 2)
        confirm_lay.setSpacing(6)

        self._notice_label = QLabel("Confirmar ação?")
        self._notice_label.setStyleSheet("color: #CBD5E1; font-size: 11px;")

        self._yes_btn = QPushButton("Sim")
        self._yes_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self._yes_btn.setFixedHeight(24)
        self._yes_btn.setStyleSheet(
            """
            QPushButton {
                background-color: #14532D;
                border: 1px solid #22C55E;
                border-radius: 12px;
                color: #ECFDF5;
                font-size: 11px;
                font-weight: 600;
                padding: 0 11px;
            }
            QPushButton:hover { background-color: #166534; }
            """
        )
        self._yes_btn.clicked.connect(lambda: self._submit_confirm("sim"))

        self._no_btn = QPushButton("Não")
        self._no_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self._no_btn.setFixedHeight(24)
        self._no_btn.setStyleSheet(
            """
            QPushButton {
                background-color: #450A0A;
                border: 1px solid #EF4444;
                border-radius: 12px;
                color: #FEF2F2;
                font-size: 11px;
                font-weight: 600;
                padding: 0 11px;
            }
            QPushButton:hover { background-color: #7F1D1D; }
            """
        )
        self._no_btn.clicked.connect(lambda: self._submit_confirm("não"))

        confirm_lay.addWidget(self._notice_label, 1)
        confirm_lay.addWidget(self._yes_btn)
        confirm_lay.addWidget(self._no_btn)
        self._confirm_bar.hide()
        surface_lay.addWidget(self._confirm_bar)

        self._notice_clear_timer = QTimer(self)
        self._notice_clear_timer.setSingleShot(True)
        self._notice_clear_timer.timeout.connect(self._hide_sub_row)

        self._badge_timer = QTimer(self)
        self._badge_timer.setInterval(BADGE_ANIM_INTERVAL_MS)
        self._badge_timer.timeout.connect(self._drag_grip.advance_phase)

        self.set_orb_state(OrbState.SLEEPING)
        self.hide()

    @property
    def is_open(self) -> bool:
        return self._is_open

    @property
    def speak_replies(self) -> bool:
        return self._speak_replies

    @property
    def chat_expanded(self) -> bool:
        return self._chat_expanded

    def _current_screen_bounds(self) -> QRect:
        screen = QGuiApplication.screenAt(self.frameGeometry().center()) or QGuiApplication.primaryScreen()
        return screen.availableGeometry() if screen is not None else self._virtual_screen_rect()

    def _update_target_size(self) -> None:
        old_pos = self.pos()
        old_h = self.height()
        bounds = self._current_screen_bounds()
        confirm_vis = not self._confirm_bar.isHidden()

        target_w = min(BAR_WIDTH, max(280, bounds.width() - 2 * SCREEN_MARGIN_PX))
        if self._chat_expanded:
            max_chat_h = max(210, int(bounds.height() * 0.45))
            base_h = BAR_CHAT_CONFIRM_HEIGHT if confirm_vis else BAR_CHAT_HEIGHT
            target_h = min(base_h, max_chat_h)
        else:
            target_h = BAR_EXPANDED_HEIGHT if confirm_vis else BAR_COMPACT_HEIGHT

        self.setFixedSize(target_w, target_h)
        if self._is_open and old_h != target_h:
            # Mantém a borda inferior ancorada (expande para cima, nunca invade a barra de tarefas)
            anchored = QPoint(old_pos.x(), old_pos.y() + (old_h - target_h))
            clamped = self._clamp_to_screen(anchored)
            self.move(clamped)
            if self._custom_pos is not None:
                self._custom_pos = QPoint(clamped)

    def set_chat_expanded(self, expanded: bool) -> None:
        self._chat_expanded = bool(expanded)
        self._chat_view.setVisible(self._chat_expanded)
        self._chat_divider.setVisible(self._chat_expanded)
        icon_color = "#38BDF8" if self._chat_expanded else "#94A3B8"
        self._chat_toggle_btn.setIcon(_make_svg_icon("chat", icon_color, 15))
        self._update_target_size()

    def set_speak_replies(self, speak: bool) -> None:
        new_val = bool(speak)
        changed = new_val != self._speak_replies
        self._speak_replies = new_val
        if self._speak_replies:
            self._mute_btn.setIcon(_make_svg_icon("volume_on", "#94A3B8", 15))
            self._mute_btn.setToolTip("Responder falando (clique para modo silencioso)")
        else:
            self._mute_btn.setIcon(_make_svg_icon("volume_off", "#38BDF8", 15))
            self._mute_btn.setToolTip("Modo silencioso ativo (só texto no chat)")
            self.set_chat_expanded(True)
        if changed:
            self.speak_mode_changed.emit(self._speak_replies)

    def _append_chat_bubble(self, role: str, text: str) -> None:
        self._chat_history.append((role, text))
        safe_text = html.escape(text).replace("\n", "<br>")
        if role == "user":
            label = html.escape(self.owner_name or "Você")
            block = (
                f'<div style="margin:4px 0; text-align:right;">'
                f'<span style="color:#93C5FD; font-size:10px;"><b>{label}</b></span><br>'
                f'<span style="color:#F8FAFC;">{safe_text}</span></div>'
            )
        else:
            label = html.escape(self.assistant_name or "Ônix")
            block = (
                f'<div style="margin:4px 0; text-align:left;">'
                f'<span style="color:#38BDF8; font-size:10px;"><b>{label}</b></span><br>'
                f'<span style="color:#E2E8F0;">{safe_text}</span></div>'
            )
        self._chat_view.append(block)
        sb = self._chat_view.verticalScrollBar()
        if sb is not None:
            sb.setValue(sb.maximum())

    def _apply_surface_style(self, focused: bool) -> None:
        vis = STATE_VISUALS[OrbState.THINKING if self._thinking else self._orb_state]
        r, g, b = vis.accent_rgb
        border_col = f"rgba({r}, {g}, {b}, 0.85)" if focused else f"rgba({r}, {g}, {b}, 0.38)"
        self._surface.setStyleSheet(
            f"""
            #QuickBarSurface {{
                background-color: qlineargradient(x1:0, y1:0, x2:1, y2:1, stop:0 rgba(11, 18, 33, 244), stop:1 rgba(17, 28, 51, 244));
                border: 1.5px solid {border_col};
                border-radius: 26px;
            }}
            """
        )

    def _set_surface_focused(self, focused: bool) -> None:
        self._surface.setProperty("focused", "true" if focused else "false")
        self._apply_surface_style(focused=focused)

    def _sync_send_enabled(self, text: str) -> None:
        self._send_btn.setEnabled(bool(text.strip()))

    def _hide_sub_row(self) -> None:
        self._confirm_bar.hide()
        self._yes_btn.show()
        self._no_btn.show()
        self._update_target_size()

    def _reveal_sub_row(self) -> None:
        self._confirm_bar.show()
        self._update_target_size()
        if self._confirm_anim is not None:
            self._confirm_anim.stop()
        self._confirm_opacity.setOpacity(0.0)
        anim = QPropertyAnimation(self._confirm_opacity, b"opacity", self)
        anim.setDuration(160)
        anim.setStartValue(0.0)
        anim.setEndValue(1.0)
        anim.setEasingCurve(QEasingCurve.Type.OutCubic)
        self._confirm_anim = anim
        anim.start()

    def set_thinking(self, active: bool) -> None:
        self._thinking = bool(active)
        self._drag_grip.set_visual_state(self._orb_state, thinking_override=self._thinking)
        self._apply_surface_style(focused=self._input.hasFocus())
        if active:
            self._status_dot.setStyleSheet("background-color: #F59E0B; border-radius: 3px;")
        else:
            vis = STATE_VISUALS[self._orb_state]
            r, g, b = vis.accent_rgb
            self._status_dot.setStyleSheet(f"background-color: rgb({r}, {g}, {b}); border-radius: 3px;")

    def set_orb_state(self, state: OrbState) -> None:
        self._orb_state = state
        if state != OrbState.THINKING:
            self._thinking = False
        vis = STATE_VISUALS[state]
        r, g, b = vis.accent_rgb
        self._status_dot.setStyleSheet(f"background-color: rgb({r}, {g}, {b}); border-radius: 3px;")
        self._status_dot.setToolTip(f"{self.assistant_name}: {vis.label_pt}")
        self._drag_grip.set_visual_state(state, thinking_override=self._thinking)
        self._apply_surface_style(focused=self._input.hasFocus())

    def set_confirmation_prompt(self, visible: bool, text: str = "Confirmar ação?") -> None:
        self._notice_clear_timer.stop()
        if visible:
            self._notice_label.setText(text)
            self._yes_btn.show()
            self._no_btn.show()
            self._reveal_sub_row()
        else:
            self._hide_sub_row()

    def append_message(self, role: str, text: str) -> None:
        """Registra mensagens no feed de texto (visível ao expandir 💬 ou em modo silencioso 🔇) e exibe barra em confirmação/erro."""
        clean = str(text or "").strip()
        if not clean:
            return
        self._append_chat_bubble(role, clean)
        if role == "user":
            self.set_confirmation_prompt(False)
            return

        if not self._speak_replies and not self._chat_expanded:
            self.set_chat_expanded(True)

        low = clean.lower()
        if any(marker in low for marker in _CONFIRM_MARKERS):
            snippet = clean if len(clean) <= 44 else f"{clean[:41]}..."
            self.set_confirmation_prompt(True, snippet)
            return

        if any(err in low for err in ("ainda conectando", "falha ao enviar", "sem internet", "não conectad")):
            self._notice_clear_timer.stop()
            snippet = clean if len(clean) <= 48 else f"{clean[:45]}..."
            self._notice_label.setText(snippet)
            self._yes_btn.hide()
            self._no_btn.hide()
            self._reveal_sub_row()
            self._notice_clear_timer.start(4000)

    def _submit_confirm(self, answer: str) -> None:
        self.set_confirmation_prompt(False)
        self._append_chat_bubble("user", answer)
        self.message_submitted.emit(answer, self._speak_replies)

    def _on_send_clicked(self) -> None:
        text = self._input.text().strip()
        if not text:
            return
        self._input.clear()
        self.set_confirmation_prompt(False)
        self.set_thinking(True)
        self._append_chat_bubble("user", text)
        self.message_submitted.emit(text, self._speak_replies)

    def _virtual_screen_rect(self) -> QRect:
        screens = QGuiApplication.screens()
        if not screens:
            return QRect(0, 0, 1280, 720)
        union = screens[0].availableGeometry()
        for scr in screens[1:]:
            union = union.united(scr.availableGeometry())
        return union

    def _clamp_to_screen(self, pos: QPoint) -> QPoint:
        screen = QGuiApplication.screenAt(pos + QPoint(self.width() // 2, self.height() // 2))
        bounds = screen.availableGeometry() if screen is not None else self._virtual_screen_rect()
        x = max(bounds.left() + SCREEN_MARGIN_PX, min(pos.x(), bounds.right() - self.width() - SCREEN_MARGIN_PX))
        y = max(bounds.top() + SCREEN_MARGIN_PX, min(pos.y(), bounds.bottom() - self.height() - SCREEN_MARGIN_PX))
        return QPoint(x, y)

    def compute_anchor_pos(self, orb_geometry: QRect) -> QPoint:
        """Calcula posição padrão ao lado/acima da orb ou mantém a posição arrastada pelo usuário."""
        if self._custom_pos is not None:
            return self._clamp_to_screen(self._custom_pos)

        screen = QGuiApplication.screenAt(orb_geometry.center()) or QGuiApplication.primaryScreen()
        geo = screen.availableGeometry() if screen is not None else QRect(0, 0, 1280, 720)
        gap = 12

        if orb_geometry.top() - self.height() - gap >= geo.top() + SCREEN_MARGIN_PX:
            y = orb_geometry.top() - self.height() - gap
        else:
            y = min(geo.bottom() - self.height() - SCREEN_MARGIN_PX, orb_geometry.bottom() + gap)

        if orb_geometry.center().x() >= geo.center().x():
            x = orb_geometry.right() - self.width()
        else:
            x = orb_geometry.left()

        return QPoint(
            max(geo.left() + SCREEN_MARGIN_PX, min(x, geo.right() - self.width() - SCREEN_MARGIN_PX)),
            max(geo.top() + SCREEN_MARGIN_PX, min(y, geo.bottom() - self.height() - SCREEN_MARGIN_PX)),
        )

    def reset_position(self, orb_geometry: QRect | None = None) -> None:
        self._custom_pos = None
        if orb_geometry is not None and self._is_open:
            self.move(self.compute_anchor_pos(orb_geometry))

    def animate_open(self, orb_geometry: QRect) -> None:
        if self._anim_group is not None:
            self._anim_group.stop()
        self._closing = False
        self._is_open = True

        target = self.compute_anchor_pos(orb_geometry)
        start = QPoint(target.x() + 10, target.y() + 16)
        self.move(start)
        self.show()
        self.raise_()
        self.activateWindow()
        self._badge_timer.start()

        pos_anim = QPropertyAnimation(self, b"pos", self)
        pos_anim.setDuration(ANIM_OPEN_MS)
        pos_anim.setStartValue(start)
        pos_anim.setEndValue(target)
        pos_anim.setEasingCurve(QEasingCurve.Type.OutBack)

        fade_anim = QPropertyAnimation(self._opacity, b"opacity", self)
        fade_anim.setDuration(ANIM_OPEN_MS)
        fade_anim.setStartValue(float(self._opacity.opacity()))
        fade_anim.setEndValue(1.0)
        fade_anim.setEasingCurve(QEasingCurve.Type.OutCubic)

        group = QParallelAnimationGroup(self)
        group.addAnimation(pos_anim)
        group.addAnimation(fade_anim)
        self._anim_group = group
        group.start()

        QTimer.singleShot(30, self._input.setFocus)

    def animate_close(self) -> None:
        if not self._is_open or self._closing:
            return
        if self._anim_group is not None:
            self._anim_group.stop()
        self._closing = True
        self._is_open = False
        self._badge_timer.stop()

        start = self.pos()
        end = QPoint(start.x() + 8, start.y() + 12)

        pos_anim = QPropertyAnimation(self, b"pos", self)
        pos_anim.setDuration(ANIM_CLOSE_MS)
        pos_anim.setStartValue(start)
        pos_anim.setEndValue(end)
        pos_anim.setEasingCurve(QEasingCurve.Type.InCubic)

        fade_anim = QPropertyAnimation(self._opacity, b"opacity", self)
        fade_anim.setDuration(ANIM_CLOSE_MS)
        fade_anim.setStartValue(float(self._opacity.opacity()))
        fade_anim.setEndValue(0.0)
        fade_anim.setEasingCurve(QEasingCurve.Type.InCubic)

        group = QParallelAnimationGroup(self)
        group.addAnimation(pos_anim)
        group.addAnimation(fade_anim)
        group.finished.connect(self._finish_close)
        self._anim_group = group
        group.start()

    def _finish_close(self) -> None:
        if self._closing:
            self._closing = False
            self._badge_timer.stop()
            self.hide()
            self.closed.emit()

    def reposition_near(self, orb_geometry: QRect) -> None:
        if self._is_open and not self._closing and self._custom_pos is None:
            self.move(self.compute_anchor_pos(orb_geometry))

    def mousePressEvent(self, event: QMouseEvent) -> None:
        if event.button() == Qt.MouseButton.LeftButton:
            self._drag_offset = event.globalPosition().toPoint() - self.frameGeometry().topLeft()
            self._drag_grip.setCursor(Qt.CursorShape.ClosedHandCursor)
            self.setCursor(Qt.CursorShape.ClosedHandCursor)
            event.accept()
            return
        super().mousePressEvent(event)

    def mouseMoveEvent(self, event: QMouseEvent) -> None:
        if self._drag_offset is not None and (event.buttons() & Qt.MouseButton.LeftButton):
            target = self._clamp_to_screen(event.globalPosition().toPoint() - self._drag_offset)
            self._custom_pos = target
            self.move(target)
            event.accept()
            return
        super().mouseMoveEvent(event)

    def mouseReleaseEvent(self, event: QMouseEvent) -> None:
        if event.button() == Qt.MouseButton.LeftButton and self._drag_offset is not None:
            self._drag_offset = None
            self._drag_grip.setCursor(Qt.CursorShape.OpenHandCursor)
            self.setCursor(Qt.CursorShape.ArrowCursor)
            event.accept()
            return
        super().mouseReleaseEvent(event)

    def mouseDoubleClickEvent(self, event: QMouseEvent) -> None:
        if event.button() == Qt.MouseButton.LeftButton and self._drag_grip.geometry().contains(event.pos()):
            parent = self.parentWidget()
            self.reset_position(parent.frameGeometry() if parent is not None else None)
            event.accept()
            return
        super().mouseDoubleClickEvent(event)

    def keyPressEvent(self, event: QKeyEvent) -> None:
        if event.key() == Qt.Key.Key_Escape:
            self.animate_close()
            event.accept()
            return
        super().keyPressEvent(event)
