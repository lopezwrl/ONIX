"""Tests for Phase 4: 4 autonomy levels ('livre', 'avisa', 'confirma', 'nunca'), undo, and action journal in guardrails.py."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from python.security.guardrails import (
    AUTONOMY_AVISA,
    AUTONOMY_CONFIRMA,
    AUTONOMY_LIVRE,
    AUTONOMY_NUNCA,
    AuditLogger,
    AutonomyPolicy,
    GuardrailManager,
    SecurityViolationError,
    resolve_autonomy_level,
)


def test_autonomy_policy_four_levels_and_never_weakens_protections() -> None:
    policy = AutonomyPolicy(
        overrides={
            "open_app": AUTONOMY_AVISA,
            "open_url": AUTONOMY_CONFIRMA,
            "clock": AUTONOMY_NUNCA,
            # Attempted unsafe downgrades in raw config must still be clamped safely
            "run_shell": AUTONOMY_LIVRE,
            "delete_file": AUTONOMY_LIVRE,
        }
    )

    assert resolve_autonomy_level("answer", {}, policy=policy) == AUTONOMY_LIVRE
    assert resolve_autonomy_level("open_app", {"target": "notepad"}, policy=policy) == AUTONOMY_AVISA
    assert resolve_autonomy_level("open_url", {"url": "https://example.com"}, policy=policy) == AUTONOMY_CONFIRMA
    assert resolve_autonomy_level("clock", {}, policy=policy) == AUTONOMY_NUNCA

    # Security invariants: forbidden is ALWAYS 'nunca', sensitive is AT LEAST 'confirma'
    assert resolve_autonomy_level("run_shell", {}, policy=policy) == AUTONOMY_NUNCA
    assert resolve_autonomy_level("delete_file", {"path": "x.txt"}, policy=policy) == AUTONOMY_CONFIRMA
    assert resolve_autonomy_level("answer", {}, untrusted_source=True, policy=policy) == AUTONOMY_NUNCA

    with pytest.raises(SecurityViolationError):
        policy.set_level("run_shell", AUTONOMY_LIVRE)
    with pytest.raises(SecurityViolationError):
        policy.set_level("send_email", AUTONOMY_AVISA)

    # Tightening sensitive to 'nunca' IS allowed
    assert policy.set_level("send_email", AUTONOMY_NUNCA) == AUTONOMY_NUNCA
    assert resolve_autonomy_level("send_email", {}, policy=policy) == AUTONOMY_NUNCA


def test_guardrail_manager_executes_four_levels_and_supports_undo_and_journal(tmp_path: Path) -> None:
    audit = AuditLogger(log_path=tmp_path / "audit.jsonl")
    notices: list[tuple[str, str]] = []
    confirmations: list[str] = []

    policy = AutonomyPolicy(
        overrides={
            "open_app": AUTONOMY_AVISA,
            "open_url": AUTONOMY_CONFIRMA,
            "volume": AUTONOMY_NUNCA,
        }
    )

    mgr = GuardrailManager(
        audit_logger=audit,
        autonomy_policy=policy,
        on_notify=lambda act, _args, msg: notices.append((act, msg)),
        on_confirm=lambda act, _args: (confirmations.append(act), True)[1],
    )

    # 1. 'livre' -> executes silently, recorded in journal
    state = {"items": []}
    mgr.execute(
        "answer",
        lambda: state["items"].append("a"),
        args={"text": "ok"},
        undo_fn=lambda: state["items"].pop(),
        undo_description="remover item 'a'",
    )
    assert state["items"] == ["a"]
    assert notices == []

    # 2. 'avisa' -> executes and triggers on_notify
    mgr.execute(
        "open_app",
        lambda target="notepad": state["items"].append(target),
        args={"target": "notepad"},
        undo_fn=lambda: state["items"].remove("notepad"),
        undo_description="fechar notepad",
    )
    assert state["items"] == ["a", "notepad"]
    assert len(notices) == 1 and notices[0][0] == "open_app"

    # 3. 'confirma' -> requires on_confirm
    mgr.execute("open_url", lambda url="": url, args={"url": "https://example.com"})
    assert confirmations == ["open_url"]

    # 4. 'nunca' -> blocked even for safe action tightened to 'nunca'
    with pytest.raises(SecurityViolationError):
        mgr.execute("volume", lambda: "ok", args={"delta": 5})

    # 5. Undo reverses most recent undoable action ('open_app'), then 'answer'
    ok1, msg1 = mgr.undo_last()
    assert ok1 is True
    assert "fechar notepad" in msg1
    assert state["items"] == ["a"]

    ok2, msg2 = mgr.undo_last()
    assert ok2 is True
    assert "remover item 'a'" in msg2
    assert state["items"] == []

    ok3, _ = mgr.undo_last()
    assert ok3 is False

    # 6. Action journal and JSONL audit log contain structured entries including 'undone' and 'blocked'
    records = mgr.list_action_records(limit=10)
    assert any(r["action"] == "open_app" and r["autonomy"] == AUTONOMY_AVISA and r["undone"] is True for r in records)
    assert any(r["action"] == "volume" and r["autonomy"] == AUTONOMY_NUNCA and r["status"] == "blocked" for r in records)

    entries = audit.read_entries()
    assert any(e["status"] == "undone" and e["action"] == "open_app" for e in entries)
