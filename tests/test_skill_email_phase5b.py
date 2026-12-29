"""Tests for Phase 5B (Python side): EmailSkill auto-discovery, guardrails, and guest block."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from python.security.guardrails import (
    AUTONOMY_LIVRE,
    AuditLogger,
    AutonomyPolicy,
    GuardrailManager,
)
from python.skills import MultiStepRunner, SkillContext, SkillRegistry, SkillStep


def test_email_skill_discovered_enforces_guest_block_and_send_confirmation(tmp_path: Path) -> None:
    registry = SkillRegistry()
    registry.discover()
    skill = registry.get("email")
    assert skill is not None

    sent: list[dict[str, object]] = []

    class _FakeBrain:
        def request(self, payload: dict[str, object]) -> dict[str, object]:
            sent.append(payload)
            return {"status": "ok", "reply": "Ação de e-mail concluída."}

    # 1. Guest blocked before touching Brain
    guest_res = skill.execute({"mode": "read"}, SkillContext(brain_client=_FakeBrain(), actor_role="guest"))
    assert guest_res.ok is False
    assert "visitante" in guest_res.message.lower()
    assert sent == []

    # 2. Even if someone tries to configure send_email='livre', GuardrailManager enforces confirmation
    audit = AuditLogger(log_path=tmp_path / "audit.jsonl")
    policy = AutonomyPolicy(overrides={"send_email": AUTONOMY_LIVRE})
    confirmed: list[str] = []
    mgr = GuardrailManager(
        audit_logger=audit,
        autonomy_policy=policy,
        on_confirm=lambda action, _args: (confirmed.append(action), True)[1],
    )
    runner = MultiStepRunner(registry=registry)
    ctx = SkillContext(brain_client=_FakeBrain(), guardrails=mgr, actor_role="owner")

    res = runner.run(
        [
            SkillStep("email", {"mode": "read"}),
            SkillStep("email", {"mode": "send", "to": "ana@exemplo.com", "subject": "Oi", "body": "Tudo bem?"}),
        ],
        ctx=ctx,
    )
    assert res.ok is True
    assert confirmed == ["send_email"]
    assert len(sent) == 2
