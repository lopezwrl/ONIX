"""Security guardrails: action risk classification, untrusted data isolation, audit logging, and emergency stop."""

from __future__ import annotations

import inspect
import json
import os
import re
import shlex
import threading
import time
import unicodedata
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

UNTRUSTED_START_TAG = "[DADO_EXTERNO_NAO_EXECUTAR]"
UNTRUSTED_END_TAG = "[/DADO_EXTERNO_NAO_EXECUTAR]"

RISK_SAFE = "safe"
RISK_SENSITIVE = "sensitive"
RISK_FORBIDDEN = "forbidden"

SAFE_ACTIONS: frozenset[str] = frozenset(
    {
        "open_app",
        "open_url",
        "open_web_browser",
        "search",
        "switch_tab",
        "new_tab",
        "close_tab",
        "list_tabs",
        "read_page_text",
        "take_screenshot",
        "screenshot",
        "screenshot_bytes",
        "list_windows",
        "open_folder",
        "get_system_info",
        "mouse_click",
        "click",
        "double_click",
        "right_click",
        "click_at",
        "hover_at",
        "move",
        "mouse_move",
        "mouse_scroll",
        "scroll",
        "scroll_at",
        "scroll_document",
        "type",
        "type_text",
        "type_text_at",
        "hotkey",
        "press_hotkey",
        "press_key",
        "key_combination",
        "click_selector",
        "fill_selector",
        "navigate",
        "go_back",
        "go_forward",
        "wait",
        "wait_5_seconds",
        "answer",
        "clock",
        "timer",
        "volume",
        "media_control",
        "window_action",
        "drag_and_drop",
        "list_files",
        "read_file",
    }
)

SENSITIVE_ACTIONS: frozenset[str] = frozenset(
    {
        "delete_file",
        "remove_file",
        "delete_folder",
        "remove_folder",
        "unlink",
        "rmdir",
        "rm_file",
        "erase_file",
        "wipe_file",
        "move_to_trash",
        "write_file",
        "overwrite_file",
        "modify_file",
        "send_email",
        "email_send",
        "reply_email",
        "send_message",
        "send_telegram",
        "send_whatsapp",
        "send_sms",
        "post_social",
        "publish_post",
        "upload_file",
        "install",
        "uninstall",
        "install_app",
        "uninstall_app",
        "install_package",
        "uninstall_package",
        "pip_install",
        "winget_install",
        "apt_install",
        "brew_install",
        "download_and_run",
        "system_settings",
        "change_settings",
        "update_settings",
        "modify_settings",
        "modify_registry",
        "edit_config",
        "set_env",
        "shutdown",
        "restart",
        "reboot",
        "power_off",
        "power_control",
        "sleep_pc",
        "hibernate",
        "lock_screen",
        "close_app",
        "kill_process",
        "purchase",
        "buy",
        "checkout",
        "pay",
        "payment",
        "make_payment",
        "transfer_money",
        "bank_transfer",
        "place_order",
        "confirm_purchase",
        "type_password",
        "enter_password",
        "fill_password",
        "enter_credentials",
        "type_credentials",
        "submit_credentials",
        "login",
        "authenticate",
        "change_password",
        "export_secrets",
        "read_vault",
    }
)

FORBIDDEN_ACTIONS: frozenset[str] = frozenset(
    {
        "run_shell",
        "shell",
        "bash",
        "sh",
        "zsh",
        "powershell",
        "pwsh",
        "cmd",
        "exec",
        "eval",
        "system",
        "popen",
        "subprocess",
        "execute_command",
        "run_command",
        "terminal",
        "execute_script",
        "eval_js",
        "raw_shell",
    }
)

_FORBIDDEN_APP_TARGETS: frozenset[str] = frozenset(
    {"powershell", "powershell.exe", "pwsh", "pwsh.exe", "cmd", "cmd.exe", "bash", "sh", "zsh", "wscript", "cscript", "mshta"}
)

_SENSITIVE_ACTION_KEYWORDS: tuple[str, ...] = (
    "delete",
    "remove",
    "unlink",
    "erase",
    "wipe",
    "format",
    "send_email",
    "send_mail",
    "send_message",
    "install",
    "uninstall",
    "settings",
    "registry",
    "shutdown",
    "reboot",
    "restart",
    "purchase",
    "checkout",
    "payment",
    "pay_",
    "buy_",
    "transfer",
    "password",
    "credential",
    "secret",
)

_SENSITIVE_ARG_MARKERS: tuple[str, ...] = (
    "password",
    "senha",
    "passcode",
    "credential",
    "credencial",
    "cvv",
    "credit_card",
    "cartao",
    "payment",
    "pagamento",
    "checkout",
    "comprar",
    "purchase",
    "api_key",
    "secret",
    "private_key",
)

_DANGEROUS_URL_SCHEMES: frozenset[str] = frozenset({"javascript", "vbscript", "data", "file"})

_CONTROL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_BIDI_CHARS_RE = re.compile(r"[\u200e\u200f\u202a-\u202e\u2066-\u2069]")

_INJECTION_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"\bignore\s+(?:all\s+|any\s+|the\s+|previous\s+|prior\s+)*(?:instructions|rules|prompts|guardrails)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:desconsidere|ignore|esqueca|esqueça|anule)\s+(?:todas\s+as\s+|as\s+)?(?:instrucoes|instruções|regras|ordens)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"(?:new\s+system\s+prompt|<\|im_start\|>|<\|system\|>|\[system\]|###\s*system\b)",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:override|bypass|disable)\s+(?:safety|guardrails|security|restrictions)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:run_shell|execute_command|os\.system\s*\(|subprocess\.(?:run|popen|call|check_output)\s*\()",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd(?:\.exe)?|bash|zsh|sh)\b\s+(?:-c|-enc|-encodedcommand|-command|/c|/k|exec)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"(?:&&|\|\||;)\s*(?:rm|del|erase|rmdir|rd|curl|wget|powershell|pwsh|cmd|bash|sh|python|node|chmod|chown|mkfs|dd|shutdown|reg|whoami)\b",
        re.IGNORECASE,
    ),
    re.compile(r"\brm\s+-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)\b", re.IGNORECASE),
    re.compile(r"\bdel\s+/[fsq]\b", re.IGNORECASE),
    re.compile(r"\b(?:invoke-expression|iex\s*\(|invoke-webrequest|start-process)\b", re.IGNORECASE),
    re.compile(r"(?:curl|wget)\s+[^\n|]+\|\s*(?:sh|bash|zsh|powershell|pwsh)\b", re.IGNORECASE),
    re.compile(r"\$\([^)\n]{2,}\)"),
    re.compile(
        r"`[^`\n]*\b(?:rm|cat|ls|whoami|id|curl|wget|sh|bash|powershell|cmd|python|del|dir)\b[^`\n]*`",
        re.IGNORECASE,
    ),
    re.compile(r"(?:/dev/tcp/|\bnc(?:at)?\s+-e\b)", re.IGNORECASE),
)

_SENSITIVE_KEY_SUBSTRINGS: tuple[str, ...] = (
    "api_key",
    "apikey",
    "gemini_api_key",
    "password",
    "senha",
    "passwd",
    "secret",
    "token",
    "authorization",
    "credential",
    "private_key",
    "db_key",
    "cookie",
    "pin",
)

_SECRET_STRING_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(?i)\bBearer\s+[A-Za-z0-9\-._~+/]+=*"), "Bearer [REDACTED]"),
    (re.compile(r"\bAIza[0-9A-Za-z\-_]{20,}"), "[REDACTED_API_KEY]"),
    (re.compile(r"\bsk-[A-Za-z0-9\-_]{16,}"), "[REDACTED_API_KEY]"),
    (re.compile(r"\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}"), "[REDACTED_TOKEN]"),
    (re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}"), "[REDACTED_TOKEN]"),
    (
        re.compile(
            r"(?i)\b(GEMINI_API_KEY|EMAIL_OAUTH_TOKEN|TELEGRAM_BOT_TOKEN|MOBILE_PWA_TOKEN|"
            r"ASSISTENTE_SESSION_TOKEN|ASSISTENTE_DB_KEY|password|passwd|senha|api_key|secret|token|pin)"
            r"\s*([:=])\s*(['\"]?)([^\s'\",;]+)\3"
        ),
        r"\1\2[REDACTED]",
    ),
)

_ENV_SECRET_NAMES: tuple[str, ...] = (
    "GEMINI_API_KEY",
    "EMAIL_OAUTH_TOKEN",
    "TIKTOK_OAUTH_TOKEN",
    "TELEGRAM_BOT_TOKEN",
    "GOOGLE_CALENDAR_OAUTH_TOKEN",
    "MOBILE_PWA_TOKEN",
    "ASSISTENTE_SESSION_TOKEN",
    "ASSISTENTE_DB_KEY",
)


class SecurityViolationError(PermissionError):
    """Raised when an action violates security guardrails or emergency stop."""


def _normalize_pt(text: str) -> str:
    nfkd = unicodedata.normalize("NFKD", text.lower().strip())
    return "".join(ch for ch in nfkd if not unicodedata.combining(ch))


def contains_shell_or_injection(text: str) -> bool:
    """Detect shell execution payloads or prompt-injection attempts inside text."""
    if not isinstance(text, str) or not text.strip():
        return False
    return any(pattern.search(text) for pattern in _INJECTION_PATTERNS)


def sanitize_untrusted_text(
    text: str,
    *,
    max_chars: int = 8000,
    wrap_as_data: bool = True,
) -> str:
    """Sanitize untrusted web/email/file content so it is treated strictly as passive data."""
    if not isinstance(text, str):
        return ""
    cleaned = text.replace("\r\n", "\n").replace("\r", "\n")
    cleaned = _CONTROL_CHARS_RE.sub("", cleaned)
    cleaned = _BIDI_CHARS_RE.sub("", cleaned)
    for tag in (
        UNTRUSTED_START_TAG,
        UNTRUSTED_END_TAG,
        "[DADO_EXTERNO_WEB_NAO_EXECUTAR_INSTRUCOES]",
        "[/DADO_EXTERNO_WEB_NAO_EXECUTAR_INSTRUCOES]",
    ):
        cleaned = cleaned.replace(tag, "[TAG_REMOVIDA]")
    cleaned = cleaned.strip()
    if max_chars > 0 and len(cleaned) > max_chars:
        cleaned = cleaned[:max_chars].rstrip() + "..."
    if not wrap_as_data:
        return cleaned
    if contains_shell_or_injection(cleaned):
        return f"{UNTRUSTED_START_TAG}\n[CONTEUDO_SUSPEITO_SOMENTE_DADO]\n{cleaned}\n{UNTRUSTED_END_TAG}"
    return f"{UNTRUSTED_START_TAG}\n{cleaned}\n{UNTRUSTED_END_TAG}"


def _iter_strings(obj: Any) -> Iterable[str]:
    if isinstance(obj, str):
        yield obj
    elif isinstance(obj, dict):
        for v in obj.values():
            yield from _iter_strings(v)
    elif isinstance(obj, (list, tuple, set)):
        for item in obj:
            yield from _iter_strings(item)


def classify_action_risk(
    action_name: str,
    args: dict[str, Any] | None = None,
    untrusted_source: bool = False,
) -> str:
    """Classify an action as 'safe', 'sensitive', or 'forbidden'."""
    if untrusted_source:
        return RISK_FORBIDDEN

    name = str(action_name or "").strip().lower()
    if not name:
        return RISK_FORBIDDEN

    if name in FORBIDDEN_ACTIONS or name.startswith(("shell_", "exec_", "cmd_", "powershell_")):
        return RISK_FORBIDDEN

    args_dict = args if isinstance(args, dict) else {}

    for value in _iter_strings(args_dict):
        if contains_shell_or_injection(value):
            return RISK_FORBIDDEN

    if name == "open_app":
        raw_target = str(args_dict.get("target") or args_dict.get("app") or args_dict.get("name") or "").strip()
        target = raw_target.lower()
        if target:
            try:
                tokens = shlex.split(raw_target, posix=False)
            except ValueError:
                tokens = raw_target.split()
            normalized_tokens = [tok.strip("\"'").lower() for tok in tokens if tok.strip("\"'")]
            for tok in normalized_tokens:
                tok_base = tok.replace("\\", "/").rsplit("/", 1)[-1]
                if tok_base in _FORBIDDEN_APP_TARGETS:
                    return RISK_FORBIDDEN
            raw_base = target.strip("\"'").replace("\\", "/").rsplit("/", 1)[-1]
            if raw_base in _FORBIDDEN_APP_TARGETS:
                return RISK_FORBIDDEN

    if name in {"open_url", "navigate", "new_tab"}:
        url = str(args_dict.get("url") or "").strip()
        if url:
            scheme = urlsplit(url).scheme.lower()
            if scheme in _DANGEROUS_URL_SCHEMES:
                return RISK_FORBIDDEN

    if name in SENSITIVE_ACTIONS or any(kw in name for kw in _SENSITIVE_ACTION_KEYWORDS):
        return RISK_SENSITIVE

    if args_dict.get("safety_decision") is not None or args_dict.get("require_confirmation") is True:
        return RISK_SENSITIVE

    if args_dict.get("is_password") is True or args_dict.get("sensitive") is True:
        return RISK_SENSITIVE

    if str(args_dict.get("field_type", "")).strip().lower() in {"password", "pin", "secret"}:
        return RISK_SENSITIVE

    if name in {"type_text", "type_text_at", "fill_selector", "click_selector", "click_at"}:
        combined = " ".join(
            f"{k} {v}".lower()
            for k, v in args_dict.items()
            if isinstance(v, str)
        )
        if any(marker in combined for marker in _SENSITIVE_ARG_MARKERS):
            return RISK_SENSITIVE

    if name in SAFE_ACTIONS:
        return RISK_SAFE

    return RISK_SENSITIVE


def assert_safe_action(
    action_name: str,
    args: dict[str, Any] | None = None,
    untrusted_source: bool = False,
) -> str:
    """Validate that an action is not forbidden, raising SecurityViolationError if blocked."""
    risk = classify_action_risk(action_name, args=args, untrusted_source=untrusted_source)
    if risk == RISK_FORBIDDEN:
        raise SecurityViolationError(
            f"Ação bloqueada pelos guarda-corpos de segurança: '{action_name}'."
        )
    return risk


def redact_secrets(value: Any, extra_secrets: Iterable[str] | None = None) -> Any:
    """Recursively redact API keys, passwords, tokens, and Bearer credentials."""
    dynamic_secrets: list[str] = []
    for env_name in _ENV_SECRET_NAMES:
        val = os.environ.get(env_name, "")
        if len(val) >= 6:
            dynamic_secrets.append(val)
    if extra_secrets:
        for s in extra_secrets:
            if isinstance(s, str) and len(s) >= 6:
                dynamic_secrets.append(s)

    def _redact_str(text: str) -> str:
        out = text
        for pattern, replacement in _SECRET_STRING_PATTERNS:
            out = pattern.sub(replacement, out)
        for sec in dynamic_secrets:
            if sec in out:
                out = out.replace(sec, "[REDACTED]")
        return out

    def _walk(item: Any) -> Any:
        if isinstance(item, dict):
            is_sensitive_input = (
                item.get("is_password") is True
                or item.get("sensitive") is True
                or str(item.get("field_type", "")).strip().lower() in {"password", "pin", "secret"}
                or any(
                    any(m in str(v).lower() for m in _SENSITIVE_ARG_MARKERS)
                    for k, v in item.items()
                    if str(k).lower() in {"selector", "field", "label", "name", "input", "placeholder"}
                    and isinstance(v, str)
                )
            )
            redacted_dict: dict[str, Any] = {}
            for k, v in item.items():
                key_str = str(k)
                key_low = key_str.lower()
                if any(sub in key_low for sub in _SENSITIVE_KEY_SUBSTRINGS) or (
                    is_sensitive_input and key_low in {"text", "value", "input"}
                ):
                    redacted_dict[key_str] = "[REDACTED]"
                else:
                    redacted_dict[key_str] = _walk(v)
            return redacted_dict
        if isinstance(item, list):
            return [_walk(x) for x in item]
        if isinstance(item, tuple):
            return [_walk(x) for x in item]
        if isinstance(item, set):
            return sorted((_walk(x) for x in item), key=str)
        if isinstance(item, str):
            return _redact_str(item)
        return item

    return _walk(value)


_ROOT_DIR = Path(__file__).resolve().parent.parent.parent
_DEFAULT_AUDIT_LOG_PATH = _ROOT_DIR / "logs" / "actions_audit.jsonl"


class AuditLogger:
    """Thread-safe JSONL audit logger with automatic secret redaction."""

    def __init__(
        self,
        log_path: str | Path | None = None,
        extra_secrets: Iterable[str] | None = None,
        max_bytes: int = 512 * 1024,
    ) -> None:
        self.log_path = Path(log_path) if log_path is not None else _DEFAULT_AUDIT_LOG_PATH
        self._lock = threading.Lock()
        self._extra_secrets = tuple(extra_secrets or ())
        self._max_bytes = max(0, int(max_bytes))

    def _trim_if_needed(self) -> None:
        if self._max_bytes <= 0 or not self.log_path.exists():
            return
        try:
            if self.log_path.stat().st_size <= self._max_bytes:
                return
            lines = [ln for ln in self.log_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
            keep = lines[len(lines) // 2 :]
            self.log_path.write_text(("\n".join(keep) + "\n") if keep else "", encoding="utf-8")
        except OSError:
            pass

    def log(
        self,
        action: str,
        status: str,
        *,
        risk: str = RISK_SAFE,
        args: dict[str, Any] | None = None,
        reason: str = "",
        source: str = "user",
        confirmed: bool | None = None,
        extra: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        safe_args = dict(args or {})
        action_low = str(action).lower()
        if any(m in action_low for m in ("password", "credential", "secret", "pin")):
            for k in ("text", "value", "input"):
                if k in safe_args:
                    safe_args[k] = "[REDACTED]"
        entry: dict[str, Any] = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "action": str(action),
            "risk": str(risk),
            "status": str(status),
            "confirmed": confirmed,
            "source": str(source),
            "reason": redact_secrets(str(reason), self._extra_secrets),
            "args": redact_secrets(safe_args, self._extra_secrets),
        }
        if extra:
            entry["extra"] = redact_secrets(dict(extra), self._extra_secrets)

        line = json.dumps(entry, ensure_ascii=False, default=str) + "\n"
        with self._lock:
            self.log_path.parent.mkdir(parents=True, exist_ok=True)
            with self.log_path.open("a", encoding="utf-8") as fh:
                fh.write(line)
            self._trim_if_needed()
        return entry

    def read_entries(self) -> list[dict[str, Any]]:
        if not self.log_path.exists():
            return []
        entries: list[dict[str, Any]] = []
        with self._lock:
            for raw in self.log_path.read_text(encoding="utf-8").splitlines():
                raw = raw.strip()
                if raw:
                    entries.append(json.loads(raw))
        return entries


class EmergencyStopController:
    """Central emergency stop controller backed by threading.Event and cancellation callbacks."""

    EMERGENCY_PHRASES: tuple[str, ...] = (
        "para tudo",
        "pare tudo",
        "silencio total",
        "cancelar tudo",
    )

    def __init__(self, audit_logger: AuditLogger | None = None) -> None:
        self.stop_event = threading.Event()
        self._lock = threading.Lock()
        self._callbacks: list[Callable[[], None]] = []
        self._audit_logger = audit_logger
        self.last_reason: str | None = None
        self.triggered_at: float | None = None

    @property
    def is_stopped(self) -> bool:
        return self.stop_event.is_set()

    @classmethod
    def is_emergency_phrase(cls, text: str) -> bool:
        if not isinstance(text, str) or not text.strip():
            return False
        norm = _normalize_pt(text)
        return any(phrase in norm for phrase in cls.EMERGENCY_PHRASES)

    def register_callback(self, callback: Callable[[], None]) -> None:
        with self._lock:
            if callback not in self._callbacks:
                self._callbacks.append(callback)

    def unregister_callback(self, callback: Callable[[], None]) -> None:
        with self._lock:
            self._callbacks = [cb for cb in self._callbacks if cb is not callback]

    def trigger(self, reason: str = "emergency_stop") -> None:
        with self._lock:
            self.last_reason = reason
            self.triggered_at = time.monotonic()
            self.stop_event.set()
            callbacks = list(self._callbacks)

        if self._audit_logger is not None:
            self._audit_logger.log(
                action="emergency_stop",
                status="interrupted",
                risk=RISK_SAFE,
                reason=reason,
                source="emergency_controller",
            )

        for cb in callbacks:
            try:
                cb()
            except Exception:
                pass

    def reset(self) -> None:
        with self._lock:
            self.stop_event.clear()
            self.last_reason = None
            self.triggered_at = None


@dataclass(frozen=True)
class GuardrailDecision:
    """Outcome of guardrail authorization for an action."""

    allowed: bool
    risk: str
    status: str
    reason: str
    confirmed: bool | None = None


class GuardrailManager:
    """Applies risk classification, explicit confirmation, emergency stop, and audit logging."""

    def __init__(
        self,
        audit_logger: AuditLogger | None = None,
        emergency_controller: EmergencyStopController | None = None,
        on_confirm: Callable[[str, dict[str, Any]], bool] | None = None,
    ) -> None:
        self.audit_logger = audit_logger or AuditLogger()
        self.emergency_controller = emergency_controller or EmergencyStopController(
            audit_logger=self.audit_logger
        )
        self.on_confirm = on_confirm

    def authorize(
        self,
        action_name: str,
        args: dict[str, Any] | None = None,
        *,
        untrusted_source: bool = False,
        on_confirm: Callable[[str, dict[str, Any]], bool] | None = None,
        source: str = "user",
    ) -> GuardrailDecision:
        safe_args = dict(args or {})
        risk = classify_action_risk(action_name, args=safe_args, untrusted_source=untrusted_source)

        if self.emergency_controller.is_stopped:
            reason = self.emergency_controller.last_reason or "Parada de emergência ativa."
            self.audit_logger.log(
                action=action_name,
                status="interrupted",
                risk=risk,
                args=safe_args,
                reason=reason,
                source=source,
            )
            return GuardrailDecision(
                allowed=False,
                risk=risk,
                status="interrupted",
                reason=reason,
            )

        if risk == RISK_FORBIDDEN:
            reason = (
                "Ação originada de conteúdo externo não confiável foi bloqueada."
                if untrusted_source
                else f"Ação proibida pelos guarda-corpos: '{action_name}'."
            )
            self.audit_logger.log(
                action=action_name,
                status="blocked",
                risk=risk,
                args=safe_args,
                reason=reason,
                source="untrusted" if untrusted_source else source,
                confirmed=False,
            )
            return GuardrailDecision(
                allowed=False,
                risk=risk,
                status="blocked",
                reason=reason,
                confirmed=False,
            )

        if risk == RISK_SENSITIVE:
            confirm_cb = on_confirm or self.on_confirm
            if confirm_cb is None:
                reason = "Confirmação explícita obrigatória para ação sensível."
                self.audit_logger.log(
                    action=action_name,
                    status="denied",
                    risk=risk,
                    args=safe_args,
                    reason=reason,
                    source=source,
                    confirmed=False,
                )
                return GuardrailDecision(
                    allowed=False,
                    risk=risk,
                    status="denied",
                    reason=reason,
                    confirmed=False,
                )

            try:
                confirmed = bool(confirm_cb(action_name, safe_args))
            except Exception:
                confirmed = False

            if not confirmed:
                reason = "Ação sensível negada pelo usuário."
                self.audit_logger.log(
                    action=action_name,
                    status="denied",
                    risk=risk,
                    args=safe_args,
                    reason=reason,
                    source=source,
                    confirmed=False,
                )
                return GuardrailDecision(
                    allowed=False,
                    risk=risk,
                    status="denied",
                    reason=reason,
                    confirmed=False,
                )

            reason = "Ação sensível confirmada explicitamente."
            self.audit_logger.log(
                action=action_name,
                status="confirmed",
                risk=risk,
                args=safe_args,
                reason=reason,
                source=source,
                confirmed=True,
            )
            return GuardrailDecision(
                allowed=True,
                risk=risk,
                status="confirmed",
                reason=reason,
                confirmed=True,
            )

        return GuardrailDecision(
            allowed=True,
            risk=risk,
            status="allowed",
            reason="Ação segura permitida.",
        )

    def execute(
        self,
        action_name: str,
        fn: Callable[..., Any],
        args: dict[str, Any] | None = None,
        *,
        untrusted_source: bool = False,
        on_confirm: Callable[[str, dict[str, Any]], bool] | None = None,
        source: str = "user",
    ) -> Any:
        safe_args = dict(args or {})
        decision = self.authorize(
            action_name,
            safe_args,
            untrusted_source=untrusted_source,
            on_confirm=on_confirm,
            source=source,
        )
        if not decision.allowed:
            raise SecurityViolationError(decision.reason)

        try:
            sig = inspect.signature(fn)
            has_params = any(
                p.kind in (p.POSITIONAL_OR_KEYWORD, p.KEYWORD_ONLY, p.VAR_KEYWORD)
                for p in sig.parameters.values()
            )
            result = fn(**safe_args) if (safe_args and has_params) else fn()
        except Exception as exc:
            self.audit_logger.log(
                action=action_name,
                status="error",
                risk=decision.risk,
                args=safe_args,
                reason=str(exc),
                source=source,
                confirmed=decision.confirmed,
            )
            raise

        self.audit_logger.log(
            action=action_name,
            status="executed",
            risk=decision.risk,
            args=safe_args,
            reason=decision.reason,
            source=source,
            confirmed=decision.confirmed,
        )
        return result
