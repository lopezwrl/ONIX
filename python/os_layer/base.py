"""Abstract OS layer, safety guards, and shared pyautogui encapsulation."""

from __future__ import annotations

import os
import re
import subprocess
import unicodedata
from abc import ABC, abstractmethod
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from python.security.guardrails import (
    RISK_FORBIDDEN,
    AuditLogger,
    EmergencyStopController,
    GuardrailManager,
    classify_action_risk,
)

PROTECTED_PROCESS_TOKENS: frozenset[str] = frozenset(
    {
        "onix",
        "assistente",
        "python",
        "pythonw",
        "node",
        "nodejs",
        "windowsterminal",
        "cmd",
        "powershell",
        "pwsh",
        "explorer",
        "code",
        "terminal",
        "iterm2",
    }
)

PROTECTED_SUBSTRINGS: tuple[str, ...] = (
    "onix",
    "assistente",
    "windowsterminal",
    "iterm2",
    "visualstudiocode",
)

VALID_WINDOW_ACTIONS: frozenset[str] = frozenset(
    {
        "minimize",
        "maximize",
        "restore",
        "switch",
        "desktop",
        "close_window",
        "new_tab",
        "close_tab",
    }
)

VALID_MOUSE_BUTTONS: frozenset[str] = frozenset({"left", "right", "middle"})


@dataclass
class OSResult:
    """Standard result returned by all OSAdapter operations."""

    ok: bool
    message: str
    data: dict[str, Any] | None = None


def _to_ascii_lower(value: str) -> str:
    normalized = unicodedata.normalize("NFKD", value)
    ascii_text = "".join(ch for ch in normalized if not unicodedata.combining(ch))
    return ascii_text.strip().lower()


def is_protected_process(name: str) -> bool:
    """Return True if process/window name belongs to Ônix, runtime, IDE, or user terminal."""
    if not name or not str(name).strip():
        return False

    ascii_lower = _to_ascii_lower(str(name))
    base = ascii_lower.replace("\\", "/").rsplit("/", 1)[-1]
    for suffix in (".exe", ".app"):
        if base.endswith(suffix):
            base = base[: -len(suffix)]

    compact = re.sub(r"[^a-z0-9]+", "", ascii_lower)
    if any(sub in compact for sub in PROTECTED_SUBSTRINGS):
        return True

    tokens = re.findall(r"[a-z0-9]+", ascii_lower)
    base_tokens = re.findall(r"[a-z0-9]+", base)
    for token in tokens + base_tokens:
        if token in PROTECTED_PROCESS_TOKENS or token.startswith("python"):
            return True
    return False


class OSAdapter(ABC):
    """Unified cross-platform OS automation interface."""

    platform_name: str = "Unknown"

    def __init__(
        self,
        *,
        guardrails: GuardrailManager | None = None,
        audit_logger: AuditLogger | None = None,
        emergency_controller: EmergencyStopController | None = None,
    ) -> None:
        self.audit_logger = audit_logger or (
            guardrails.audit_logger if guardrails is not None else AuditLogger()
        )
        self.emergency_controller = emergency_controller or (
            guardrails.emergency_controller
            if guardrails is not None
            else EmergencyStopController(audit_logger=self.audit_logger)
        )
        self.guardrails = guardrails

    def _check_guardrails(
        self,
        action_name: str,
        args: dict[str, Any] | None = None,
    ) -> OSResult | None:
        safe_args = dict(args or {})
        risk = classify_action_risk(action_name, safe_args)
        if self.emergency_controller.is_stopped:
            reason = self.emergency_controller.last_reason or "Parada de emergência ativa."
            self.audit_logger.log(
                action=action_name,
                status="interrupted",
                risk=risk,
                args=safe_args,
                reason=reason,
                source="os_adapter",
            )
            return OSResult(
                ok=False,
                message=f"Ação '{action_name}' interrompida pela parada de emergência.",
                data={"interrupted": True, "risk": risk},
            )
        if risk == RISK_FORBIDDEN:
            reason = f"Ação '{action_name}' bloqueada pelos guarda-corpos de segurança."
            self.audit_logger.log(
                action=action_name,
                status="blocked",
                risk=risk,
                args=safe_args,
                reason=reason,
                source="os_adapter",
                confirmed=False,
            )
            return OSResult(
                ok=False,
                message=reason,
                data={"blocked": True, "risk": risk},
            )
        if self.guardrails is not None:
            decision = self.guardrails.authorize(action_name, safe_args, source="os_adapter")
            if not decision.allowed:
                return OSResult(
                    ok=False,
                    message=decision.reason,
                    data={"blocked": True, "status": decision.status, "risk": decision.risk},
                )
        return None

    def _audit_result(
        self,
        action_name: str,
        args: dict[str, Any] | None,
        result: OSResult,
    ) -> OSResult:
        safe_args = dict(args or {})
        risk = classify_action_risk(action_name, safe_args)
        self.audit_logger.log(
            action=action_name,
            status="executed" if result.ok else "denied",
            risk=risk,
            args=safe_args,
            reason=result.message,
            source="os_adapter",
        )
        return result

    def _run_cmd(
        self,
        args: list[str],
        *,
        timeout: float = 10.0,
        env: dict[str, str] | None = None,
    ) -> subprocess.CompletedProcess[str]:
        """Run an external command safely with shell=False and explicit argument list."""
        if not isinstance(args, list) or not args or not all(isinstance(a, str) for a in args):
            raise ValueError("args deve ser uma lista não vazia de strings.")
        return subprocess.run(
            args,
            shell=False,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
            env=env,
        )

    def _safe_run(
        self,
        args: list[str],
        *,
        timeout: float = 10.0,
        env: dict[str, str] | None = None,
        missing_hint: str | None = None,
    ) -> tuple[subprocess.CompletedProcess[str] | None, OSResult | None]:
        """Execute _run_cmd and convert FileNotFoundError/TimeoutExpired into OSResult."""
        try:
            proc = self._run_cmd(args, timeout=timeout, env=env)
            return proc, None
        except FileNotFoundError:
            tool = args[0] if args else "comando"
            hint = f" {missing_hint}" if missing_hint else ""
            return None, OSResult(
                ok=False,
                message=f"Ferramenta '{tool}' não encontrada no sistema.{hint}",
            )
        except subprocess.TimeoutExpired:
            tool = args[0] if args else "comando"
            return None, OSResult(
                ok=False,
                message=f"Tempo limite excedido ao executar '{tool}'.",
            )
        except OSError as exc:
            return None, OSResult(
                ok=False,
                message=f"Erro ao executar comando do sistema: {exc}",
            )

    def _get_pyautogui(self) -> Any:
        """Lazily import pyautogui with FAILSAFE enabled and clear headless error."""
        try:
            import pyautogui  # type: ignore[import-untyped]
        except ImportError as exc:
            raise RuntimeError(
                "Biblioteca 'pyautogui' não está instalada. Instale com: pip install pyautogui"
            ) from exc
        except Exception as exc:
            raise RuntimeError(
                f"Display gráfico indisponível para automação de mouse/teclado: {exc}"
            ) from exc

        pyautogui.FAILSAFE = True
        pyautogui.PAUSE = 0.05
        return pyautogui

    def _normalize_keys(self, keys: tuple[str, ...]) -> list[str]:
        """Normalize hotkey names for Windows/Linux defaults."""
        aliases = {
            "control": "ctrl",
            "cmd": "ctrl",
            "command": "ctrl",
            "super": "win",
            "meta": "win",
        }
        normalized: list[str] = []
        for key in keys:
            k = str(key).strip().lower()
            if k:
                normalized.append(aliases.get(k, k))
        return normalized

    def _check_window_protection(
        self,
        action: str,
        get_foreground: Callable[[], tuple[str, str]],
    ) -> OSResult | None:
        """Block close_window/close_tab when active window belongs to a protected process."""
        if action not in {"close_window", "close_tab"}:
            return None
        proc_name, win_title = get_foreground()
        if is_protected_process(proc_name) or is_protected_process(win_title):
            return OSResult(
                ok=False,
                message="Ação bloqueada pela auto-proteção: não posso fechar o Ônix, IDE ou terminal.",
                data={"protected": True, "process": proc_name, "title": win_title},
            )
        return None

    def mouse_click(
        self,
        x: int | None = None,
        y: int | None = None,
        button: str = "left",
        clicks: int = 1,
    ) -> OSResult:
        """Click the mouse at (x, y) or current cursor position."""
        btn = str(button).strip().lower()
        if btn not in VALID_MOUSE_BUTTONS:
            return OSResult(ok=False, message=f"Botão de mouse inválido: {button}")
        if clicks < 1:
            return OSResult(ok=False, message="Número de cliques deve ser >= 1.")
        args = {"x": x, "y": y, "button": btn, "clicks": clicks}
        blocked = self._check_guardrails("mouse_click", args)
        if blocked is not None:
            return blocked
        try:
            pg = self._get_pyautogui()
            pg.click(x=x, y=y, button=btn, clicks=clicks)
            return self._audit_result(
                "mouse_click",
                args,
                OSResult(
                    ok=True,
                    message="Clique executado.",
                    data=args,
                ),
            )
        except Exception as exc:
            return self._audit_result("mouse_click", args, OSResult(ok=False, message=str(exc)))

    def mouse_move(self, x: int, y: int) -> OSResult:
        """Move the mouse cursor to (x, y)."""
        try:
            pg = self._get_pyautogui()
            pg.moveTo(x, y)
            return OSResult(ok=True, message=f"Cursor movido para ({x}, {y}).", data={"x": x, "y": y})
        except Exception as exc:
            return OSResult(ok=False, message=str(exc))

    def mouse_scroll(
        self,
        clicks: int,
        x: int | None = None,
        y: int | None = None,
    ) -> OSResult:
        """Scroll vertically (positive = up, negative = down)."""
        try:
            pg = self._get_pyautogui()
            if x is not None and y is not None:
                pg.scroll(clicks, x=x, y=y)
            else:
                pg.scroll(clicks)
            return OSResult(
                ok=True,
                message="Rolagem executada.",
                data={"clicks": clicks, "x": x, "y": y},
            )
        except Exception as exc:
            return OSResult(ok=False, message=str(exc))

    def type_text(self, text: str, interval: float = 0.01) -> OSResult:
        """Type text at the current focus position."""
        if not text:
            return OSResult(ok=False, message="Texto para digitação está vazio.")
        args = {"text": text, "length": len(text)}
        blocked = self._check_guardrails("type_text", args)
        if blocked is not None:
            return blocked
        try:
            pg = self._get_pyautogui()
            pg.write(text, interval=interval)
            return self._audit_result(
                "type_text",
                {"length": len(text)},
                OSResult(ok=True, message="Texto digitado.", data={"length": len(text)}),
            )
        except Exception as exc:
            return self._audit_result("type_text", {"length": len(text)}, OSResult(ok=False, message=str(exc)))

    def press_hotkey(self, *keys: str) -> OSResult:
        """Press a key combination normalized for the active OS."""
        normalized = self._normalize_keys(keys)
        if not normalized:
            return OSResult(ok=False, message="Nenhuma tecla informada para o atalho.")
        args = {"keys": normalized}
        blocked = self._check_guardrails("press_hotkey", args)
        if blocked is not None:
            return blocked
        try:
            pg = self._get_pyautogui()
            pg.hotkey(*normalized)
            return self._audit_result(
                "press_hotkey",
                args,
                OSResult(
                    ok=True,
                    message=f"Atalho executado: {'+'.join(normalized)}.",
                    data={"keys": normalized},
                ),
            )
        except Exception as exc:
            return self._audit_result("press_hotkey", args, OSResult(ok=False, message=str(exc)))

    @abstractmethod
    def open_app(self, target: str) -> OSResult:
        """Launch an application."""

    @abstractmethod
    def close_app(self, name: str) -> OSResult:
        """Close an application if it is not protected."""

    @abstractmethod
    def list_windows(self) -> OSResult:
        """List open desktop windows."""

    @abstractmethod
    def window_action(self, action: str) -> OSResult:
        """Perform a window management action."""

    @abstractmethod
    def open_folder(self, path: str) -> OSResult:
        """Open a folder in the native file manager."""

    @abstractmethod
    def get_system_info(self) -> OSResult:
        """Return basic system metadata."""


def _sanitize_name(value: str) -> str:
    return value.strip()


def _base_env_with(extra: dict[str, str]) -> dict[str, str]:
    merged = os.environ.copy()
    merged.update(extra)
    return merged


def _collect_system_info(platform_label: str) -> dict[str, object]:
    """Collect OS metadata without spawning platform.uname() subshells."""
    import socket
    import sys

    arch = (
        os.environ.get("PROCESSOR_ARCHITECTURE")
        or os.environ.get("HOSTTYPE")
        or ("64bit" if sys.maxsize > 2**32 else "32bit")
    )
    version = ""
    if hasattr(sys, "getwindowsversion"):
        wv = sys.getwindowsversion()
        version = f"{wv.major}.{wv.minor}.{wv.build}"
    elif hasattr(os, "uname"):
        version = os.uname().release

    return {
        "platform": platform_label,
        "sys_platform": sys.platform,
        "version": version,
        "machine": arch,
        "hostname": socket.gethostname(),
        "cpu_count": os.cpu_count(),
        "python_version": sys.version.split()[0],
    }
