"""Tests for Phase 5A (Python side): CalendarSkill auto-discovery, guardrails, and guest block."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from python.security.guardrails import AuditLogger, GuardrailManager
from python.skills import MultiStepRunner, SkillContext, SkillRegistry, SkillStep


def test_calendar_skill_discovered_respects_guest_and_guardrails(tmp_path: Path) -> None:
    registry = SkillRegistry()
    registry.discover()
    skill = registry.get("calendar")
    assert skill is not None

    sent: list[dict[str, object]] = []

    class _FakeBrain:
        def request(self, payload: dict[str, object]) -> dict[str, object]:
            sent.append(payload)
            return {"status": "ok", "reply": "Compromisso salvo na agenda local."}

    # 1. Guest mode is blocked immediately without calling Brain
    guest_ctx = SkillContext(brain_client=_FakeBrain(), actor_role="guest")
    guest_res = skill.execute({"mode": "upcoming"}, guest_ctx)
    assert guest_res.ok is False
    assert "visitante" in guest_res.message.lower()
    assert sent == []

    # 2. MultiStepRunner requires confirmation for 'cancel' (sensitive) and allows 'create'
    audit = AuditLogger(log_path=tmp_path / "audit.jsonl")
    confirmed_actions: list[str] = []
    mgr = GuardrailManager(
        audit_logger=audit,
        on_confirm=lambda action, _args: (confirmed_actions.append(action), True)[1],
    )
    runner = MultiStepRunner(registry=registry)
    ctx = SkillContext(brain_client=_FakeBrain(), guardrails=mgr, actor_role="owner")

    res = runner.run(
        [
            SkillStep("calendar", {"mode": "create", "title": "Dentista", "date_text": "amanhã", "time_text": "15h"}),
            SkillStep("calendar", {"mode": "cancel", "title": "Dentista"}),
        ],
        ctx=ctx,
    )
    assert res.ok is True
    assert confirmed_actions == ["calendar_cancel"]
    assert len(sent) == 2
    assert "marcar compromisso Dentista" in str(sent[0]["text"])
    assert "cancelar compromisso Dentista" in str(sent[1]["text"])
