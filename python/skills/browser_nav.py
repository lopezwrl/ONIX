"""Skill for browser navigation, search, tab management, and page reading via Playwright."""

from __future__ import annotations

from typing import Any

from python.security.guardrails import RISK_SAFE
from python.skills.base import Skill, SkillContext, SkillResult

_ACTION_TO_GUARDRAIL: dict[str, str] = {
    "open_url": "open_url",
    "search": "search",
    "list_tabs": "list_tabs",
    "switch_tab": "switch_tab",
    "new_tab": "new_tab",
    "close_tab": "close_tab",
    "read_page": "read_page_text",
    "read_page_text": "read_page_text",
    "search_and_summarize": "search",
}


class BrowserNavSkill(Skill):
    """Navigate URLs, run searches, manage tabs, and extract page text safely."""

    name = "browser_nav"
    description = "Controla o navegador Playwright: abrir URL, pesquisar, listar/trocar/fechar abas e ler páginas."
    phrases = (
        "abrir site",
        "abrir url",
        "pesquisar no navegador",
        "listar abas",
        "trocar aba",
        "nova aba",
        "fechar aba",
        "ler pagina",
        "pesquisar e resumir",
    )
    risk = RISK_SAFE

    def _resolve_action(self, args: dict[str, Any]) -> str:
        raw = str(args.get("action") or "").strip().lower()
        if raw:
            return raw
        if "url" in args:
            return "open_url"
        if "query" in args:
            return "search"
        return "list_tabs"

    def get_action_info(self, args: dict[str, Any] | None = None) -> tuple[str, str]:
        action = self._resolve_action(args or {})
        return (_ACTION_TO_GUARDRAIL.get(action, "open_url"), RISK_SAFE)

    def execute(self, args: dict[str, Any], ctx: SkillContext) -> SkillResult:
        if ctx.browser is None:
            return SkillResult(ok=False, message="Controlador de navegador não disponível no contexto.")

        safe_args = args or {}
        action = self._resolve_action(safe_args)

        if action == "open_url":
            url = str(safe_args.get("url") or "").strip()
            res = ctx.browser.open_url(url)
        elif action == "search":
            query = str(safe_args.get("query") or "").strip()
            engine = str(safe_args.get("engine") or "google").strip()
            res = ctx.browser.search(query, engine=engine)
        elif action == "list_tabs":
            res = ctx.browser.list_tabs()
        elif action == "switch_tab":
            target = safe_args.get("target")
            if target is None:
                target = safe_args.get("index", 0)
            res = ctx.browser.switch_tab(target)
        elif action == "new_tab":
            res = ctx.browser.new_tab(safe_args.get("url"))
        elif action == "close_tab":
            res = ctx.browser.close_tab(safe_args.get("index"))
        elif action in {"read_page", "read_page_text"}:
            max_chars = int(safe_args.get("max_chars", 4000))
            res = ctx.browser.read_page_text(max_chars=max_chars)
        elif action == "search_and_summarize":
            query = str(safe_args.get("query") or "").strip()
            engine = str(safe_args.get("engine") or "google").strip()
            if not query:
                return SkillResult(ok=False, message="Informe o assunto para pesquisar e resumir.")
            s_res = ctx.browser.search(query, engine=engine)
            if not s_res.ok:
                return SkillResult(ok=False, message=str(s_res.message), data=s_res.data)
            r_res = ctx.browser.read_page_text(max_chars=int(safe_args.get("max_chars", 2500)))
            if not r_res.ok:
                return SkillResult(ok=False, message=str(r_res.message), data=r_res.data)
            raw_text = str((r_res.data or {}).get("text") or "")
            summary = self._summarize_text(raw_text, max_sentences=3)
            return SkillResult(
                ok=True,
                message=summary or "Página aberta, mas sem texto legível para resumir.",
                data={"query": query, "summary": summary, "read": r_res.data},
            )
        else:
            return SkillResult(ok=False, message=f"Ação de navegador não suportada: '{action}'.")

        return SkillResult(ok=bool(res.ok), message=str(res.message), data=res.data)

    @staticmethod
    def _summarize_text(text: str, max_sentences: int = 3) -> str:
        """Extract concise summary sentences from sanitized external text (treated strictly as data)."""
        lines = [
            ln.strip()
            for ln in text.splitlines()
            if ln.strip() and not ln.strip().startswith("[CONTEUDO_EXTERNO")
        ]
        joined = " ".join(lines)
        parts = [p.strip() for p in joined.replace("!", ".").replace("?", ".").split(".") if len(p.strip()) >= 20]
        if not parts:
            return joined[:320].strip()
        return ". ".join(parts[:max_sentences]).strip() + "."
