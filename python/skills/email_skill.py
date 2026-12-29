"""E-mail skill: leitura, busca, rascunho e envio protegido por guardrails e bloqueio de visitante."""

from __future__ import annotations

from typing import Any

from python.security.guardrails import RISK_SAFE, RISK_SENSITIVE, sanitize_untrusted_text
from python.skills.base import Skill, SkillContext, SkillResult


class EmailSkill(Skill):
    name = "email"
    description = "Lê, busca, cria rascunho e envia e-mails via cérebro OAuth com proteção contra prompt injection."
    phrases = (
        "meus emails",
        "ler emails",
        "buscar email",
        "escrever email",
        "enviar email",
    )
    risk = RISK_SAFE

    def get_action_info(self, args: dict[str, Any] | None = None) -> tuple[str, str]:
        mode = str((args or {}).get("mode", "read")).strip().lower()
        if mode == "send":
            return ("send_email", RISK_SENSITIVE)
        if mode == "compose":
            return ("email_compose", RISK_SAFE)
        return ("email_read", RISK_SAFE)

    def execute(self, args: dict[str, Any], ctx: SkillContext) -> SkillResult:
        if ctx.actor_role == "guest":
            return SkillResult(
                ok=False,
                message="Modo visitante ativo: o acesso a e-mails é restrito ao dono.",
                data={"blocked": True, "reason": "guest_mode"},
            )

        mode = str(args.get("mode", "read")).strip().lower()
        query = str(args.get("query", "")).strip()
        to = str(args.get("to", "")).strip()
        subject = str(args.get("subject", "")).strip()
        body = str(args.get("body", "")).strip()

        if mode == "send":
            if not (to and subject and body):
                return SkillResult(ok=False, message="Informe destinatário, assunto e texto para enviar o e-mail.")
            command_text = f"enviar email para {to} assunto {subject}: {body}"
        elif mode == "compose":
            if not (subject and body):
                return SkillResult(ok=False, message="Informe assunto e conteúdo para o rascunho de e-mail.")
            command_text = f"escrever email para {to} assunto {subject}: {body}".strip()
        elif mode == "search":
            command_text = f"buscar email sobre {query}".strip()
        else:
            command_text = "quais emails eu recebi"

        if ctx.brain_client is None:
            return SkillResult(
                ok=False,
                message="Cérebro local indisponível para acessar a conta de e-mail.",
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
        raw_reply = str(resp.get("reply", ""))
        safe_reply = (
            sanitize_untrusted_text(raw_reply, max_chars=1200, wrap_as_data=False)
            if mode in {"read", "search"}
            else raw_reply
        )
        ok = resp.get("status") in {"ok", "needs_confirmation", "needs_pin"}
        return SkillResult(
            ok=ok,
            message=safe_reply,
            data={"brain_response": resp, "mode": mode},
        )
