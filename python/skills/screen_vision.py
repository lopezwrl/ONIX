"""Skill that delegates visual desktop/browser tasks to ComputerUseAgent."""

from __future__ import annotations

from typing import Any

from python.security.guardrails import RISK_SAFE
from python.skills.base import Skill, SkillContext, SkillResult


class ScreenVisionSkill(Skill):
    """Delegate visual screen understanding and GUI actions to ComputerUseAgent."""

    name = "screen_vision"
    description = "Delega tarefas visuais na tela ao ComputerUseAgent (Gemini Vision)."
    phrases = (
        "olhar a tela",
        "ver a tela",
        "o que tem na tela",
        "clicar na tela",
        "usar visao",
    )
    risk = RISK_SAFE

    def get_action_info(self, args: dict[str, Any] | None = None) -> tuple[str, str]:
        return ("take_screenshot", RISK_SAFE)

    def execute(self, args: dict[str, Any], ctx: SkillContext) -> SkillResult:
        if ctx.computer_use is None:
            return SkillResult(ok=False, message="ComputerUseAgent não disponível no contexto.")

        safe_args = args or {}
        goal = str(
            safe_args.get("goal")
            or safe_args.get("task")
            or safe_args.get("prompt")
            or ""
        ).strip()
        if not goal:
            return SkillResult(ok=False, message="Objetivo visual não informado.")

        mode = str(safe_args.get("mode") or "desktop").strip().lower() or "desktop"
        max_steps = safe_args.get("max_steps")
        kwargs: dict[str, Any] = {"goal": goal, "mode": mode}
        if max_steps is not None:
            kwargs["max_steps"] = int(max_steps)

        res = ctx.computer_use.run(**kwargs)
        return SkillResult(
            ok=bool(res.ok),
            message=str(res.message),
            data={
                "steps_taken": getattr(res, "steps_taken", 0),
                "actions": getattr(res, "actions", []),
                "stopped": bool(getattr(res, "stopped", False)),
            },
        )
