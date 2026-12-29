"""Local document search skill (.txt, .md, .csv, .json, .docx, optional .pdf).

Runs 100% locally inside allowlisted directories, skips hidden/secret files,
redacts secrets, sanitizes untrusted snippets against prompt injection, and
blocks guest mode.
"""

from __future__ import annotations

import os
import re
import unicodedata
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any

from python.security.guardrails import (
    RISK_SAFE,
    redact_secrets,
    sanitize_untrusted_text,
)
from python.skills.base import Skill, SkillContext, SkillResult

_TEXT_EXTENSIONS: frozenset[str] = frozenset({".txt", ".md", ".markdown", ".csv", ".json", ".log", ".rst"})
_SUPPORTED_EXTENSIONS: frozenset[str] = _TEXT_EXTENSIONS | {".docx", ".pdf"}
_IGNORED_DIRS: frozenset[str] = frozenset(
    {
        ".git",
        ".svn",
        ".hg",
        "node_modules",
        ".venv",
        "venv",
        "__pycache__",
        "dist",
        "build",
        ".ssh",
        ".gnupg",
        ".aws",
        "appdata",
    }
)
_FORBIDDEN_NAME_RE = re.compile(
    r"(?:^\.env(?:\.|$)|secret|credential|private[_-]?key|id_rsa|token.*\.json$|\.(?:pem|key|enc|db|sqlite|sqlite3|pfx|p12)$)",
    re.IGNORECASE,
)


def _norm_pt(text: str) -> str:
    nfkd = unicodedata.normalize("NFKD", str(text or "").lower().strip())
    return "".join(ch for ch in nfkd if not unicodedata.combining(ch))


def _tokenize(text: str) -> list[str]:
    norm = _norm_pt(text)
    toks = re.findall(r"[a-z0-9]{2,}", norm)
    return list(dict.fromkeys(toks))


def _read_docx_text(file_path: Path) -> str:
    try:
        with zipfile.ZipFile(file_path, "r") as zf:
            xml_bytes = zf.read("word/document.xml")
        root = ET.fromstring(xml_bytes)
        parts = [elem.text for elem in root.iter() if elem.text and elem.tag.endswith("}t")]
        return " ".join(parts)
    except Exception:
        return ""


def _read_pdf_text(file_path: Path) -> str:
    try:
        import pypdf  # type: ignore[import-not-found]

        reader = pypdf.PdfReader(str(file_path))
        return "\n".join((page.extract_text() or "") for page in reader.pages[:25])
    except Exception:
        pass
    # Lightweight fallback for uncompressed text literals in simple PDFs
    try:
        raw = file_path.read_bytes().decode("latin-1", errors="ignore")
        literals = re.findall(r"\(([^()]{3,200})\)", raw)
        return " ".join(literals[:500])
    except Exception:
        return ""


def _extract_document_text(file_path: Path) -> str:
    ext = file_path.suffix.lower()
    if ext in _TEXT_EXTENSIONS:
        try:
            return file_path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            return ""
    if ext == ".docx":
        return _read_docx_text(file_path)
    if ext == ".pdf":
        return _read_pdf_text(file_path)
    return ""


def _resolve_allowed_dirs(config: dict[str, Any] | None = None, explicit_dirs: list[str | Path] | None = None) -> list[Path]:
    raw_dirs: list[str | Path] = []
    if explicit_dirs:
        raw_dirs.extend(explicit_dirs)
    elif isinstance(config, dict):
        sec_dirs = config.get("security", {}).get("allowlisted_folders", [])
        doc_dirs = config.get("documents", {}).get("search_dirs", [])
        if isinstance(sec_dirs, list):
            raw_dirs.extend(sec_dirs)
        if isinstance(doc_dirs, list):
            raw_dirs.extend(doc_dirs)

    if not raw_dirs:
        home = Path.home()
        raw_dirs = [
            home / "Documents",
            home / "Documentos",
            home / "OneDrive" / "Documents",
            home / "OneDrive" / "Documentos",
        ]

    resolved: list[Path] = []
    seen: set[Path] = set()
    for item in raw_dirs:
        p = Path(str(item)).expanduser().resolve()
        if p.is_dir() and p not in seen:
            seen.add(p)
            resolved.append(p)
    return resolved


def _is_within_roots(candidate: Path, roots: list[Path]) -> bool:
    try:
        resolved = candidate.resolve()
    except OSError:
        return False
    for root in roots:
        if resolved == root or root in resolved.parents:
            return True
    return False


def _make_safe_snippet(content: str, tokens: list[str], max_chars: int = 160) -> str:
    compact = re.sub(r"\s+", " ", content).strip()
    if not compact:
        return ""
    norm = _norm_pt(compact)
    hit_idx = -1
    for tok in tokens:
        idx = norm.find(tok)
        if idx >= 0:
            hit_idx = idx
            break
    start = max(0, hit_idx - 40) if hit_idx >= 0 else 0
    raw_slice = compact[start : start + max_chars]
    redacted = str(redact_secrets(raw_slice))
    return sanitize_untrusted_text(redacted, max_chars=max_chars, wrap_as_data=False)


def search_local_documents(
    query: str,
    *,
    search_dirs: list[str | Path] | None = None,
    config: dict[str, Any] | None = None,
    max_files: int = 300,
    max_file_bytes: int = 2 * 1024 * 1024,
    max_depth: int = 4,
    max_results: int = 5,
) -> dict[str, Any]:
    """Search local documents safely within allowed folders."""
    norm_q = _norm_pt(query)
    tokens = _tokenize(query)
    if not norm_q or not tokens:
        return {"matches": [], "scanned_files": 0, "searched_dirs": []}

    roots = _resolve_allowed_dirs(config=config, explicit_dirs=search_dirs)
    if not roots:
        return {"matches": [], "scanned_files": 0, "searched_dirs": []}

    scanned = 0
    matches: list[dict[str, Any]] = []

    for root in roots:
        for dirpath, dirnames, filenames in os.walk(root):
            cur_dir = Path(dirpath)
            rel_depth = len(cur_dir.relative_to(root).parts) if cur_dir != root else 0
            dirnames[:] = [
                d for d in dirnames
                if not d.startswith(".") and d.lower() not in _IGNORED_DIRS and rel_depth < max_depth
            ]
            for fname in filenames:
                if scanned >= max_files:
                    break
                if fname.startswith(".") or _FORBIDDEN_NAME_RE.search(fname):
                    continue
                fpath = cur_dir / fname
                if fpath.suffix.lower() not in _SUPPORTED_EXTENSIONS:
                    continue
                if not _is_within_roots(fpath, roots):
                    continue
                try:
                    size = fpath.stat().st_size
                except OSError:
                    continue
                if size <= 0 or size > max_file_bytes:
                    continue

                scanned += 1
                text = _extract_document_text(fpath)
                norm_name = _norm_pt(fname)
                norm_body = _norm_pt(text)
                score = 0.0
                hits = 0
                for tok in tokens:
                    if tok in norm_name:
                        score += 2.5
                        hits += 1
                    elif tok in norm_body:
                        score += 1.0
                        hits += 1
                if norm_q in norm_body or norm_q in norm_name:
                    score += 2.0

                if hits > 0:
                    matches.append(
                        {
                            "file_name": fname,
                            "file_path": str(fpath),
                            "score": score,
                            "snippet": _make_safe_snippet(text, tokens),
                        }
                    )
            if scanned >= max_files:
                break

    matches.sort(key=lambda item: (-float(item["score"]), str(item["file_name"])))
    return {
        "matches": matches[:max_results],
        "scanned_files": scanned,
        "searched_dirs": [str(r) for r in roots],
    }


class DocumentSearchSkill(Skill):
    name = "document_search"
    description = "Busca termos localmente em documentos autorizados (.txt, .md, .csv, .json, .docx, .pdf)."
    phrases = (
        "buscar nos documentos",
        "procurar nos documentos",
        "pesquisar nos meus documentos",
        "procurar documento",
        "encontrar documento",
        "buscar nos arquivos",
    )
    risk = RISK_SAFE

    def get_action_info(self, args: dict[str, Any] | None = None) -> tuple[str, str]:
        del args
        return ("read_file", RISK_SAFE)

    def execute(self, args: dict[str, Any], ctx: SkillContext) -> SkillResult:
        if ctx.actor_role == "guest":
            return SkillResult(
                ok=False,
                message="Modo visitante ativo: a busca em documentos é restrita ao dono.",
                data={"blocked": True, "reason": "guest_mode"},
            )

        query = str(args.get("query", "")).strip()
        if not query:
            return SkillResult(
                ok=False,
                message="Informe qual palavra ou assunto você quer procurar nos documentos.",
            )

        explicit_dirs = args.get("search_dirs")
        dir_list = explicit_dirs if isinstance(explicit_dirs, list) else None
        doc_cfg = (ctx.config or {}).get("documents", {}) if isinstance(ctx.config, dict) else {}

        res = search_local_documents(
            query,
            search_dirs=dir_list,
            config=ctx.config,
            max_files=int(doc_cfg.get("max_files", 300)),
            max_file_bytes=int(doc_cfg.get("max_file_size_kb", 2048)) * 1024,
            max_depth=int(doc_cfg.get("max_depth", 4)),
            max_results=int(args.get("max_results", doc_cfg.get("max_results", 5))),
        )
        matches = res["matches"]
        if not matches:
            return SkillResult(
                ok=True,
                message=f"Não encontrei nada sobre '{query}' nos {res['scanned_files']} documento(s) analisados.",
                data=res,
            )

        preview = "; ".join(f"{m['file_name']}: {m['snippet']}" for m in matches[:3])
        return SkillResult(
            ok=True,
            message=f"Encontrei {len(matches)} documento(s) sobre '{query}': {preview}.",
            data=res,
        )
