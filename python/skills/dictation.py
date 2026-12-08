"""Real-time dictation skill supporting start, pause, resume, and stop commands."""

from __future__ import annotations

from typing import Any

from python.security.guardrails import RISK_SAFE
from python.skills.base import Skill, SkillContext, SkillResult


class DictationSkill(Skill):
    """Manage real-time voice dictation into the focused application."""

    name = "dictation"
    description = "Modo ditado em tempo real: transcreve fala e digita no campo em foco."
    phrases = (
        "modo ditado",
        "comecar ditado",
        "iniciar ditado",
        "pausar ditado",
        "retomar ditado",
        "terminar ditado",
        "parar ditado",
    )
    risk = RISK_SAFE

    def get_action_info(self, args: dict[str, Any] | None = None) -> tuple[str, str]:
        return ("dictation", RISK_SAFE)

    def execute(self, args: dict[str, Any], ctx: SkillContext) -> SkillResult:
        safe_args = args or {}
        action = str(safe_args.get("action") or "start").strip().lower()
        text = str(safe_args.get("text") or "").strip()

        if action == "type_text":
            if not text:
                return SkillResult(ok=False, message="Nenhum texto para digitar.")
            if ctx.os_adapter is None:
                return SkillResult(ok=False, message="Adaptador de SO indisponível para digitação.")
            ok = bool(ctx.os_adapter.type_text(text + " "))
            return SkillResult(
                ok=ok,
                message="Texto digitado." if ok else "Falha ao digitar texto.",
                data={"action": "type_text", "length": len(text)},
            )

        control_map = {
            "start": ("dictation_on", "Modo ditado ativado. Pode falar; diga 'pausar ditado' ou 'terminar ditado'."),
            "pause": ("dictation_pause", "Ditado pausado. Diga 'retomar ditado' ou 'terminar ditado'."),
            "resume": ("dictation_resume", "Ditado retomado."),
            "stop": ("dictation_off", "Modo ditado encerrado."),
        }
        if action in control_map:
            ctrl, msg = control_map[action]
            return SkillResult(ok=True, message=msg, data={"controlAction": ctrl})

        return SkillResult(ok=False, message=f"Ação de ditado desconhecida: '{action}'.")
