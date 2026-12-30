"""MCP Skill (Fase 5D): integra servidores MCP locais allowlisted com guardrails e modo visitante."""

from __future__ import annotations

from typing import Any

from python.integrations.mcp_client import MCPError, MCPStdioClient, load_mcp_servers
from python.security.guardrails import RISK_SAFE, RISK_SENSITIVE, SecurityViolationError
from python.skills.base import Skill, SkillContext, SkillResult


class MCPSkill(Skill):
    name = "mcp"
    description = "Lista e executa ferramentas de servidores MCP locais autorizados com isolamento de segurança."
    phrases = (
        "servidores mcp",
        "ferramentas mcp",
        "listar mcp",
        "executar mcp",
        "usar mcp",
    )
    risk = RISK_SENSITIVE

    def get_action_info(self, args: dict[str, Any] | None = None) -> tuple[str, str]:
        mode = str((args or {}).get("mode", "list_servers")).strip().lower()
        if mode in {"list_servers", "list_tools"}:
            return ("mcp_list", RISK_SAFE)
        return ("mcp_call_tool", RISK_SENSITIVE)

    def execute(self, args: dict[str, Any], ctx: SkillContext) -> SkillResult:
        if ctx.actor_role == "guest":
            return SkillResult(
                ok=False,
                message="Modo visitante ativo: ferramentas MCP são restritas ao dono.",
                data={"blocked": True, "reason": "guest_mode"},
            )

        if ctx.is_stopped:
            return SkillResult(
                ok=False,
                message="Parada de emergência ativa: chamada MCP bloqueada.",
                data={"blocked": True, "reason": "emergency_stop"},
            )

        enabled, timeout_sec, max_output_chars, servers = load_mcp_servers(ctx.config)
        if not enabled:
            return SkillResult(
                ok=False,
                message=(
                    "O suporte a MCP está desativado. Para ativar, defina 'mcp.enabled': true "
                    "e adicione servidores autorizados em config/default.json."
                ),
                data={"enabled": False},
            )

        mode = str(args.get("mode", "list_servers")).strip().lower()
        audit_logger = ctx.resolve_audit_logger()
        emergency = ctx.resolve_emergency_controller()

        if mode == "list_servers":
            active = [name for name, cfg in servers.items() if cfg.enabled]
            if not active:
                return SkillResult(
                    ok=True,
                    message="Nenhum servidor MCP ativo configurado em config/default.json.",
                    data={"servers": []},
                )
            return SkillResult(
                ok=True,
                message=f"Servidores MCP ativos: {', '.join(active)}.",
                data={"servers": active},
            )

        server_name = str(args.get("server") or "").strip()
        if not server_name or server_name not in servers:
            return SkillResult(
                ok=False,
                message=f"Servidor MCP '{server_name or 'não informado'}' não está na allowlist.",
                data={"blocked": True, "reason": "server_not_allowlisted"},
            )

        server_cfg = servers[server_name]
        if not server_cfg.enabled:
            return SkillResult(
                ok=False,
                message=f"Servidor MCP '{server_name}' está desativado.",
                data={"blocked": True, "reason": "server_disabled"},
            )

        if mode == "list_tools":
            try:
                with MCPStdioClient(
                    server_cfg,
                    timeout_sec=timeout_sec,
                    max_output_chars=max_output_chars,
                    audit_logger=audit_logger,
                    emergency_controller=emergency,
                ) as client:
                    tools = client.list_tools()
            except (MCPError, SecurityViolationError) as exc:
                return SkillResult(ok=False, message=str(exc), data={"server": server_name})
            names = [t["name"] for t in tools]
            msg = (
                f"Ferramentas disponíveis em '{server_name}': {', '.join(names)}."
                if names
                else f"Nenhuma ferramenta autorizada encontrada em '{server_name}'."
            )
            return SkillResult(ok=True, message=msg, data={"server": server_name, "tools": tools})

        if mode == "call":
            tool_name = str(args.get("tool") or "").strip()
            tool_args = args.get("arguments") if isinstance(args.get("arguments"), dict) else {}
            if not tool_name:
                return SkillResult(ok=False, message="Informe o nome da ferramenta MCP para executar.")

            def _run_call() -> dict[str, Any]:
                with MCPStdioClient(
                    server_cfg,
                    timeout_sec=timeout_sec,
                    max_output_chars=max_output_chars,
                    audit_logger=audit_logger,
                    emergency_controller=emergency,
                ) as client:
                    return client.call_tool(tool_name, tool_args)

            try:
                if ctx.guardrails is not None:
                    res = ctx.guardrails.execute(
                        action_name="mcp_call_tool",
                        fn=_run_call,
                        args={"server": server_name, "tool": tool_name},
                        source="mcp_skill",
                    )
                else:
                    res = _run_call()
            except (MCPError, SecurityViolationError) as exc:
                return SkillResult(
                    ok=False,
                    message=str(exc),
                    data={"server": server_name, "tool": tool_name, "blocked": True},
                )

            return SkillResult(
                ok=bool(res.get("ok", False)),
                message=str(res.get("isolated_text") or ""),
                data=res,
            )

        return SkillResult(ok=False, message=f"Modo MCP desconhecido: '{mode}'.")
