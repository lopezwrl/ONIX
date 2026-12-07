"""Skill for YouTube and YouTube Music navigation, search, and playback."""

from __future__ import annotations

from typing import Any

from python.security.guardrails import RISK_SAFE
from python.skills.base import Skill, SkillContext, SkillResult

_SERVICE_URLS: dict[str, str] = {
    "youtube": "https://www.youtube.com",
    "youtube_music": "https://music.youtube.com",
}

_DEFAULT_PLAY_SELECTORS: dict[str, str] = {
    "youtube": "ytd-video-renderer a#video-title",
    "youtube_music": "ytmusic-responsive-list-item-renderer a",
}


class MediaYouTubeSkill(Skill):
    """Open YouTube/YouTube Music, search content, and start playback."""

    name = "media_youtube"
    description = "Abre o YouTube ou YouTube Music, pesquisa conteúdo e inicia a reprodução."
    phrases = (
        "abrir youtube",
        "abrir youtube music",
        "procurar no youtube",
        "tocar no youtube",
        "colocar para tocar",
    )
    risk = RISK_SAFE

    def _resolve_service(self, args: dict[str, Any]) -> str:
        raw = str(args.get("service") or args.get("engine") or "").strip().lower()
        if raw in {"youtube_music", "music", "ytmusic"} or bool(args.get("music")):
            return "youtube_music"
        return "youtube"

    def _resolve_action(self, args: dict[str, Any]) -> str:
        raw = str(args.get("action") or "").strip().lower()
        if raw:
            return raw
        if str(args.get("query") or "").strip():
            return "play"
        return "open"

    def get_action_info(self, args: dict[str, Any] | None = None) -> tuple[str, str]:
        action = self._resolve_action(args or {})
        if action == "open":
            return ("open_url", RISK_SAFE)
        if action == "search":
            return ("search", RISK_SAFE)
        return ("media_control", RISK_SAFE)

    def execute(self, args: dict[str, Any], ctx: SkillContext) -> SkillResult:
        if ctx.browser is None:
            return SkillResult(ok=False, message="Controlador de navegador não disponível para mídia.")

        safe_args = args or {}
        service = self._resolve_service(safe_args)
        action = self._resolve_action(safe_args)
        query = str(safe_args.get("query") or "").strip()
        selector = str(safe_args.get("selector") or _DEFAULT_PLAY_SELECTORS[service]).strip()

        if action == "open":
            url = _SERVICE_URLS[service]
            res = ctx.browser.open_url(url)
            return SkillResult(ok=bool(res.ok), message=str(res.message), data=res.data)

        if action == "search":
            if not query:
                return SkillResult(ok=False, message="Termo de pesquisa não informado para o YouTube.")
            res = ctx.browser.search(query, engine=service)
            return SkillResult(ok=bool(res.ok), message=str(res.message), data=res.data)

        if action in {"play", "search_and_play"}:
            search_data: dict[str, Any] | None = None
            if query:
                search_res = ctx.browser.search(query, engine=service)
                if not search_res.ok:
                    return SkillResult(
                        ok=False,
                        message=str(search_res.message),
                        data=search_res.data,
                    )
                search_data = search_res.data

            play_res = ctx.browser.click_selector(selector)
            if not play_res.ok:
                return SkillResult(
                    ok=False,
                    message=str(play_res.message),
                    data=play_res.data,
                )
            combined_data = {
                "service": service,
                "selector": selector,
                "query": query or None,
                "search": search_data,
                "play": play_res.data,
            }
            label = f"Reproduzindo '{query}' no {service}." if query else f"Reprodução iniciada no {service}."
            return SkillResult(ok=True, message=label, data=combined_data)

        return SkillResult(ok=False, message=f"Ação de mídia não suportada: '{action}'.")
