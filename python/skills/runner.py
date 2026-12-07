"""Multi-step skill runner and natural-language compound command parser."""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from python.security.guardrails import (
    RISK_FORBIDDEN,
    RISK_SAFE,
    RISK_SENSITIVE,
    SAFE_ACTIONS,
    SENSITIVE_ACTIONS,
    _SENSITIVE_ACTION_KEYWORDS,
    classify_action_risk,
)
from python.skills.base import Skill, SkillContext, SkillRegistry, SkillResult

_CLAUSE_SPLIT_RE = re.compile(
    r"\s*(?:,|;|\b(?:e\s+depois|depois|ent[aã]o)\b|"
    r"\be\b(?=\s+(?:abre|abra|abrir|fecha|feche|fechar|procura|procure|procurar|"
    r"pesquisa|pesquise|pesquisar|busca|busque|buscar|coloca|coloque|colocar|"
    r"bota|bote|botar|poe|p[oõ]e|por|p[oô]r|toca|toque|tocar|reproduz|reproduza|"
    r"reproduzir|minimiza|minimize|minimizar|maximiza|maximize|maximizar|"
    r"restaura|restaure|restaurar|alterna|alterne|alternar|troca|troque|trocar|"
    r"lista|liste|listar|leia|ler|mostra|mostre|mostrar|informa|informe|informar|"
    r"me|diga|diz|que\s+horas|qual|quais|veja|"
    r"olha|olhe|olhar|ve|v[eê]|ver|vai|va|ir|entra|entre|entrar)\b))\s*",
    re.IGNORECASE,
)

_URL_SCHEME_RE = re.compile(r"^https?://", re.IGNORECASE)
_DOMAIN_LIKE_RE = re.compile(r"^[a-z0-9.-]+\.[a-z]{2,}(?:/[^\s]*)?$", re.IGNORECASE)


def _norm(text: str) -> str:
    nfkd = unicodedata.normalize("NFKD", str(text or "").lower().strip())
    return "".join(ch for ch in nfkd if not unicodedata.combining(ch))


def _strip_articles(text: str) -> str:
    return re.sub(r"^(?:o|a|os|as|um|uma|para|pra|no|na|em)\s+", "", text.strip(), flags=re.IGNORECASE).strip()


def _ensure_http_url(raw: str) -> str:
    cleaned = raw.strip().strip("\"'")
    if _URL_SCHEME_RE.match(cleaned):
        return cleaned
    return f"https://{cleaned}"


@dataclass
class SkillStep:
    """Single ordered step inside a multi-step skill execution plan."""

    skill_name: str
    args: dict[str, Any] | None = None
    description: str = ""


class MultiStepRunner:
    """Executes ordered SkillSteps with emergency stop, guardrails, and audit logging."""

    def __init__(self, registry: SkillRegistry | None = None) -> None:
        if registry is None:
            registry = SkillRegistry()
            registry.discover()
        self.registry = registry

    def _authorize_step(
        self,
        skill: Skill,
        action_name: str,
        declared_risk: str,
        step_args: dict[str, Any],
        ctx: SkillContext,
        audit_logger: Any,
    ) -> tuple[bool, str, bool, bool]:
        """Validate step against guardrails. Returns (allowed, reason, stopped, blocked)."""
        classified = classify_action_risk(action_name, step_args)

        if declared_risk == RISK_FORBIDDEN or classified == RISK_FORBIDDEN:
            if ctx.guardrails is not None:
                decision = ctx.guardrails.authorize(
                    action_name,
                    step_args,
                    source="multi_step_runner",
                )
                return (
                    False,
                    decision.reason,
                    decision.status == "interrupted",
                    decision.status != "interrupted",
                )
            reason = f"Ação bloqueada pelos guarda-corpos: '{action_name}'."
            if audit_logger is not None:
                audit_logger.log(
                    action=action_name,
                    status="blocked",
                    risk=RISK_FORBIDDEN,
                    args=step_args,
                    reason=reason,
                    source="multi_step_runner",
                    confirmed=False,
                )
            return (False, reason, False, True)

        if ctx.guardrails is None:
            return (True, "OK", False, False)

        action_low = action_name.strip().lower()
        is_known_sensitive = (
            declared_risk == RISK_SENSITIVE
            or action_low in SENSITIVE_ACTIONS
            or any(kw in action_low for kw in _SENSITIVE_ACTION_KEYWORDS)
        )

        if is_known_sensitive:
            auth_args = dict(step_args)
            if declared_risk == RISK_SENSITIVE:
                auth_args["sensitive"] = True
            decision = ctx.guardrails.authorize(
                action_name,
                auth_args,
                source="multi_step_runner",
            )
        elif action_low in SAFE_ACTIONS:
            decision = ctx.guardrails.authorize(
                action_name,
                step_args,
                source="multi_step_runner",
            )
        else:
            # Custom safe skill not listed in SAFE_ACTIONS: check args for sensitive/injection markers.
            args_risk = classify_action_risk("type_text", step_args)
            if args_risk != RISK_SAFE:
                decision = ctx.guardrails.authorize(
                    action_name,
                    step_args,
                    source="multi_step_runner",
                )
            else:
                decision = ctx.guardrails.authorize(
                    "answer",
                    {"skill": skill.name, **step_args},
                    source="multi_step_runner",
                )

        if not decision.allowed:
            if audit_logger is not None and audit_logger is not getattr(ctx.guardrails, "audit_logger", None):
                audit_logger.log(
                    action=action_name,
                    status=decision.status,
                    risk=decision.risk,
                    args=step_args,
                    reason=decision.reason,
                    source="multi_step_runner",
                    confirmed=decision.confirmed,
                )
            return (
                False,
                decision.reason,
                decision.status == "interrupted",
                decision.status in {"blocked", "denied"},
            )

        return (True, decision.reason, False, False)

    def run(self, steps: Sequence[SkillStep], ctx: SkillContext | None = None) -> SkillResult:
        """Execute steps sequentially, aborting immediately on failure, block, or emergency stop."""
        runtime_ctx = ctx or SkillContext()
        audit_logger = runtime_ctx.resolve_audit_logger()
        emergency = runtime_ctx.resolve_emergency_controller()
        step_list = list(steps or [])

        if not step_list:
            return SkillResult(
                ok=False,
                message="Nenhuma etapa informada para execução.",
                data={"steps": [], "completed_steps": 0, "total_steps": 0, "stopped": False},
            )

        step_logs: list[dict[str, Any]] = []
        completed = 0
        last_result: SkillResult | None = None

        for idx, step in enumerate(step_list):
            step_args = dict(step.args or {})

            if emergency is not None and emergency.is_stopped:
                reason = getattr(emergency, "last_reason", None) or "Parada de emergência ativa."
                if audit_logger is not None:
                    audit_logger.log(
                        action=step.skill_name,
                        status="interrupted",
                        risk=RISK_SAFE,
                        args=step_args,
                        reason=reason,
                        source="multi_step_runner",
                        extra={"step_index": idx, "description": step.description},
                    )
                return SkillResult(
                    ok=False,
                    message=f"Execução interrompida na etapa {idx + 1}: {reason}",
                    data={
                        "steps": step_logs,
                        "completed_steps": completed,
                        "total_steps": len(step_list),
                        "stopped": True,
                        "interrupted_step": idx,
                    },
                )

            skill = self.registry.get(step.skill_name)
            if skill is None:
                reason = f"Skill '{step.skill_name}' não encontrada no registro."
                if audit_logger is not None:
                    audit_logger.log(
                        action=step.skill_name,
                        status="denied",
                        risk=RISK_SAFE,
                        args=step_args,
                        reason=reason,
                        source="multi_step_runner",
                        extra={"step_index": idx, "description": step.description},
                    )
                return SkillResult(
                    ok=False,
                    message=reason,
                    data={
                        "steps": step_logs,
                        "completed_steps": completed,
                        "total_steps": len(step_list),
                        "stopped": False,
                        "failed_step": idx,
                    },
                )

            action_name, declared_risk = skill.get_action_info(step_args)
            allowed, auth_reason, stopped, blocked = self._authorize_step(
                skill=skill,
                action_name=action_name,
                declared_risk=declared_risk,
                step_args=step_args,
                ctx=runtime_ctx,
                audit_logger=audit_logger,
            )
            if not allowed:
                step_logs.append(
                    {
                        "index": idx,
                        "skill": skill.name,
                        "action": action_name,
                        "description": step.description,
                        "ok": False,
                        "message": auth_reason,
                        "blocked": blocked,
                        "stopped": stopped,
                    }
                )
                return SkillResult(
                    ok=False,
                    message=auth_reason,
                    data={
                        "steps": step_logs,
                        "completed_steps": completed,
                        "total_steps": len(step_list),
                        "stopped": stopped,
                        "blocked": blocked,
                        "failed_step": idx,
                    },
                )

            try:
                result = skill.execute(step_args, runtime_ctx)
            except Exception as exc:
                result = SkillResult(ok=False, message=f"Erro ao executar '{skill.name}': {exc}")

            if audit_logger is not None:
                audit_logger.log(
                    action=action_name,
                    status="executed" if result.ok else "error",
                    risk=declared_risk,
                    args=step_args,
                    reason=result.message,
                    source="multi_step_runner",
                    extra={
                        "skill": skill.name,
                        "step_index": idx,
                        "description": step.description,
                    },
                )

            step_logs.append(
                {
                    "index": idx,
                    "skill": skill.name,
                    "action": action_name,
                    "description": step.description,
                    "ok": bool(result.ok),
                    "message": result.message,
                    "data": result.data,
                }
            )

            if result.ok:
                completed += 1
                last_result = result

            if emergency is not None and emergency.is_stopped:
                reason = getattr(emergency, "last_reason", None) or "Parada de emergência acionada."
                return SkillResult(
                    ok=False,
                    message=f"Execução interrompida após etapa {idx + 1}: {reason}",
                    data={
                        "steps": step_logs,
                        "completed_steps": completed,
                        "total_steps": len(step_list),
                        "stopped": True,
                        "interrupted_step": idx,
                    },
                )

            if not result.ok:
                return SkillResult(
                    ok=False,
                    message=result.message,
                    data={
                        "steps": step_logs,
                        "completed_steps": completed,
                        "total_steps": len(step_list),
                        "stopped": False,
                        "failed_step": idx,
                    },
                )

        summary_msg = last_result.message if last_result is not None else f"{completed} etapa(s) concluída(s)."
        return SkillResult(
            ok=True,
            message=summary_msg,
            data={
                "steps": step_logs,
                "completed_steps": completed,
                "total_steps": len(step_list),
                "stopped": False,
                "last_data": last_result.data if last_result is not None else None,
            },
        )


def parse_multistep_command(text: str) -> list[SkillStep]:
    """Parse a single or compound Portuguese command into ordered SkillStep items."""
    raw = str(text or "").strip()
    if not raw:
        return []

    clauses = [c.strip() for c in _CLAUSE_SPLIT_RE.split(raw) if c and c.strip()]
    steps: list[SkillStep] = []
    media_service: str | None = None

    for clause in clauses:
        norm = _norm(clause)
        if not norm:
            continue

        # 1. Media / YouTube
        if "youtube music" in norm or "yt music" in norm:
            media_service = "youtube_music"
        elif "youtube" in norm:
            media_service = "youtube"

        if re.match(r"^(?:abr[aei]r?)\s+(?:o\s+)?youtube\s+music$", norm):
            media_service = "youtube_music"
            steps.append(
                SkillStep("media_youtube", {"action": "open", "service": "youtube_music"}, "Abrir YouTube Music")
            )
            continue

        if re.match(r"^(?:abr[aei]r?)\s+(?:o\s+)?youtube$", norm):
            media_service = "youtube"
            steps.append(
                SkillStep("media_youtube", {"action": "open", "service": "youtube"}, "Abrir YouTube")
            )
            continue

        play_only_match = re.match(
            r"^(?:coloc[ae]r?|bot[ae]r?|p[oõ]e|p[oô]r|d[ae]r?\s+play)\s+(?:para|pra)\s+tocar(?:\s+no\s+youtube(?:\s+music)?)?$",
            norm,
        ) or re.match(r"^(?:toca|toque|tocar|reproduz|reproduza|reproduzir)(?:\s+o\s+primeiro(?:\s+resultado)?)?$", norm)
        if play_only_match:
            service = media_service or "youtube"
            steps.append(
                SkillStep("media_youtube", {"action": "play", "service": service}, f"Reproduzir no {service}")
            )
            continue

        play_query_match = re.match(
            r"^(?:toca|toque|tocar|reproduz|reproduza|reproduzir)\s+(.+?)(?:\s+no\s+(youtube\s+music|youtube))?$",
            norm,
        )
        if play_query_match and (play_query_match.group(2) or media_service):
            svc_raw = play_query_match.group(2) or media_service or "youtube"
            service = "youtube_music" if "music" in svc_raw else "youtube"
            query = clause[: len(clause)].strip()
            # Extract query preserving original casing using regex on original clause
            orig_match = re.match(
                r"^(?:toca|toque|tocar|reproduz|reproduza|reproduzir)\s+(.+?)(?:\s+no\s+(?:youtube\s+music|youtube))?$",
                clause.strip(),
                re.IGNORECASE,
            )
            if orig_match:
                query = orig_match.group(1).strip()
            steps.append(
                SkillStep(
                    "media_youtube",
                    {"action": "play", "query": query, "service": service},
                    f"Reproduzir '{query}' no {service}",
                )
            )
            continue

        search_match = re.match(
            r"^(?:procur[ae]r?|pesquis[ae]r?|busc[ae]r?)(?:\s+por)?\s+(.+?)(?:\s+no\s+(youtube\s+music|youtube|google|duckduckgo))?$",
            clause.strip(),
            re.IGNORECASE,
        )
        if search_match:
            query = search_match.group(1).strip()
            explicit_engine = _norm(search_match.group(2) or "")
            if explicit_engine in {"youtube", "youtube music"} or (not explicit_engine and media_service):
                service = "youtube_music" if ("music" in explicit_engine or media_service == "youtube_music") else "youtube"
                steps.append(
                    SkillStep(
                        "media_youtube",
                        {"action": "search", "query": query, "service": service},
                        f"Pesquisar '{query}' no {service}",
                    )
                )
            else:
                engine = explicit_engine or "google"
                steps.append(
                    SkillStep(
                        "browser_nav",
                        {"action": "search", "query": query, "engine": engine},
                        f"Pesquisar '{query}' no {engine}",
                    )
                )
            continue

        # 2. Screen vision
        if any(p in norm for p in ("olhar a tela", "olha a tela", "olhe a tela", "ver a tela", "ve a tela", "o que tem na tela", "na tela")):
            steps.append(SkillStep("screen_vision", {"goal": clause.strip()}, "Analisar tela com visão"))
            continue

        # 3. System info
        if any(p in norm for p in ("que horas sao", "hora atual", "me diga as horas")):
            steps.append(SkillStep("system_info", {"kind": "time"}, "Consultar hora atual"))
            continue
        if any(p in norm for p in ("que dia e hoje", "data atual", "que dia hoje")):
            steps.append(SkillStep("system_info", {"kind": "date"}, "Consultar data atual"))
            continue
        if any(p in norm for p in ("info do sistema", "informacoes do sistema", "resumo do sistema", "status do sistema")):
            steps.append(SkillStep("system_info", {"kind": "system"}, "Consultar resumo do sistema"))
            continue

        # 4. Window management
        if any(p in norm for p in ("minimizar janela", "minimiza a janela", "minimiza janela", "minimize a janela")):
            steps.append(SkillStep("window_management", {"action": "minimize"}, "Minimizar janela"))
            continue
        if any(p in norm for p in ("maximizar janela", "maximiza a janela", "maximiza janela", "maximize a janela")):
            steps.append(SkillStep("window_management", {"action": "maximize"}, "Maximizar janela"))
            continue
        if any(p in norm for p in ("restaurar janela", "restaura a janela", "restaura janela", "restaure a janela")):
            steps.append(SkillStep("window_management", {"action": "restore"}, "Restaurar janela"))
            continue
        if any(p in norm for p in ("alternar janela", "alterna janela", "trocar janela", "troca janela", "trocar de janela")):
            steps.append(SkillStep("window_management", {"action": "switch"}, "Alternar janela"))
            continue
        if any(p in norm for p in ("area de trabalho", "mostrar desktop", "mostra o desktop")):
            steps.append(SkillStep("window_management", {"action": "desktop"}, "Mostrar área de trabalho"))
            continue
        if any(p in norm for p in ("fechar janela", "fecha a janela", "feche a janela")):
            steps.append(SkillStep("window_management", {"action": "close_window"}, "Fechar janela"))
            continue
        if any(p in norm for p in ("listar janelas", "lista as janelas", "janelas abertas")):
            steps.append(SkillStep("window_management", {"action": "list"}, "Listar janelas"))
            continue

        # 5. Browser tabs & navigation
        if any(p in norm for p in ("listar abas", "lista as abas", "quais abas")):
            steps.append(SkillStep("browser_nav", {"action": "list_tabs"}, "Listar abas"))
            continue
        if any(p in norm for p in ("fechar aba", "fecha a aba", "feche a aba")):
            steps.append(SkillStep("browser_nav", {"action": "close_tab"}, "Fechar aba"))
            continue
        if any(p in norm for p in ("nova aba", "abrir nova aba", "abre uma nova aba")):
            steps.append(SkillStep("browser_nav", {"action": "new_tab"}, "Abrir nova aba"))
            continue
        if any(p in norm for p in ("ler pagina", "ler a pagina", "leia a pagina")):
            steps.append(SkillStep("browser_nav", {"action": "read_page"}, "Ler conteúdo da página"))
            continue
        switch_tab_match = re.match(
            r"^(?:troc[ae]r?|altern[ae]r?|mud[ae]r?|ir)\s+(?:para\s+)?(?:a\s+)?aba\s+(.+)$",
            clause.strip(),
            re.IGNORECASE,
        )
        if switch_tab_match:
            raw_target = switch_tab_match.group(1).strip()
            target: int | str = int(raw_target) if raw_target.isdigit() else raw_target
            steps.append(SkillStep("browser_nav", {"action": "switch_tab", "target": target}, f"Trocar para aba {raw_target}"))
            continue

        open_url_match = re.match(
            r"^(?:abr[aei]r?|vai\s+para|va\s+para|acess[ae]r?|naveg[ae]r?\s+para)\s+(?:(?:o\s+)?(?:site|url|link|pagina)\s+)?(.+)$",
            clause.strip(),
            re.IGNORECASE,
        )
        if open_url_match:
            candidate = _strip_articles(open_url_match.group(1))
            if _URL_SCHEME_RE.match(candidate) or _DOMAIN_LIKE_RE.match(candidate):
                url = _ensure_http_url(candidate)
                steps.append(SkillStep("browser_nav", {"action": "open_url", "url": url}, f"Abrir URL {url}"))
                continue

        # 6. App / folder control
        open_folder_match = re.match(
            r"^(?:abr[aei]r?)\s+(?:a\s+)?pasta\s+(.+)$",
            clause.strip(),
            re.IGNORECASE,
        )
        if open_folder_match:
            folder_path = open_folder_match.group(1).strip().strip("\"'")
            steps.append(
                SkillStep("app_control", {"action": "open_folder", "target": folder_path}, f"Abrir pasta {folder_path}")
            )
            continue

        close_app_match = re.match(
            r"^(?:fech[ae]r?|encerr[ae]r?)\s+(.+)$",
            clause.strip(),
            re.IGNORECASE,
        )
        if close_app_match:
            target = _strip_articles(close_app_match.group(1))
            steps.append(SkillStep("app_control", {"action": "close", "target": target}, f"Fechar {target}"))
            continue

        open_app_match = re.match(
            r"^(?:abr[aei]r?|inici[ae]r?|execut[ae]r?)\s+(.+)$",
            clause.strip(),
            re.IGNORECASE,
        )
        if open_app_match:
            target = _strip_articles(open_app_match.group(1))
            steps.append(SkillStep("app_control", {"action": "open", "target": target}, f"Abrir {target}"))
            continue

    return steps
