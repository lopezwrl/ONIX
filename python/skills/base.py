"""Base abstractions and auto-discovery registry for modular Ônix skills."""

from __future__ import annotations

import hashlib
import importlib
import importlib.util
import inspect
import sys
import unicodedata
from abc import ABC, abstractmethod
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from python.security.guardrails import RISK_FORBIDDEN, RISK_SAFE, RISK_SENSITIVE

_IGNORED_SKILL_FILES: frozenset[str] = frozenset({"__init__.py", "base.py", "runner.py"})
_BUILTIN_SKILLS_DIR = Path(__file__).resolve().parent
_VALID_RISKS: frozenset[str] = frozenset({RISK_SAFE, RISK_SENSITIVE, RISK_FORBIDDEN})


def _normalize_text(text: str) -> str:
    nfkd = unicodedata.normalize("NFKD", str(text or "").lower().strip())
    return "".join(ch for ch in nfkd if not unicodedata.combining(ch))


@dataclass
class SkillResult:
    """Standard result returned by all skills and the multi-step runner."""

    ok: bool
    message: str
    data: dict[str, Any] | None = None


@dataclass
class SkillContext:
    """Controlled runtime dependencies passed to skills during execution."""

    os_adapter: Any = None
    browser: Any = None
    computer_use: Any = None
    guardrails: Any = None
    audit_logger: Any = None
    emergency_controller: Any = None
    config: dict[str, Any] | None = None
    brain_client: Any = None
    actor_role: str = "owner"

    @property
    def is_stopped(self) -> bool:
        """Return True when the emergency stop controller is active."""
        controller = self.emergency_controller
        if controller is None and self.guardrails is not None:
            controller = getattr(self.guardrails, "emergency_controller", None)
        return bool(getattr(controller, "is_stopped", False))

    def resolve_audit_logger(self) -> Any:
        """Return the configured AuditLogger, falling back to guardrails' logger."""
        if self.audit_logger is not None:
            return self.audit_logger
        if self.guardrails is not None:
            return getattr(self.guardrails, "audit_logger", None)
        return None

    def resolve_emergency_controller(self) -> Any:
        """Return the configured EmergencyStopController, falling back to guardrails."""
        if self.emergency_controller is not None:
            return self.emergency_controller
        if self.guardrails is not None:
            return getattr(self.guardrails, "emergency_controller", None)
        return None


class Skill(ABC):
    """Abstract base class for plug-and-play Ônix skills."""

    name: str = ""
    description: str = ""
    phrases: tuple[str, ...] = ()
    risk: str = RISK_SAFE

    def get_action_info(self, args: dict[str, Any] | None = None) -> tuple[str, str]:
        """Return (action_name, risk_level) for guardrail verification."""
        declared_risk = str(getattr(self, "risk", RISK_SAFE) or RISK_SAFE).strip().lower()
        if declared_risk not in _VALID_RISKS:
            declared_risk = RISK_SENSITIVE
        return (self.name, declared_risk)

    def matches(self, text: str) -> bool:
        """Return True if any trigger phrase matches the normalized user text."""
        norm = _normalize_text(text)
        if not norm:
            return False
        for phrase in self.phrases:
            norm_phrase = _normalize_text(phrase)
            if norm_phrase and norm_phrase in norm:
                return True
        return False

    @abstractmethod
    def execute(self, args: dict[str, Any], ctx: SkillContext) -> SkillResult:
        """Execute this skill with parsed arguments and runtime context."""


def _load_module_from_path(file_path: Path, is_builtin_dir: bool) -> Any:
    if is_builtin_dir:
        module_name = f"python.skills.{file_path.stem}"
        return importlib.import_module(module_name)

    path_hash = hashlib.sha1(str(file_path.resolve()).encode("utf-8")).hexdigest()[:12]
    module_name = f"_onix_custom_skill_{path_hash}_{file_path.stem}"
    spec = importlib.util.spec_from_file_location(module_name, file_path)
    if spec is None or spec.loader is None:
        raise ImportError(f"Não foi possível carregar o módulo de skill: {file_path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    try:
        spec.loader.exec_module(module)
    except Exception:
        sys.modules.pop(module_name, None)
        raise
    return module


class SkillRegistry:
    """Auto-discovers and indexes Skill plugins from a directory."""

    def __init__(self) -> None:
        self._skills: dict[str, Skill] = {}

    def register(self, skill: Skill) -> None:
        """Register a concrete Skill instance by its normalized name."""
        if not isinstance(skill, Skill):
            raise TypeError("Objeto registrado deve herdar de Skill.")
        key = str(getattr(skill, "name", "") or "").strip().lower()
        if not key:
            raise ValueError(f"Skill '{type(skill).__name__}' deve definir 'name' não vazio.")
        self._skills[key] = skill

    def get(self, name: str) -> Skill | None:
        """Return a registered skill by name (case-insensitive)."""
        key = str(name or "").strip().lower()
        return self._skills.get(key)

    def list_skills(self) -> list[Skill]:
        """Return all registered skills sorted by name."""
        return [self._skills[k] for k in sorted(self._skills)]

    def names(self) -> list[str]:
        """Return sorted list of registered skill names."""
        return sorted(self._skills)

    def find_by_phrase(self, text: str) -> Skill | None:
        """Return the first registered skill whose phrases match the text."""
        for skill in self.list_skills():
            if skill.matches(text):
                return skill
        return None

    def discover(self, skills_dir: str | Path | None = None) -> list[Skill]:
        """Automatically discover and register all Skill subclasses in *.py files."""
        target_dir = Path(skills_dir) if skills_dir is not None else _BUILTIN_SKILLS_DIR
        if not target_dir.is_dir():
            return []

        is_builtin = target_dir.resolve() == _BUILTIN_SKILLS_DIR.resolve()
        discovered: list[Skill] = []

        for file_path in sorted(target_dir.glob("*.py")):
            if file_path.name in _IGNORED_SKILL_FILES or file_path.name.startswith("_"):
                continue
            module = _load_module_from_path(file_path, is_builtin_dir=is_builtin)
            for obj in vars(module).values():
                if (
                    inspect.isclass(obj)
                    and issubclass(obj, Skill)
                    and obj is not Skill
                    and not inspect.isabstract(obj)
                    and obj.__module__ == module.__name__
                ):
                    skill_name = str(getattr(obj, "name", "") or "").strip()
                    if not skill_name:
                        continue
                    instance = obj()
                    self.register(instance)
                    discovered.append(instance)

        return discovered

    def __len__(self) -> int:
        return len(self._skills)

    def __contains__(self, name: object) -> bool:
        if not isinstance(name, str):
            return False
        return name.strip().lower() in self._skills

    def __iter__(self) -> Iterator[Skill]:
        return iter(self.list_skills())
