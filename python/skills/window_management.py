"""Skill for desktop window management via OSAdapter."""

from __future__ import annotations

from typing import Any

from python.security.guardrails import RISK_SAFE
from python.skills.base import Skill, SkillContext, SkillResult

_WINDOW_ACTION_ALIASES: dict[str, str] = {
    "minimize": "minimize",
    "minimizar": "minimize",
    "maximize": "maximize",
    "maximizar": "maximize",
    "restore": "restore",
    "restaurar": "restore",
    "switch": "switch",
    "alternar": "switch",
    "trocar": "switch",
    "desktop": "desktop",
    "area de trabalho": "desktop",
    "área de trabalho": "desktop",
    "close": "close_window",
    "close_window": "close_window",
    "fechar": "close_window",
    "fechar_janela": "close_window",
    "list": "list",
    "listar": "list",
}


class WindowManagementSkill(Skill):
    """Minimize, maximize, restore, switch, show desktop, list, or close windows."""

    name = "window_management"
    description = "Gerencia janelas do sistema: minimizar, maximizar, restaurar, alternar, desktop e fechar."
    phrases = (
        "minimizar janela",
        "maximizar janela",
        "restaurar janela",
        "alternar janela",
        "mostrar area de trabalho",
        "fechar janela",
        "listar janelas",
    )
    risk = RISK_SAFE

    def get_action_info(self, args: dict[str, Any] | None = None) -> tuple[str, str]:
        raw = str((args or {}).get("action") or "list").strip().lower()
        normalized = _WINDOW_ACTION_ALIASES.get(raw, raw)
        if normalized == "list":
            return ("list_windows", RISK_SAFE)
        return ("window_action", RISK_SAFE)

    def execute(self, args: dict[str, Any], ctx: SkillContext) -> SkillResult:
        if ctx.os_adapter is None:
            return SkillResult(ok=False, message="OSAdapter não disponível no contexto.")

        raw_action = str((args or {}).get("action") or "list").strip().lower()
        action = _WINDOW_ACTION_ALIASES.get(raw_action, raw_action)

        if action == "list":
            res = ctx.os_adapter.list_windows()
        else:
            res = ctx.os_adapter.window_action(action)

        return SkillResult(ok=bool(res.ok), message=str(res.message), data=res.data)
