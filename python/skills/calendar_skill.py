"""Agenda skill: consulta, criação e cancelamento de compromissos integrada ao Brain/SQLCipher."""

from __future__ import annotations

from typing import Any

from python.security.guardrails import RISK_SAFE, RISK_SENSITIVE
from python.skills.base import Skill, SkillContext, SkillResult


class CalendarSkill(Skill):
    name = "calendar"
    description = "Consulta, marca e cancela compromissos na agenda local criptografada ou Google Agenda."
    phrases = (
        "minha agenda",
        "proximos compromissos",
        "marcar compromisso",
        "cancelar compromisso",
    )
    risk = RISK_SAFE

    def get_action_info(self, args: dict[str, Any] | None = None) -> tuple[str, str]:
        mode = str((args or {}).get("mode", "upcoming")).strip().lower()
        if mode == "cancel":
            return ("calendar_cancel", RISK_SENSITIVE)
        if mode == "create":
            return ("calendar_create", RISK_SAFE)
        return ("calendar_list", RISK_SAFE)

    def execute(self, args: dict[str, Any], ctx: SkillContext) -> SkillResult:
        if ctx.actor_role == "guest":
            return SkillResult(
                ok=False,
                message="Modo visitante ativo: a agenda é restrita ao dono.",
                data={"blocked": True, "reason": "guest_mode"},
            )

        mode = str(args.get("mode", "upcoming")).strip().lower()
        title = str(args.get("title", "")).strip()
        date_text = str(args.get("date_text") or args.get("dateText") or "").strip()
        time_text = str(args.get("time_text") or args.get("timeText") or "").strip()
        query = str(args.get("query", "")).strip()

        if mode == "create":
            if not title:
                return SkillResult(ok=False, message="Informe o título do compromisso para agendar.")
            command_text = f"marcar compromisso {title} {date_text} {time_text}".strip()
        elif mode == "cancel":
            if not (title or query):
                return SkillResult(ok=False, message="Informe qual compromisso deseja cancelar.")
            command_text = f"cancelar compromisso {title or query}".strip()
        elif mode == "list":
            command_text = "minha agenda de hoje"
        else:
            command_text = f"próximos compromissos {query}".strip()

        if ctx.brain_client is None:
            return SkillResult(
                ok=False,
                message="Cérebro local indisponível para acessar a agenda criptografada.",
                data={"mode": mode},
            )

        resp = ctx.brain_client.request(
            {
                "type": "command",
                "text": command_text,
                "confidence": 1.0,
                "speakerVerified": True,
                "actorRole": ctx.actor_role,
            }
        )
        ok = resp.get("status") in {"ok", "needs_confirmation"}
        return SkillResult(
            ok=ok,
            message=str(resp.get("reply", "")),
            data={"brain_response": resp, "mode": mode},
        )
