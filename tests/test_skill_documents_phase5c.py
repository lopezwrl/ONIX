"""Tests for Phase 5C (Python side): DocumentSearchSkill (.txt/.md/.docx/.pdf), secret redaction, guardrails, and guest block."""

from __future__ import annotations

import sys
import zipfile
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from python.security.guardrails import (
    AUTONOMY_NUNCA,
    AuditLogger,
    AutonomyPolicy,
    GuardrailManager,
)
from python.skills import MultiStepRunner, SkillContext, SkillRegistry, SkillStep


def _create_minimal_docx(path: Path, text: str) -> None:
    doc_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f"<w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>"
    )
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("word/document.xml", doc_xml)


def test_document_search_skill_supports_txt_docx_pdf_redacts_secrets_and_blocks_guest(tmp_path: Path) -> None:
    docs_dir = tmp_path / "docs"
    docs_dir.mkdir()
    (docs_dir / ".git").mkdir()
    (docs_dir / "node_modules").mkdir()

    (docs_dir / "relatorio.md").write_text(
        "Relatório trimestral de vendas com token AIzaSyFakeKeyThatMustBeRedacted12345",
        encoding="utf-8",
    )
    _create_minimal_docx(docs_dir / "contrato.docx", "Contrato anual de consultoria tecnológica ONIX")
    (docs_dir / "resumo.pdf").write_bytes(b"%PDF-1.4\n(Fatura de energia outubro 2026)\n%%EOF")

    # Sensitive/ignored files that must be skipped
    (docs_dir / ".env").write_text("CONTRATO=segredo", encoding="utf-8")
    (docs_dir / "credentials.json").write_text('{"contrato": "secreto"}', encoding="utf-8")
    (docs_dir / ".git" / "ignored.txt").write_text("Contrato git", encoding="utf-8")

    registry = SkillRegistry()
    registry.discover()
    skill = registry.get("document_search")
    assert skill is not None

    cfg = {"security": {"allowlisted_folders": [str(docs_dir)]}}

    # 1. Guest blocked
    guest_res = skill.execute({"query": "contrato"}, SkillContext(config=cfg, actor_role="guest"))
    assert guest_res.ok is False
    assert "visitante" in guest_res.message.lower()

    # 2. Finds .docx cleanly and skips .env/credentials.json/.git
    owner_ctx = SkillContext(config=cfg, actor_role="owner")
    r_docx = skill.execute({"query": "consultoria tecnológica"}, owner_ctx)
    assert r_docx.ok is True
    assert r_docx.data is not None
    names = [m["file_name"] for m in r_docx.data["matches"]]
    assert names == ["contrato.docx"]

    # 3. Finds .pdf text literal fallback
    r_pdf = skill.execute({"query": "fatura de energia"}, owner_ctx)
    assert r_pdf.ok is True
    assert r_pdf.data is not None
    assert r_pdf.data["matches"][0]["file_name"] == "resumo.pdf"

    # 4. Redacts API key pattern inside matched .md snippet
    r_md = skill.execute({"query": "relatório trimestral"}, owner_ctx)
    assert r_md.ok is True
    assert "AIzaSyFakeKey" not in r_md.message
    assert "[REDACTED_API_KEY]" in r_md.message

    # 5. Respects AutonomyPolicy when owner tightens read_file to 'nunca'
    audit = AuditLogger(log_path=tmp_path / "audit.jsonl")
    policy = AutonomyPolicy(overrides={"read_file": AUTONOMY_NUNCA})
    mgr = GuardrailManager(audit_logger=audit, autonomy_policy=policy)
    runner = MultiStepRunner(registry=registry)
    blocked = runner.run(
        [SkillStep("document_search", {"query": "contrato"})],
        ctx=SkillContext(config=cfg, guardrails=mgr, actor_role="owner"),
    )
    assert blocked.ok is False
    assert "nunca" in blocked.message.lower()
