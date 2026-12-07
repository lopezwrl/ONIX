"""Skill for reporting current time/date and system summary via OSAdapter."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from python.security.guardrails import RISK_SAFE
from python.skills.base import Skill, SkillContext, SkillResult


class SystemInfoSkill(Skill):
    """Return local date/time and basic OS information via OSAdapter."""

    name = "system_info"
    description = "Informa hora/data atual e resumo do sistema operacional via OSAdapter."
    phrases = (
        "que horas sao",
        "hora atual",
        "que dia e hoje",
        "data atual",
        "info do sistema",
        "resumo do sistema",
    )
    risk = RISK_SAFE

    def get_action_info(self, args: dict[str, Any] | None = None) -> tuple[str, str]:
        kind = str((args or {}).get("kind") or (args or {}).get("action") or "all").strip().lower()
        if kind in {"time", "hora", "date", "data", "datetime", "hora_data"}:
            return ("clock", RISK_SAFE)
        return ("get_system_info", RISK_SAFE)

    def execute(self, args: dict[str, Any], ctx: SkillContext) -> SkillResult:
        safe_args = args or {}
        kind = str(safe_args.get("kind") or safe_args.get("action") or "all").strip().lower()
        now = datetime.now()
        time_str = now.strftime("%H:%M")
        date_str = now.strftime("%d/%m/%Y")

        if kind in {"time", "hora"}:
            return SkillResult(
                ok=True,
                message=f"Agora são {time_str}.",
                data={"time": time_str, "date": date_str},
            )

        if kind in {"date", "data"}:
            return SkillResult(
                ok=True,
                message=f"Hoje é {date_str}.",
                data={"time": time_str, "date": date_str},
            )

        if kind in {"datetime", "hora_data"}:
            return SkillResult(
                ok=True,
                message=f"Hoje é {date_str} e agora são {time_str}.",
                data={"time": time_str, "date": date_str},
            )

        if ctx.os_adapter is None:
            return SkillResult(ok=False, message="OSAdapter não disponível para consultar o sistema.")

        sys_res = ctx.os_adapter.get_system_info()
        if not sys_res.ok:
            return SkillResult(ok=False, message=str(sys_res.message), data=sys_res.data)

        sys_data = dict(sys_res.data or {})
        sys_data["time"] = time_str
        sys_data["date"] = date_str
        return SkillResult(
            ok=True,
            message=f"{sys_res.message} ({date_str} {time_str})",
            data=sys_data,
        )
