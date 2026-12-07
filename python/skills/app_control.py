"""Skill for opening/closing applications and folders via OSAdapter."""

from __future__ import annotations

from typing import Any

from python.security.guardrails import RISK_SAFE, RISK_SENSITIVE
from python.skills.base import Skill, SkillContext, SkillResult

_CLOSE_ACTIONS: frozenset[str] = frozenset({"close", "fechar", "close_app"})
_FOLDER_ACTIONS: frozenset[str] = frozenset({"open_folder", "folder", "pasta", "abrir_pasta"})


class AppControlSkill(Skill):
    """Open or close desktop applications and open local folders."""

    name = "app_control"
    description = "Abre ou fecha aplicativos e pastas locais usando o adaptador do sistema."
    phrases = (
        "abrir aplicativo",
        "abrir app",
        "abrir programa",
        "fechar aplicativo",
        "fechar app",
        "abrir pasta",
    )
    risk = RISK_SAFE

    def _resolve_action_and_target(self, args: dict[str, Any]) -> tuple[str, str]:
        raw_action = str(args.get("action") or "").strip().lower()
        target = str(
            args.get("target")
            or args.get("app")
            or args.get("name")
            or args.get("folder")
            or args.get("path")
            or ""
        ).strip()

        if raw_action in _CLOSE_ACTIONS:
            return "close", target
        if raw_action in _FOLDER_ACTIONS or (
            not raw_action and ("folder" in args or "path" in args) and "target" not in args
        ):
            return "open_folder", target
        return "open", target

    def get_action_info(self, args: dict[str, Any] | None = None) -> tuple[str, str]:
        action, _ = self._resolve_action_and_target(args or {})
        if action == "close":
            return ("close_app", RISK_SENSITIVE)
        if action == "open_folder":
            return ("open_folder", RISK_SAFE)
        return ("open_app", RISK_SAFE)

    def execute(self, args: dict[str, Any], ctx: SkillContext) -> SkillResult:
        if ctx.os_adapter is None:
            return SkillResult(ok=False, message="OSAdapter não disponível no contexto.")

        action, target = self._resolve_action_and_target(args or {})
        if not target:
            return SkillResult(ok=False, message="Aplicativo ou pasta não informado.")

        if action == "close":
            res = ctx.os_adapter.close_app(target)
        elif action == "open_folder":
            res = ctx.os_adapter.open_folder(target)
        else:
            res = ctx.os_adapter.open_app(target)

        return SkillResult(ok=bool(res.ok), message=str(res.message), data=res.data)
