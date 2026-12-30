"""Lightweight MCP (Model Context Protocol) JSON-RPC 2.0 client over stdio.

Follows the official MCP stdio transport specification (newline-delimited JSON-RPC 2.0)
with zero external dependencies, strict server/tool allowlisting, minimal sanitized
subprocess environment, prompt-injection isolation, audit logging, and emergency stop.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import threading
from dataclasses import dataclass
from typing import Any

from python.security.guardrails import (
    AuditLogger,
    EmergencyStopController,
    SecurityViolationError,
    redact_secrets,
    sanitize_untrusted_text,
)

MCP_PROTOCOL_VERSION = "2024-11-05"

_SENSITIVE_ENV_RE = re.compile(r"(KEY|TOKEN|SECRET|PASSWORD|PASSWD|PIN|AUTH|CREDENTIAL)", re.IGNORECASE)
_SAFE_BASE_ENV_KEYS: tuple[str, ...] = (
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "COMSPEC",
    "WINDIR",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "LANG",
    "LC_ALL",
    "PYTHONIOENCODING",
    "PYTHONUTF8",
)


class MCPError(RuntimeError):
    """Raised when an MCP server fails, times out, or violates policy."""


@dataclass(frozen=True)
class MCPServerConfig:
    """Allowlisted stdio MCP server configuration."""

    name: str
    command: str
    args: tuple[str, ...] = ()
    enabled: bool = True
    allowed_tools: tuple[str, ...] = ()
    env_allowlist: tuple[str, ...] = ()
    cwd: str | None = None

    @classmethod
    def from_dict(cls, name: str, raw: dict[str, Any]) -> MCPServerConfig:
        if not isinstance(raw, dict):
            raise MCPError(f"Configuração inválida para servidor MCP '{name}'.")
        command = str(raw.get("command") or "").strip()
        if not command:
            raise MCPError(f"Servidor MCP '{name}' sem comando configurado.")
        args = tuple(str(a) for a in (raw.get("args") or ()))
        allowed_tools = tuple(str(t).strip() for t in (raw.get("allowed_tools") or ()) if str(t).strip())
        env_allowlist = tuple(str(k).strip() for k in (raw.get("env_allowlist") or ()) if str(k).strip())
        cwd = str(raw.get("cwd")).strip() if raw.get("cwd") else None
        return cls(
            name=name,
            command=command,
            args=args,
            enabled=bool(raw.get("enabled", True)),
            allowed_tools=allowed_tools,
            env_allowlist=env_allowlist,
            cwd=cwd,
        )


def build_minimal_mcp_env(env_allowlist: tuple[str, ...] = ()) -> dict[str, str]:
    """Return a minimal subprocess environment without leaking parent secrets."""
    env: dict[str, str] = {}
    for key in _SAFE_BASE_ENV_KEYS:
        val = os.environ.get(key)
        if val is not None:
            env[key] = val
    env.setdefault("PYTHONUTF8", "1")
    for key in env_allowlist:
        if not key or _SENSITIVE_ENV_RE.search(key):
            continue
        val = os.environ.get(key)
        if val is not None:
            env[key] = val
    return env


class MCPStdioClient:
    """Short-lived, allowlisted JSON-RPC 2.0 client for a single local MCP stdio server."""

    def __init__(
        self,
        server_config: MCPServerConfig,
        *,
        timeout_sec: float = 15.0,
        max_output_chars: int = 4000,
        audit_logger: AuditLogger | None = None,
        emergency_controller: EmergencyStopController | None = None,
    ) -> None:
        self.server_config = server_config
        self.timeout_sec = max(1.0, float(timeout_sec))
        self.max_output_chars = max(200, int(max_output_chars))
        self.audit_logger = audit_logger
        self.emergency_controller = emergency_controller

        self._proc: subprocess.Popen[str] | None = None
        self._lock = threading.Lock()
        self._next_id = 1
        self._initialized = False

    def _ensure_not_stopped(self) -> None:
        if self.emergency_controller is not None and self.emergency_controller.is_stopped:
            raise SecurityViolationError("Parada de emergência ativa: chamada MCP cancelada.")

    def _on_emergency_stop(self) -> None:
        self.close()

    def start(self) -> dict[str, Any]:
        """Spawn the allowlisted stdio server (shell=False) and perform MCP initialize."""
        self._ensure_not_stopped()
        if not self.server_config.enabled:
            raise MCPError(f"Servidor MCP '{self.server_config.name}' está desativado.")

        if self.emergency_controller is not None:
            self.emergency_controller.register_callback(self._on_emergency_stop)

        cmd = [self.server_config.command, *self.server_config.args]
        env = build_minimal_mcp_env(self.server_config.env_allowlist)
        try:
            self._proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                shell=False,
                env=env,
                cwd=self.server_config.cwd,
                bufsize=1,
            )
        except OSError as exc:
            self.close()
            raise MCPError(f"Não foi possível iniciar o servidor MCP '{self.server_config.name}': {exc}") from exc

        init_result = self._request(
            "initialize",
            {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "onix-assistant", "version": "1.0.0"},
            },
        )
        self._notify("notifications/initialized", {})
        self._initialized = True
        return init_result

    def close(self) -> None:
        """Terminate the MCP subprocess cleanly."""
        if self.emergency_controller is not None:
            self.emergency_controller.unregister_callback(self._on_emergency_stop)
        proc = self._proc
        self._proc = None
        self._initialized = False
        if proc is None:
            return
        try:
            if proc.stdin:
                proc.stdin.close()
        except OSError:
            pass
        if proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=2.0)
            except Exception:
                try:
                    proc.kill()
                except OSError:
                    pass
        for stream in (proc.stdout, proc.stderr):
            if stream:
                try:
                    stream.close()
                except OSError:
                    pass

    def __enter__(self) -> MCPStdioClient:
        self.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def _write_json(self, payload: dict[str, Any]) -> None:
        if self._proc is None or self._proc.stdin is None:
            raise MCPError("Servidor MCP não está em execução.")
        line = json.dumps(payload, ensure_ascii=False) + "\n"
        try:
            self._proc.stdin.write(line)
            self._proc.stdin.flush()
        except OSError as exc:
            raise MCPError(f"Falha ao enviar mensagem ao servidor MCP: {exc}") from exc

    def _read_response(self, expected_id: int) -> dict[str, Any]:
        if self._proc is None or self._proc.stdout is None:
            raise MCPError("Servidor MCP não está em execução.")

        result_holder: dict[str, Any] = {}
        error_holder: list[BaseException] = []

        def _reader() -> None:
            assert self._proc is not None and self._proc.stdout is not None
            try:
                while True:
                    raw_line = self._proc.stdout.readline()
                    if not raw_line:
                        error_holder.append(MCPError("Servidor MCP encerrou a conexão sem responder."))
                        return
                    raw_line = raw_line.strip()
                    if not raw_line:
                        continue
                    try:
                        msg = json.loads(raw_line)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(msg, dict) and msg.get("id") == expected_id:
                        result_holder["msg"] = msg
                        return
            except Exception as exc:  # pragma: no cover
                error_holder.append(exc)

        thread = threading.Thread(target=_reader, daemon=True)
        thread.start()
        thread.join(timeout=self.timeout_sec)

        if thread.is_alive():
            self.close()
            raise MCPError(
                f"Tempo esgotado ({self.timeout_sec:.0f}s) aguardando resposta do servidor MCP '{self.server_config.name}'."
            )
        if error_holder:
            raise error_holder[0]

        msg = result_holder.get("msg") or {}
        if "error" in msg and msg["error"] is not None:
            err = msg["error"]
            err_msg = err.get("message", str(err)) if isinstance(err, dict) else str(err)
            raise MCPError(f"Erro MCP: {err_msg}")
        return msg.get("result") if isinstance(msg.get("result"), dict) else {"value": msg.get("result")}

    def _notify(self, method: str, params: dict[str, Any]) -> None:
        self._write_json({"jsonrpc": "2.0", "method": method, "params": params})

    def _request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        self._ensure_not_stopped()
        with self._lock:
            req_id = self._next_id
            self._next_id += 1
            self._write_json({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
            return self._read_response(req_id)

    def list_tools(self) -> list[dict[str, Any]]:
        """List tools exposed by this server, filtered by allowed_tools if configured."""
        if not self._initialized:
            self.start()
        result = self._request("tools/list", {})
        raw_tools = result.get("tools") if isinstance(result, dict) else []
        tools: list[dict[str, Any]] = []
        allowed = set(self.server_config.allowed_tools)
        for item in raw_tools if isinstance(raw_tools, list) else []:
            if not isinstance(item, dict):
                continue
            name = str(item.get("name") or "").strip()
            if not name:
                continue
            if allowed and name not in allowed:
                continue
            tools.append(
                {
                    "name": name,
                    "description": redact_secrets(str(item.get("description") or "").strip())[:240],
                    "inputSchema": item.get("inputSchema") if isinstance(item.get("inputSchema"), dict) else {},
                }
            )
        if self.audit_logger is not None:
            self.audit_logger.log(
                action="mcp_list_tools",
                risk="safe",
                status="ok",
                args={"server": self.server_config.name, "count": len(tools)},
                source="mcp_client",
            )
        return tools

    def call_tool(self, tool_name: str, arguments: dict[str, Any] | None = None) -> dict[str, Any]:
        """Invoke an allowlisted MCP tool and isolate its output against prompt injection."""
        clean_tool = str(tool_name or "").strip()
        if not clean_tool:
            raise MCPError("Nome da ferramenta MCP não informado.")
        if self.server_config.allowed_tools and clean_tool not in self.server_config.allowed_tools:
            if self.audit_logger is not None:
                self.audit_logger.log(
                    action="mcp_call_tool",
                    risk="sensitive",
                    status="blocked",
                    args={"server": self.server_config.name, "tool": clean_tool},
                    reason="Ferramenta não está na allowlist do servidor MCP.",
                    source="mcp_client",
                )
            raise SecurityViolationError(
                f"Ferramenta MCP '{clean_tool}' não está autorizada na allowlist de '{self.server_config.name}'."
            )

        if not self._initialized:
            self.start()

        safe_args = arguments if isinstance(arguments, dict) else {}
        result = self._request("tools/call", {"name": clean_tool, "arguments": safe_args})
        is_error = bool(result.get("isError", False)) if isinstance(result, dict) else False

        text_parts: list[str] = []
        content = result.get("content") if isinstance(result, dict) else None
        if isinstance(content, list):
            for block in content:
                if isinstance(block, dict) and block.get("type") == "text":
                    text_parts.append(str(block.get("text") or ""))
                elif isinstance(block, dict):
                    text_parts.append(json.dumps(block, ensure_ascii=False))
        elif content is not None:
            text_parts.append(str(content))
        else:
            text_parts.append(json.dumps(result, ensure_ascii=False))

        raw_text = "\n".join(p for p in text_parts if p).strip()
        redacted = redact_secrets(raw_text)[: self.max_output_chars]
        isolated = sanitize_untrusted_text(redacted, max_chars=self.max_output_chars)

        if self.audit_logger is not None:
            self.audit_logger.log(
                action="mcp_call_tool",
                risk="sensitive",
                status="error" if is_error else "ok",
                args={"server": self.server_config.name, "tool": clean_tool},
                source="mcp_client",
            )
        return {
            "ok": not is_error,
            "server": self.server_config.name,
            "tool": clean_tool,
            "is_error": is_error,
            "isolated_text": isolated,
        }


def load_mcp_servers(config: dict[str, Any] | None) -> tuple[bool, float, int, dict[str, MCPServerConfig]]:
    """Parse the 'mcp' section from config/default.json."""
    mcp_cfg = (config or {}).get("mcp") or {}
    enabled = bool(mcp_cfg.get("enabled", False))
    timeout_sec = float(mcp_cfg.get("timeout_sec", 15.0))
    max_output_chars = int(mcp_cfg.get("max_output_chars", 4000))
    raw_servers = mcp_cfg.get("servers") or {}
    servers: dict[str, MCPServerConfig] = {}
    if isinstance(raw_servers, dict):
        for name, srv in raw_servers.items():
            clean_name = str(name or "").strip()
            if not clean_name or not isinstance(srv, dict):
                continue
            if str(srv.get("command") or "").strip():
                servers[clean_name] = MCPServerConfig.from_dict(clean_name, srv)
    return enabled, timeout_sec, max_output_chars, servers
