"""Transparent OrbNest-style 3D nested particle orb widget (<=30fps, zero backdrop)."""

from __future__ import annotations

from datetime import datetime
import math
import threading
import time
from pathlib import Path
from typing import Any

from PyQt6.QtCore import QPoint, QPointF, Qt, QTimer, QUrl, pyqtSignal
from PyQt6.QtGui import (
    QAction,
    QColor,
    QDesktopServices,
    QGuiApplication,
    QMouseEvent,
    QPainter,
    QPaintEvent,
)
from PyQt6.QtWidgets import QMenu, QMessageBox, QWidget

from python.audio.mic_monitor import MicMonitor
from python.config import DEFAULT_CONFIG_PATH
from python.ui.history_dialog import HistoryDialog
from python.ui.pin_dialog import PinVerificationDialog
from python.ui.quick_chat import QuickChatDrawer
from python.ui.states import STATE_VISUALS, OrbState

TAU = 2.0 * math.pi
PARTICLE_COUNT = 216
MIN_DOT_RADIUS = 0.65
GOLDEN_ANGLE = math.pi * (3.0 - math.sqrt(5.0))


def _dot_scale_for(size: float) -> float:
    """OrbNest non-linear dot scaling so larger sizes read denser, not zoomed."""
    if size <= 46:
        return 0.40
    if size <= 190:
        return 0.40 + ((size - 46.0) / 144.0) * 0.60
    if size <= 340:
        return 1.00 + ((size - 190.0) / 150.0) * 0.55
    return 1.55


def _build_orbnest_points(count: int = PARTICLE_COUNT) -> list[tuple[float, float, float, float, bool]]:
    """Precompute unit-sphere coordinates arranged in woven OrbNest rings + accent flags."""
    pts: list[tuple[float, float, float, float, bool]] = []
    for i in range(count):
        y = 1.0 - (2.0 * (i + 0.5)) / count
        r = math.sqrt(max(0.0, 1.0 - y * y))
        theta = i * GOLDEN_ANGLE
        x = math.cos(theta) * r
        z = math.sin(theta) * r
        seed = (i * 0.37) % TAU
        is_accent = (i % 5 == 0) or (abs(y) < 0.18 and i % 2 == 0)
        pts.append((x, y, z, seed, is_accent))
    return pts


ORBNEST_POINTS = _build_orbnest_points()


def compute_orb_render_params(
    state: OrbState,
    phase: float,
    rms_level: float,
) -> tuple[float, float, float]:
    """Compute (scale, glow_strength, secondary_mix) for the particle orb."""
    vis = STATE_VISUALS[state]
    breath = 0.5 * (1.0 + math.sin(phase))
    voice_boost = max(0.0, min(1.0, rms_level))

    if state in (OrbState.LISTENING, OrbState.SPEAKING):
        scale = 0.72 + vis.breath_depth * breath + 0.36 * voice_boost
        glow = min(1.0, vis.base_alpha * 0.85 + 0.25 * voice_boost + 0.06 * breath)
    else:
        mic_react = 0.32 * voice_boost if state == OrbState.SLEEPING else 0.08 * voice_boost
        scale = 0.70 + vis.breath_depth * breath + mic_react
        glow = min(1.0, vis.base_alpha * (0.86 + 0.14 * breath) + 0.20 * mic_react)

    secondary_mix = breath if state == OrbState.THINKING else 0.35
    return scale, glow, secondary_mix


class FloatingOrbWindow(QWidget):
    """Frameless, always-on-top OrbNest-style fragmented 3D particle orb."""

    state_requested = pyqtSignal(object)
    speaking_level_requested = pyqtSignal(float)
    pause_requested = pyqtSignal()
    manual_trigger_requested = pyqtSignal()
    voice_lock_toggled = pyqtSignal(bool)
    continuous_mode_toggled = pyqtSignal(bool)
    text_command_submitted = pyqtSignal(str, bool)
    chat_message_received = pyqtSignal(str, str)
    reply_mode_received = pyqtSignal(bool)
    reply_mode_toggled = pyqtSignal(bool)
    quit_requested = pyqtSignal()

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
        self.orb_size: int = int(ui_cfg.get("size_px", 56))
        self.margin_px: int = int(ui_cfg.get("margin_px", 24))
        self.corner: str = str(ui_cfg.get("corner", "bottom-right"))
        self.max_fps: int = max(1, min(30, int(ui_cfg.get("max_fps", 30))))
        self.draggable: bool = bool(ui_cfg.get("draggable", True))
        self._enforce_voiceprint: bool = bool(
            config.get("voiceprint", {}).get("enforce_verification", False)
        )

        # Box normalized with auto-fit headroom (~0.415 * size) so expanded particles never clip
        self.canvas_size: int = int(self.orb_size * 1.90)
        self.setFixedSize(self.canvas_size, self.canvas_size)
        if self.draggable:
            self.setCursor(Qt.CursorShape.OpenHandCursor)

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
        self._continuous_mode: bool = False
        self._hide_when_sleeping: bool = bool(ui_cfg.get("hide_when_sleeping", False))
        self._phase: float = 0.0
        self._rot_angle: float = 0.0
        self._last_tick: float = time.monotonic()

        self._render_scale: float = 0.70
        self._render_glow: float = 0.82
        self._render_mix: float = 0.35
        self._render_rms: float = 0.0
        self._bg_is_light: bool = False
        self._last_bg_check: float = 0.0
        self._last_render_key: tuple[Any, ...] | None = None

        self._drag_origin: QPoint | None = None
        self._press_global: QPoint | None = None
        self._was_dragged: bool = False

        self._timer = QTimer(self)
        self._timer.setTimerType(Qt.TimerType.PreciseTimer)
        self._timer.setInterval(max(33, int(1000 / self.max_fps)))
        self._timer.timeout.connect(self._on_tick)

        self._click_timer = QTimer(self)
        self._click_timer.setSingleShot(True)
        self._click_timer.setInterval(200)
        self._click_timer.timeout.connect(self.toggle_quick_chat)

        profile = config.get("profile", {})
        assistant_name = str(profile.get("assistant_name") or config.get("stt", {}).get("assistant_name") or "Ônix")
        owner_name = str(profile.get("owner_name") or "Loreny")
        self.quick_chat = QuickChatDrawer(assistant_name=assistant_name, owner_name=owner_name)
        self.quick_chat.message_submitted.connect(self._on_quick_chat_submit)
        self.quick_chat.speak_mode_changed.connect(self.reply_mode_toggled.emit)
        self.chat_message_received.connect(self.quick_chat.append_message)
        self.reply_mode_received.connect(self._apply_reply_mode)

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
            if self._hide_when_sleeping:
                if new_state == OrbState.SLEEPING:
                    self.hide()
                else:
                    self.show()
                    self.raise_()
            self._update_tooltip()
            self._last_render_key = None
            self.quick_chat.set_orb_state(new_state)
            self.update()

    def set_speaking_level(self, level: float) -> None:
        self._speaking_level = max(0.0, min(1.0, level))

    def _update_tooltip(self) -> None:
        name = str(self.config.get("stt", {}).get("assistant_name", "Ônix"))
        label = STATE_VISUALS[self._state].label_pt
        suffix = " (Escuta pausada)" if self._is_paused else ""
        self.setToolTip(
            f"{name}: {label}{suffix}\n"
            "Clique: abrir campo de comando | Duplo clique: falar agora | Botão direito: menu"
        )

    def _apply_reply_mode(self, speak_replies: bool) -> None:
        self.quick_chat.set_speak_replies(speak_replies)
        if not speak_replies and not self.quick_chat.is_open:
            self.quick_chat.animate_open(self.frameGeometry())

    def toggle_quick_chat(self) -> None:
        if self.quick_chat.is_open:
            self.quick_chat.animate_close()
        else:
            self.quick_chat.animate_open(self.frameGeometry())

    def _on_quick_chat_submit(self, text: str, speak_reply: bool) -> None:
        if self.receivers(self.text_command_submitted) > 0:
            self.text_command_submitted.emit(text, speak_reply)
            return
        if self.brain_client is None or not getattr(self.brain_client, "is_connected", False):
            self.quick_chat.append_message("assistant", "Cérebro local ainda conectando. Tente em instantes.")
            return

        def _worker() -> None:
            self.state_requested.emit(OrbState.THINKING)
            try:
                resp = self.brain_client.request(
                    {
                        "type": "command",
                        "text": text,
                        "confidence": 1.0,
                        "speakerVerified": True,
                        "speakerEnrolled": False,
                        "speakerScore": 1.0,
                        "timestamp": datetime.now().isoformat(),
                    }
                )
                reply = str(resp.get("reply") or "Comando processado.")
            except Exception as exc:
                reply = f"Falha ao enviar comando: {exc}"
            self.chat_message_received.emit("assistant", reply)
            self.state_requested.emit(OrbState.SLEEPING)

        threading.Thread(target=_worker, name="orb-quick-chat", daemon=True).start()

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
        rms = 0.0
        if self._state == OrbState.SPEAKING:
            rms = self._speaking_level
        elif not self._is_paused and self.mic_monitor is not None:
            rms = self.mic_monitor.get_level()

        self._phase = (self._phase + dt * vis.breath_speed) % TAU
        self._rot_angle = (self._rot_angle + dt * (vis.rot_speed + 1.5 * rms)) % TAU

        if now - self._last_bg_check >= 0.8:
            self._last_bg_check = now
            self._sample_background_luminance()

        scale, glow, mix = compute_orb_render_params(self._state, self._phase, rms)
        render_key = (
            self._state,
            self._bg_is_light,
            round(scale, 3),
            round(glow, 3),
            round(mix, 2),
            round(self._rot_angle, 2),
            round(rms, 2),
        )
        if render_key == self._last_render_key:
            return

        self._last_render_key = render_key
        self._render_scale = scale
        self._render_glow = glow
        self._render_mix = mix
        self._render_rms = rms
        self.update()

    def _sample_background_luminance(self) -> None:
        """Detect bright/white pages behind the orb so contrast adapts automatically."""
        try:
            screen = QGuiApplication.primaryScreen()
            if screen is None:
                return
            pos = self.pos()
            sx = max(0, pos.x() - 3) if pos.x() > 4 else pos.x() + self.width() + 3
            sy = max(0, pos.y() + self.height() // 2)
            img = screen.grabWindow(0, sx, sy, 1, 1).toImage()
            if img.isNull():
                return
            c = img.pixelColor(0, 0)
            lum = 0.299 * c.red() + 0.587 * c.green() + 0.114 * c.blue()
            self._bg_is_light = lum > 165.0
        except Exception:
            pass

    def paintEvent(self, event: QPaintEvent) -> None:
        del event
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing, True)
        painter.setPen(Qt.PenStyle.NoPen)

        size = float(min(self.width(), self.height()))
        cx = self.width() / 2.0
        cy = self.height() / 2.0
        rms = self._render_rms

        # Auto-fit radius inside box so rest + voice expansion stay neatly framed
        sphere_radius = (0.31 * size) * self._render_scale
        dot_scale = _dot_scale_for(size) * 1.35

        # Adaptive contrast: frosted dark backing on bright/white pages (e.g. Gmail), transparent on dark
        hit_r = max(sphere_radius * 1.18, size * 0.36)
        backing_alpha = 165 if self._bg_is_light else 16
        painter.setBrush(QColor(12, 18, 30, backing_alpha))
        painter.drawEllipse(QPointF(cx, cy), hit_r, hit_r)

        vis = STATE_VISUALS[self._state]
        cos_y = math.cos(self._rot_angle)
        sin_y = math.sin(self._rot_angle)
        tilt = 0.28 * math.sin(self._phase * 0.45)
        cos_x = math.cos(tilt)
        sin_x = math.sin(tilt)

        projected: list[tuple[float, float, float, float, float, bool]] = []
        for ux, uy, uz, seed, is_accent in ORBNEST_POINTS:
            # Rotate Y then X
            rx = ux * cos_y + uz * sin_y
            rz1 = -ux * sin_y + uz * cos_y
            ry = uy * cos_x - rz1 * sin_x
            rz = uy * sin_x + rz1 * cos_x

            # OrbNest nested harmonic loop wave: gentle at rest, radial burst when speaking
            rest_wave = 0.055 * math.sin(self._phase * 1.8 + seed * 2.2)
            voice_wave = (0.24 * rms) * (0.5 + 0.5 * math.sin(self._phase * 5.0 + seed * 3.1))
            radial = sphere_radius * (1.0 + rest_wave + voice_wave)

            px = cx + rx * radial
            py = cy + ry * radial

            # Perspective depth factor [0..1]
            depth = (rz + 1.0) * 0.5
            depth_fade = 0.16 + 0.84 * (depth ** 1.45)
            raw_r = dot_scale * (0.42 + 1.15 * depth) * (1.0 + 0.35 * rms)
            raw_a = depth_fade * self._render_glow
            projected.append((rz, px, py, raw_r, raw_a, is_accent))

        projected.sort(key=lambda item: item[0])

        dr_rgb = vis.dot_rgb
        ac_rgb = vis.accent_rgb
        for _rz, px, py, raw_r, raw_a, is_accent in projected:
            if raw_r <= 0.05 or raw_a <= 0.004:
                continue

            # OrbNest sub-pixel area compensation so back-face dots stay silky
            dr = raw_r
            da = min(1.0, raw_a)
            if dr < MIN_DOT_RADIUS:
                ratio = dr / MIN_DOT_RADIUS
                da *= ratio * ratio
                dr = MIN_DOT_RADIUS

            rgb = ac_rgb if (is_accent or (rms > 0.25 and raw_r > dot_scale * 1.25)) else dr_rgb
            painter.setBrush(QColor(rgb[0], rgb[1], rgb[2], max(8, min(255, int(255 * da)))))
            painter.drawEllipse(QPointF(px, py), dr, dr)

    def mouseDoubleClickEvent(self, event: QMouseEvent) -> None:
        if event.button() == Qt.MouseButton.LeftButton:
            self._click_timer.stop()
            self.manual_trigger_requested.emit()
            event.accept()

    def mousePressEvent(self, event: QMouseEvent) -> None:
        if event.button() == Qt.MouseButton.LeftButton:
            self._press_global = event.globalPosition().toPoint()
            self._drag_origin = self._press_global - self.frameGeometry().topLeft()
            self._was_dragged = False
            if self.draggable:
                self.setCursor(Qt.CursorShape.ClosedHandCursor)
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
                self.quick_chat.reposition_near(self.frameGeometry())
            event.accept()

    def mouseReleaseEvent(self, event: QMouseEvent) -> None:
        if event.button() == Qt.MouseButton.LeftButton:
            was_dragged = self._was_dragged
            self._drag_origin = None
            self._press_global = None
            self._was_dragged = False
            if self.draggable:
                self.setCursor(Qt.CursorShape.OpenHandCursor)
            if not was_dragged:
                self._click_timer.start()
            event.accept()

    def _show_menu(self, global_pos: QPoint) -> None:
        menu = QMenu(self)

        status_action = QAction(f"Ônix: {STATE_VISUALS[self._state].label_pt}", menu)
        status_action.setEnabled(False)
        menu.addAction(status_action)

        talk_action = menu.addAction("Falar agora")
        talk_action.triggered.connect(self.manual_trigger_requested.emit)

        chat_action = menu.addAction("Abrir campo de comando")
        chat_action.triggered.connect(self.toggle_quick_chat)

        recenter_bar_action = menu.addAction("Reancorar campo perto do Ônix")
        recenter_bar_action.triggered.connect(lambda: self.quick_chat.reset_position(self.frameGeometry()))

        pause_text = "Retomar escuta" if self._is_paused else "Pausar escuta"
        pause_action = menu.addAction(pause_text)
        pause_action.triggered.connect(self.toggle_pause)
        menu.addSeparator()

        # 1. Gestão
        mgmt_menu = menu.addMenu("Gestão")
        history_action = mgmt_menu.addAction("Ver histórico")
        history_action.triggered.connect(self._show_history)
        mobile_action = mgmt_menu.addAction("Painel Celular (Wi-Fi)")
        mobile_action.triggered.connect(self._show_mobile_info)
        config_action = mgmt_menu.addAction("Configurações (JSON)")
        config_action.triggered.connect(self._open_config)

        # 2. Ativação
        integ_menu = menu.addMenu("Ativação")
        for key, label in (
            ("email", "E-mail (OAuth)"),
            ("calendar", "Agenda Google (OAuth)"),
            ("gemini", "Gemini API"),
            ("tiktok", "TikTok (API Oficial)"),
        ):
            act = integ_menu.addAction(f"Alternar {label}")
            act.triggered.connect(lambda _c=False, k=key: self._toggle_integration(k))

        # 3. Alteração
        alter_menu = menu.addMenu("Alteração")
        continuous_action = alter_menu.addAction("Modo atento (sem wake word)")
        continuous_action.setCheckable(True)
        continuous_action.setChecked(self._continuous_mode)
        continuous_action.toggled.connect(self._toggle_continuous_mode)

        voice_lock_action = alter_menu.addAction("Exigir só minha voz")
        voice_lock_action.setCheckable(True)
        voice_lock_action.setChecked(self._enforce_voiceprint)
        voice_lock_action.toggled.connect(self._toggle_voice_lock)

        hide_sleep_action = alter_menu.addAction("Ocultar quando dormindo")
        hide_sleep_action.setCheckable(True)
        hide_sleep_action.setChecked(self._hide_when_sleeping)
        hide_sleep_action.toggled.connect(self._toggle_hide_when_sleeping)

        state_menu = alter_menu.addMenu("Testar cor/estado")
        for st in OrbState:
            act = state_menu.addAction(STATE_VISUALS[st].label_pt)
            act.triggered.connect(lambda _checked=False, s=st: self.set_state(s))

        menu.addSeparator()
        quit_action = menu.addAction("Sair")
        quit_action.triggered.connect(self._handle_quit)

        menu.exec(global_pos)

    def _toggle_voice_lock(self, enabled: bool) -> None:
        self._enforce_voiceprint = bool(enabled)
        self.voice_lock_toggled.emit(self._enforce_voiceprint)

    def _toggle_continuous_mode(self, enabled: bool) -> None:
        self._continuous_mode = bool(enabled)
        self.continuous_mode_toggled.emit(self._continuous_mode)

    def _toggle_hide_when_sleeping(self, enabled: bool) -> None:
        self._hide_when_sleeping = bool(enabled)
        if self._hide_when_sleeping and self._state == OrbState.SLEEPING:
            self.hide()
        else:
            self.show()

    def _show_history(self) -> None:
        if self.brain_client is None:
            QMessageBox.information(self, "Histórico", "Cérebro Node não conectado.")
            return
        resp = self.brain_client.request({"type": "history_list", "limit": 50})
        if resp.get("status") != "ok":
            QMessageBox.warning(self, "Histórico", str(resp.get("reply", "Erro ao carregar histórico.")))
            return
        dlg = HistoryDialog(
            resp.get("entries", []),
            parent=self,
            actions=resp.get("actions", []),
            on_undo=lambda: self.brain_client.request(
                {
                    "type": "command",
                    "text": "desfaz isso",
                    "confidence": 1.0,
                    "speakerVerified": True,
                    "actorRole": "owner",
                }
            ),
        )
        dlg.exec()

    def _toggle_integration(self, name: str) -> None:
        if self.brain_client is None:
            QMessageBox.information(self, "Integrações", "Cérebro Node não conectado.")
            return
        resp = self.brain_client.request({"type": "toggle_integration", "name": name})
        QMessageBox.information(self, "Integrações", str(resp.get("reply", "Atualizado.")))

    def _show_mobile_info(self) -> None:
        if self.brain_client is None:
            QMessageBox.information(self, "Painel Celular", "Cérebro Node não conectado.")
            return
        resp = self.brain_client.request({"type": "mobile_info"})
        info = resp.get("info")
        if not info:
            QMessageBox.information(
                self,
                "Painel Celular (Wi-Fi)",
                "Painel PWA desativado.\nPara ativar: defina integrations.mobile_pwa.enabled = true em config/default.json e cadastre um token com scripts\\set_secret.py mobile_token.",
            )
            return
        ips = info.get("lanIps") or ["127.0.0.1"]
        port = info.get("port", 8788)
        urls = "\n".join(f"http://{ip}:{port}" for ip in ips)
        QMessageBox.information(
            self,
            "Painel Celular (Wi-Fi)",
            f"Acesse no navegador do seu celular (mesmo Wi-Fi):\n{urls}\n\nInforme o token cadastrado em mobile_token.",
        )

    def _open_config(self) -> None:
        cfg_path = Path(DEFAULT_CONFIG_PATH)
        QDesktopServices.openUrl(QUrl.fromLocalFile(str(cfg_path)))

    def _handle_quit(self) -> None:
        self.cleanup()
        if callable(self._on_quit):
            self._on_quit()

    def cleanup(self) -> None:
        self._click_timer.stop()
        self._timer.stop()
        if hasattr(self, "quick_chat") and self.quick_chat is not None:
            self.quick_chat.close()
        if self.mic_monitor is not None:
            self.mic_monitor.stop()
