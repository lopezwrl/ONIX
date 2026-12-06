"""Transparent floating orb widget with 30fps breathing and RMS pulse."""

from __future__ import annotations

import math
import time
from pathlib import Path
from typing import Any

from PyQt6.QtCore import QPoint, Qt, QTimer, QUrl, pyqtSignal
from PyQt6.QtGui import (
    QAction,
    QColor,
    QDesktopServices,
    QGuiApplication,
    QMouseEvent,
    QPainter,
    QPaintEvent,
    QRadialGradient,
)
from PyQt6.QtWidgets import QMenu, QMessageBox, QWidget

from python.audio.mic_monitor import MicMonitor
from python.config import DEFAULT_CONFIG_PATH
from python.ui.history_dialog import HistoryDialog
from python.ui.pin_dialog import PinVerificationDialog
from python.ui.states import STATE_VISUALS, OrbState


def compute_orb_render_params(
    state: OrbState,
    phase: float,
    rms_level: float,
) -> tuple[float, float, float]:
    """Compute (scale, glow_strength, secondary_mix) for the orb."""
    vis = STATE_VISUALS[state]
    breath = 0.5 * (1.0 + math.sin(phase))  # [0.0, 1.0]
    voice_boost = max(0.0, min(1.0, rms_level))

    if state in (OrbState.LISTENING, OrbState.SPEAKING):
        scale = 0.72 + vis.breath_depth * breath + 0.24 * voice_boost
        glow = min(1.0, vis.base_alpha * 0.75 + 0.35 * voice_boost + 0.08 * breath)
    else:
        # Subtle breathing in rest/thinking/error/offline; slight mic reaction when sleeping
        mic_subtle = 0.08 * voice_boost if state == OrbState.SLEEPING else 0.0
        scale = 0.72 + vis.breath_depth * breath + mic_subtle
        glow = min(1.0, vis.base_alpha * (0.85 + 0.15 * breath) + 0.15 * mic_subtle)

    secondary_mix = breath if state == OrbState.THINKING else 0.35
    return scale, glow, secondary_mix


def _lerp_rgb(
    c1: tuple[int, int, int],
    c2: tuple[int, int, int],
    t: float,
) -> tuple[int, int, int]:
    t = max(0.0, min(1.0, t))
    return (
        int(c1[0] + (c2[0] - c1[0]) * t),
        int(c1[1] + (c2[1] - c1[1]) * t),
        int(c1[2] + (c2[2] - c1[2]) * t),
    )


class FloatingOrbWindow(QWidget):
    """Frameless, always-on-top, transparent floating orb."""

    state_requested = pyqtSignal(object)
    speaking_level_requested = pyqtSignal(float)
    pause_requested = pyqtSignal()

    def __init__(
        self,
        config: dict[str, Any],
        mic_monitor: MicMonitor | None = None,
        brain_client: Any = None,
        on_quit: Any = None,
    ) -> None:
        super().__init__()
        self.config = config
        self.mic_monitor = mic_monitor
        self.brain_client = brain_client
        self._on_quit = on_quit

        self.state_requested.connect(self.set_state)
        self.speaking_level_requested.connect(self.set_speaking_level)
        self.pause_requested.connect(self._pause_from_signal)

        ui_cfg = config.get("ui", {})
        self.orb_size: int = int(ui_cfg.get("size_px", 72))
        self.margin_px: int = int(ui_cfg.get("margin_px", 24))
        self.corner: str = str(ui_cfg.get("corner", "bottom-right"))
        self.max_fps: int = max(1, min(30, int(ui_cfg.get("max_fps", 30))))
        self.draggable: bool = bool(ui_cfg.get("draggable", True))

        self.canvas_size: int = int(self.orb_size * 1.65)
        self.setFixedSize(self.canvas_size, self.canvas_size)

        self.setWindowFlags(
            Qt.WindowType.FramelessWindowHint
            | Qt.WindowType.WindowStaysOnTopHint
            | Qt.WindowType.Tool
        )
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground, True)
        self.setWindowTitle("Assistente de Voz")

        self._state: OrbState = OrbState.SLEEPING
        self._speaking_level: float = 0.0
        self._is_paused: bool = False
        self._phase: float = 0.0
        self._last_tick: float = time.monotonic()

        self._render_scale: float = 0.75
        self._render_glow: float = 0.55
        self._render_mix: float = 0.35
        self._last_render_key: tuple[Any, ...] | None = None

        self._drag_origin: QPoint | None = None
        self._press_global: QPoint | None = None
        self._was_dragged: bool = False

        self._timer = QTimer(self)
        self._timer.setTimerType(Qt.TimerType.PreciseTimer)
        self._timer.setInterval(max(33, int(1000 / self.max_fps)))
        self._timer.timeout.connect(self._on_tick)

        self._move_to_corner()
        self._update_tooltip()
        self._timer.start()

    def _move_to_corner(self) -> None:
        screen = QGuiApplication.primaryScreen()
        if screen is None:
            return
        geo = screen.availableGeometry()
        w = self.width()
        h = self.height()
        m = self.margin_px

        if self.corner == "top-left":
            x, y = geo.left() + m, geo.top() + m
        elif self.corner == "top-right":
            x, y = geo.right() - w - m, geo.top() + m
        elif self.corner == "bottom-left":
            x, y = geo.left() + m, geo.bottom() - h - m
        else:
            x, y = geo.right() - w - m, geo.bottom() - h - m
        self.move(x, y)

    @property
    def state(self) -> OrbState:
        return self._state

    def set_state(self, new_state: OrbState) -> None:
        if new_state != self._state:
            self._state = new_state
            self._update_tooltip()
            self._last_render_key = None
            self.update()

    def set_speaking_level(self, level: float) -> None:
        self._speaking_level = max(0.0, min(1.0, level))

    def _update_tooltip(self) -> None:
        label = STATE_VISUALS[self._state].label_pt
        suffix = " (Escuta pausada)" if self._is_paused else ""
        self.setToolTip(f"Assistente: {label}{suffix}")

    def toggle_pause(self) -> None:
        self._is_paused = not self._is_paused
        if self.mic_monitor is not None:
            if self._is_paused:
                self.mic_monitor.pause()
            else:
                ok = self.mic_monitor.resume()
                if not ok:
                    self.set_state(OrbState.ERROR)
        if self._is_paused:
            self.set_state(OrbState.OFFLINE)
        else:
            self.set_state(OrbState.SLEEPING)
        self._update_tooltip()

    def _pause_from_signal(self) -> None:
        if not self._is_paused:
            self.toggle_pause()

    def prompt_pin_sync(self, action_summary: str, challenge_phrase: str | None = None) -> tuple[bool, str, str]:
        """Thread-safe synchronous PIN modal prompt (must be called via QMetaObject or signal)."""
        dlg = PinVerificationDialog(action_summary, challenge_phrase=challenge_phrase, parent=self)
        ok = dlg.exec() == PinVerificationDialog.DialogCode.Accepted
        pin, ch = dlg.get_values()
        return ok, pin, ch

    def _on_tick(self) -> None:
        if not self.isVisible():
            return
        now = time.monotonic()
        dt = min(0.2, max(0.0, now - self._last_tick))
        self._last_tick = now

        vis = STATE_VISUALS[self._state]
        self._phase = (self._phase + dt * vis.breath_speed) % (2.0 * math.pi)

        rms = 0.0
        if self._state == OrbState.SPEAKING:
            rms = self._speaking_level
        elif not self._is_paused and self.mic_monitor is not None:
            rms = self.mic_monitor.get_level()

        scale, glow, mix = compute_orb_render_params(self._state, self._phase, rms)
        render_key = (
            self._state,
            round(scale, 3),
            round(glow, 3),
            round(mix, 2),
        )
        if render_key == self._last_render_key:
            return

        self._last_render_key = render_key
        self._render_scale = scale
        self._render_glow = glow
        self._render_mix = mix
        self.update()

    def paintEvent(self, event: QPaintEvent) -> None:
        del event
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing, True)

        cx = self.width() / 2.0
        cy = self.height() / 2.0
        core_radius = (self.orb_size / 2.0) * self._render_scale
        halo_radius = min(self.width() / 2.0 - 2.0, core_radius * 1.48)

        vis = STATE_VISUALS[self._state]
        r, g, b = _lerp_rgb(vis.primary_rgb, vis.secondary_rgb, self._render_mix)

        # Soft outer glow
        halo = QRadialGradient(cx, cy, halo_radius)
        halo.setColorAt(0.0, QColor(r, g, b, int(185 * self._render_glow)))
        halo.setColorAt(0.58, QColor(r, g, b, int(95 * self._render_glow)))
        halo.setColorAt(1.0, QColor(r, g, b, 0))
        painter.setPen(Qt.PenStyle.NoPen)
        painter.setBrush(halo)
        painter.drawEllipse(
            int(cx - halo_radius),
            int(cy - halo_radius),
            int(halo_radius * 2),
            int(halo_radius * 2),
        )

        # Core sphere with subtle highlight
        core = QRadialGradient(cx - core_radius * 0.28, cy - core_radius * 0.28, core_radius * 1.2)
        hi_r, hi_g, hi_b = _lerp_rgb((r, g, b), (255, 255, 255), 0.45)
        core.setColorAt(0.0, QColor(hi_r, hi_g, hi_b, int(245 * self._render_glow)))
        core.setColorAt(0.55, QColor(r, g, b, int(235 * self._render_glow)))
        core.setColorAt(1.0, QColor(max(0, r - 35), max(0, g - 35), max(0, b - 35), int(220 * self._render_glow)))
        painter.setBrush(core)
        painter.drawEllipse(
            int(cx - core_radius),
            int(cy - core_radius),
            int(core_radius * 2),
            int(core_radius * 2),
        )

    def mousePressEvent(self, event: QMouseEvent) -> None:
        if event.button() == Qt.MouseButton.LeftButton:
            self._press_global = event.globalPosition().toPoint()
            self._drag_origin = self._press_global - self.frameGeometry().topLeft()
            self._was_dragged = False
            event.accept()
        elif event.button() == Qt.MouseButton.RightButton:
            self._show_menu(event.globalPosition().toPoint())
            event.accept()

    def mouseMoveEvent(self, event: QMouseEvent) -> None:
        if self.draggable and self._drag_origin is not None and (event.buttons() & Qt.MouseButton.LeftButton):
            current = event.globalPosition().toPoint()
            if self._press_global is not None and (current - self._press_global).manhattanLength() > 4:
                self._was_dragged = True
            if self._was_dragged:
                self.move(current - self._drag_origin)
            event.accept()

    def mouseReleaseEvent(self, event: QMouseEvent) -> None:
        if event.button() == Qt.MouseButton.LeftButton:
            was_dragged = self._was_dragged
            self._drag_origin = None
            self._press_global = None
            self._was_dragged = False
            if not was_dragged:
                self._show_menu(event.globalPosition().toPoint())
            event.accept()

    def _show_menu(self, global_pos: QPoint) -> None:
        menu = QMenu(self)

        status_action = QAction(f"Estado: {STATE_VISUALS[self._state].label_pt}", menu)
        status_action.setEnabled(False)
        menu.addAction(status_action)
        menu.addSeparator()

        pause_text = "Retomar escuta" if self._is_paused else "Pausar escuta"
        pause_action = menu.addAction(pause_text)
        pause_action.triggered.connect(self.toggle_pause)

        history_action = menu.addAction("Ver histórico")
        history_action.triggered.connect(self._show_history)

        integ_menu = menu.addMenu("Integrações")
        for key, label in (("email", "E-mail (OAuth)"), ("tiktok", "TikTok (API Oficial)"), ("gemini", "Gemini API")):
            act = integ_menu.addAction(f"Alternar {label}")
            act.triggered.connect(lambda _c=False, k=key: self._toggle_integration(k))

        config_action = menu.addAction("Configurações")
        config_action.triggered.connect(self._open_config)

        state_menu = menu.addMenu("Testar cor/estado")
        for st in OrbState:
            act = state_menu.addAction(STATE_VISUALS[st].label_pt)
            act.triggered.connect(lambda _checked=False, s=st: self.set_state(s))

        menu.addSeparator()
        quit_action = menu.addAction("Sair")
        quit_action.triggered.connect(self._handle_quit)

        menu.exec(global_pos)

    def _show_history(self) -> None:
        if self.brain_client is None:
            QMessageBox.information(self, "Histórico", "Cérebro Node não conectado.")
            return
        resp = self.brain_client.request({"type": "history_list", "limit": 50})
        if resp.get("status") != "ok":
            QMessageBox.warning(self, "Histórico", str(resp.get("reply", "Erro ao carregar histórico.")))
            return
        dlg = HistoryDialog(resp.get("entries", []), parent=self)
        dlg.exec()

    def _toggle_integration(self, name: str) -> None:
        if self.brain_client is None:
            QMessageBox.information(self, "Integrações", "Cérebro Node não conectado.")
            return
        resp = self.brain_client.request({"type": "toggle_integration", "name": name})
        QMessageBox.information(self, "Integrações", str(resp.get("reply", "Atualizado.")))

    def _open_config(self) -> None:
        cfg_path = Path(DEFAULT_CONFIG_PATH)
        QDesktopServices.openUrl(QUrl.fromLocalFile(str(cfg_path)))

    def _handle_quit(self) -> None:
        self.cleanup()
        if callable(self._on_quit):
            self._on_quit()

    def cleanup(self) -> None:
        self._timer.stop()
        if self.mic_monitor is not None:
            self.mic_monitor.stop()
