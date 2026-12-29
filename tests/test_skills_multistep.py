"""Tests for modular skills discovery, built-in skills, MultiStepRunner, and default log paths."""

from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from python.ai.computer_use import _configure_computer_use_logger
from python.ai.gemini_live import _configure_live_logger
from python.security.guardrails import (
    AuditLogger,
    EmergencyStopController,
    GuardrailManager,
)
from python.skills import (
    MultiStepRunner,
    SkillContext,
    SkillRegistry,
    SkillResult,
    SkillStep,
    parse_multistep_command,
)


class FakeOSAdapter:
    def __init__(self) -> None:
        self.calls: list[tuple[str, object]] = []

    def open_app(self, target: str) -> SimpleNamespace:
        self.calls.append(("open_app", target))
        return SimpleNamespace(ok=True, message=f"Abrindo {target}.", data={"target": target})

    def close_app(self, name: str) -> SimpleNamespace:
        self.calls.append(("close_app", name))
        return SimpleNamespace(ok=True, message=f"Fechando {name}.", data={"name": name})

    def open_folder(self, path: str) -> SimpleNamespace:
        self.calls.append(("open_folder", path))
        return SimpleNamespace(ok=True, message=f"Pasta {path} aberta.", data={"path": path})

    def window_action(self, action: str) -> SimpleNamespace:
        self.calls.append(("window_action", action))
        return SimpleNamespace(ok=True, message=f"Janela: {action}.", data={"action": action})

    def list_windows(self) -> SimpleNamespace:
        self.calls.append(("list_windows", None))
        return SimpleNamespace(ok=True, message="2 janelas.", data={"windows": ["Notas", "Brave"]})

    def get_system_info(self) -> SimpleNamespace:
        self.calls.append(("get_system_info", None))
        return SimpleNamespace(
            ok=True,
            message="Sistema Windows 11",
            data={"platform": "Windows", "cpu_count": 8},
        )


class FakeBrowser:
    def __init__(self, *, fail_on: str | None = None) -> None:
        self.calls: list[tuple[str, object]] = []
        self.fail_on = fail_on

    def open_url(self, url: str) -> SimpleNamespace:
        self.calls.append(("open_url", url))
        if self.fail_on == "open_url":
            return SimpleNamespace(ok=False, message="Falha ao abrir URL.", data=None)
        return SimpleNamespace(ok=True, message=f"Navegação concluída: {url}", data={"url": url})

    def search(self, query: str, engine: str = "google") -> SimpleNamespace:
        self.calls.append(("search", (query, engine)))
        if self.fail_on == "search":
            return SimpleNamespace(ok=False, message="Falha na busca.", data=None)
        return SimpleNamespace(
            ok=True,
            message=f"Pesquisa '{query}' em {engine}.",
            data={"query": query, "engine": engine},
        )

    def list_tabs(self) -> SimpleNamespace:
        self.calls.append(("list_tabs", None))
        return SimpleNamespace(ok=True, message="1 aba.", data={"tabs": [{"index": 0}]})

    def switch_tab(self, target: int | str) -> SimpleNamespace:
        self.calls.append(("switch_tab", target))
        return SimpleNamespace(ok=True, message=f"Aba {target}.", data={"target": target})

    def new_tab(self, url: str | None = None) -> SimpleNamespace:
        self.calls.append(("new_tab", url))
        return SimpleNamespace(ok=True, message="Nova aba.", data={"url": url})

    def close_tab(self, index: int | None = None) -> SimpleNamespace:
        self.calls.append(("close_tab", index))
        return SimpleNamespace(ok=True, message="Aba fechada.", data={"index": index})

    def read_page_text(self, max_chars: int = 4000) -> SimpleNamespace:
        self.calls.append(("read_page_text", max_chars))
        return SimpleNamespace(ok=True, message="Texto lido.", data={"text": "conteúdo"})

    def click_selector(self, selector: str) -> SimpleNamespace:
        self.calls.append(("click_selector", selector))
        if self.fail_on == "click_selector":
            return SimpleNamespace(ok=False, message="Elemento não encontrado.", data=None)
        return SimpleNamespace(ok=True, message=f"Clique em {selector}.", data={"selector": selector})


class FakeComputerUse:
    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []

    def run(self, goal: str, mode: str = "desktop", max_steps: int | None = None) -> SimpleNamespace:
        self.calls.append({"goal": goal, "mode": mode, "max_steps": max_steps})
        return SimpleNamespace(
            ok=True,
            message=f"Tarefa visual concluída: {goal}",
            steps_taken=2,
            actions=[{"name": "click_at"}],
            stopped=False,
        )


def test_registry_discovers_builtin_and_dynamic_tmp_skill(tmp_path: Path) -> None:
    builtin_registry = SkillRegistry()
    builtin_registry.discover()
    assert {
        "app_control",
        "browser_nav",
        "calendar",
        "dictation",
        "media_youtube",
        "screen_vision",
        "system_info",
        "window_management",
    }.issubset(set(builtin_registry.names()))

    # Criar nova skill dinamicamente em tmp_path sem editar nenhum arquivo central
    plugin_file = tmp_path / "saudacao_dinamica.py"
    plugin_file.write_text(
        "\n".join(
            [
                "from python.skills.base import Skill, SkillContext, SkillResult",
                "",
                "class SaudacaoDinamicaSkill(Skill):",
                '    name = "saudacao_dinamica"',
                '    description = "Skill criada dinamicamente em disco"',
                '    phrases = ("dar oi",)',
                '    risk = "safe"',
                "",
                "    def execute(self, args: dict, ctx: SkillContext) -> SkillResult:",
                '        nome = args.get("nome", "Loreny")',
                '        return SkillResult(ok=True, message=f"Oi, {nome}!", data={"nome": nome})',
                "",
            ]
        ),
        encoding="utf-8",
    )
    # Arquivos privados ou utilitários ignorados devem ser pulados
    (tmp_path / "__init__.py").write_text("", encoding="utf-8")
    (tmp_path / "_helper.py").write_text("X = 1\n", encoding="utf-8")

    dynamic_registry = SkillRegistry()
    discovered = dynamic_registry.discover(tmp_path)
    assert len(discovered) == 1
    assert "saudacao_dinamica" in dynamic_registry
    skill = dynamic_registry.get("saudacao_dinamica")
    assert skill is not None
    res = skill.execute({"nome": "Ônix"}, SkillContext())
    assert isinstance(res, SkillResult)
    assert res.ok is True
    assert res.message == "Oi, Ônix!"


def test_all_initial_skills_with_mocks() -> None:
    registry = SkillRegistry()
    registry.discover()

    fake_os = FakeOSAdapter()
    fake_browser = FakeBrowser()
    fake_cu = FakeComputerUse()
    ctx = SkillContext(os_adapter=fake_os, browser=fake_browser, computer_use=fake_cu)

    # 1. app_control
    app_skill = registry.get("app_control")
    assert app_skill is not None
    assert app_skill.execute({"action": "open", "target": "notepad.exe"}, ctx).ok is True
    assert app_skill.execute({"action": "open_folder", "target": "C:/Projetos"}, ctx).ok is True
    assert app_skill.execute({"action": "close", "target": "notepad.exe"}, ctx).ok is True
    assert ("open_app", "notepad.exe") in fake_os.calls
    assert ("open_folder", "C:/Projetos") in fake_os.calls
    assert ("close_app", "notepad.exe") in fake_os.calls

    # 2. window_management
    win_skill = registry.get("window_management")
    assert win_skill is not None
    for act in ("minimize", "maximize", "restore", "switch", "desktop", "close_window"):
        assert win_skill.execute({"action": act}, ctx).ok is True
        assert ("window_action", act) in fake_os.calls
    assert win_skill.execute({"action": "list"}, ctx).ok is True
    assert ("list_windows", None) in fake_os.calls

    # 3. browser_nav
    browser_skill = registry.get("browser_nav")
    assert browser_skill is not None
    assert browser_skill.execute({"action": "open_url", "url": "https://example.com"}, ctx).ok is True
    assert browser_skill.execute({"action": "search", "query": "python", "engine": "google"}, ctx).ok is True
    assert browser_skill.execute({"action": "list_tabs"}, ctx).ok is True
    assert browser_skill.execute({"action": "switch_tab", "target": 0}, ctx).ok is True
    assert browser_skill.execute({"action": "new_tab", "url": "https://python.org"}, ctx).ok is True
    assert browser_skill.execute({"action": "close_tab", "index": 0}, ctx).ok is True
    assert browser_skill.execute({"action": "read_page", "max_chars": 500}, ctx).ok is True

    # 4. media_youtube
    yt_skill = registry.get("media_youtube")
    assert yt_skill is not None
    assert yt_skill.execute({"action": "open", "service": "youtube_music"}, ctx).ok is True
    assert ("open_url", "https://music.youtube.com") in fake_browser.calls
    play_res = yt_skill.execute({"action": "play", "query": "lo-fi", "service": "youtube"}, ctx)
    assert play_res.ok is True
    assert ("search", ("lo-fi", "youtube")) in fake_browser.calls

    # 5. screen_vision
    vision_skill = registry.get("screen_vision")
    assert vision_skill is not None
    vision_res = vision_skill.execute({"goal": "Clicar no botão play", "mode": "browser", "max_steps": 3}, ctx)
    assert vision_res.ok is True
    assert fake_cu.calls[0] == {"goal": "Clicar no botão play", "mode": "browser", "max_steps": 3}

    # 6. system_info
    sys_skill = registry.get("system_info")
    assert sys_skill is not None
    time_res = sys_skill.execute({"kind": "time"}, ctx)
    assert time_res.ok is True and "time" in (time_res.data or {})
    date_res = sys_skill.execute({"kind": "date"}, ctx)
    assert date_res.ok is True and "date" in (date_res.data or {})
    info_res = sys_skill.execute({"kind": "system"}, ctx)
    assert info_res.ok is True and (info_res.data or {}).get("platform") == "Windows"


def test_multistep_runner_youtube_sequence_and_audit(tmp_path: Path) -> None:
    audit = AuditLogger(log_path=tmp_path / "logs" / "actions_audit.jsonl")
    emergency = EmergencyStopController(audit_logger=audit)
    guardrails = GuardrailManager(audit_logger=audit, emergency_controller=emergency)
    fake_browser = FakeBrowser()
    ctx = SkillContext(
        browser=fake_browser,
        guardrails=guardrails,
        audit_logger=audit,
        emergency_controller=emergency,
    )

    steps = parse_multistep_command("abre o YouTube, procura lo-fi e coloca para tocar")
    assert len(steps) == 3
    assert [s.skill_name for s in steps] == ["media_youtube", "media_youtube", "media_youtube"]

    runner = MultiStepRunner()
    res = runner.run(steps, ctx)
    assert res.ok is True
    assert res.data is not None
    assert res.data["completed_steps"] == 3
    assert res.data["total_steps"] == 3
    assert fake_browser.calls == [
        ("open_url", "https://www.youtube.com"),
        ("search", ("lo-fi", "youtube")),
        ("click_selector", "ytd-video-renderer a#video-title"),
    ]

    entries = audit.read_entries()
    assert len(entries) == 3
    assert all(e["status"] == "executed" for e in entries)


def test_parse_multistep_command_splits_conversational_clauses_without_breaking_queries() -> None:
    steps = parse_multistep_command("abre o bloco de notas e me diga as horas")
    assert [s.skill_name for s in steps] == ["app_control", "system_info"]
    assert steps[0].args == {"action": "open", "target": "bloco de notas"}
    assert steps[1].args == {"kind": "time"}

    steps_time = parse_multistep_command("abre a calculadora e que horas são")
    assert [s.skill_name for s in steps_time] == ["app_control", "system_info"]
    assert steps_time[0].args == {"action": "open", "target": "calculadora"}
    assert steps_time[1].args == {"kind": "time"}

    steps_tabs = parse_multistep_command("abre o bloco de notas e quais abas estão abertas")
    assert [s.skill_name for s in steps_tabs] == ["app_control", "browser_nav"]
    assert steps_tabs[1].args == {"action": "list_tabs"}

    steps_vision = parse_multistep_command("abre o bloco de notas e olhe a tela")
    assert [s.skill_name for s in steps_vision] == ["app_control", "screen_vision"]

    # Não deve quebrar buscas ou nomes compostos que contenham " e "
    steps_query = parse_multistep_command("procura lo-fi e jazz no youtube")
    assert len(steps_query) == 1
    assert steps_query[0].skill_name == "media_youtube"
    assert steps_query[0].args == {"action": "search", "query": "lo-fi e jazz", "service": "youtube"}


def test_multistep_runner_blocks_sensitive_step_when_denied(tmp_path: Path) -> None:
    audit = AuditLogger(log_path=tmp_path / "logs" / "actions_audit.jsonl")
    emergency = EmergencyStopController(audit_logger=audit)
    guardrails = GuardrailManager(
        audit_logger=audit,
        emergency_controller=emergency,
        on_confirm=lambda _action, _args: False,
    )
    fake_os = FakeOSAdapter()
    ctx = SkillContext(
        os_adapter=fake_os,
        guardrails=guardrails,
        audit_logger=audit,
        emergency_controller=emergency,
    )

    runner = MultiStepRunner()
    steps = [
        SkillStep("app_control", {"action": "open", "target": "notepad.exe"}, "Abrir bloco de notas"),
        SkillStep("app_control", {"action": "close", "target": "notepad.exe"}, "Fechar bloco de notas"),
    ]
    res = runner.run(steps, ctx)
    assert res.ok is False
    assert res.data is not None
    assert res.data["completed_steps"] == 1
    assert res.data["blocked"] is True
    assert ("open_app", "notepad.exe") in fake_os.calls
    assert ("close_app", "notepad.exe") not in fake_os.calls

    entries = audit.read_entries()
    assert any(e["action"] == "close_app" and e["status"] == "denied" for e in entries)


def test_multistep_runner_stops_immediately_on_emergency(tmp_path: Path) -> None:
    audit = AuditLogger(log_path=tmp_path / "logs" / "actions_audit.jsonl")
    emergency = EmergencyStopController(audit_logger=audit)
    guardrails = GuardrailManager(audit_logger=audit, emergency_controller=emergency)

    class TriggerOnSearchBrowser(FakeBrowser):
        def search(self, query: str, engine: str = "google") -> SimpleNamespace:
            res = super().search(query, engine=engine)
            emergency.trigger(reason="para tudo")
            return res

    fake_browser = TriggerOnSearchBrowser()
    ctx = SkillContext(
        browser=fake_browser,
        guardrails=guardrails,
        audit_logger=audit,
        emergency_controller=emergency,
    )

    steps = parse_multistep_command("abre o YouTube, procura lo-fi e coloca para tocar")
    runner = MultiStepRunner()
    res = runner.run(steps, ctx)

    assert res.ok is False
    assert res.data is not None
    assert res.data["stopped"] is True
    assert res.data["completed_steps"] == 2
    # Terceira etapa (click_selector) nunca pode ser executada após parada de emergência
    assert all(call[0] != "click_selector" for call in fake_browser.calls)


def test_default_log_paths_point_to_repo_logs_regardless_of_cwd(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.chdir(tmp_path)
    expected_logs_dir = (ROOT_DIR / "logs").resolve()

    audit = AuditLogger()
    assert audit.log_path.resolve().parent == expected_logs_dir
    assert not (tmp_path / "logs").exists()

    live_log = _configure_live_logger()
    cu_log = _configure_computer_use_logger()
    live_paths = [
        Path(h.baseFilename).resolve()
        for h in live_log.handlers
        if hasattr(h, "baseFilename")
    ]
    cu_paths = [
        Path(h.baseFilename).resolve()
        for h in cu_log.handlers
        if hasattr(h, "baseFilename")
    ]
    assert expected_logs_dir / "gemini_live.log" in live_paths
    assert expected_logs_dir / "computer_use.log" in cu_paths
    assert not (tmp_path / "logs").exists()


def test_etapa3_music_random_playlist_summary_and_dictation() -> None:
    from types import SimpleNamespace
    from python.skills.media_youtube import MediaYouTubeSkill
    from python.skills.browser_nav import BrowserNavSkill
    from python.skills.dictation import DictationSkill

    class FakeBrowser:
        def __init__(self) -> None:
            self.actions: list[tuple[str, object]] = []
        def open_url(self, url: str):
            self.actions.append(("open_url", url))
            return SimpleNamespace(ok=True, message=f"Aberto {url}", data={"url": url})
        def search(self, query: str, engine: str = "google"):
            self.actions.append(("search", (query, engine)))
            return SimpleNamespace(ok=True, message="Busca ok", data={"query": query, "engine": engine})
        def click_selector(self, selector: str):
            self.actions.append(("click", selector))
            return SimpleNamespace(ok=True, message="Play ok", data={"selector": selector})
        def read_page_text(self, max_chars: int = 4000):
            del max_chars
            return SimpleNamespace(
                ok=True,
                message="Lido",
                data={"text": "Python é uma linguagem versátil e popular. Ela é usada em IA e automação. Muito produtiva."},
            )

    class FakeOS:
        def __init__(self) -> None:
            self.keys: list[str] = []
            self.typed: list[str] = []
        def media_key(self, action: str) -> bool:
            self.keys.append(action)
            return True
        def type_text(self, text: str) -> bool:
            self.typed.append(text)
            return True

    browser = FakeBrowser()
    os_adp = FakeOS()
    ctx = SkillContext(browser=browser, os_adapter=os_adp)

    yt = MediaYouTubeSkill()
    r_rand = yt.execute({"action": "random_music"}, ctx)
    assert r_rand.ok and "YouTube Music" in r_rand.message
    r_pl = yt.execute({"action": "random_playlist"}, ctx)
    assert r_pl.ok and "playlist" in r_pl.message.lower()
    r_next = yt.execute({"action": "next"}, ctx)
    assert r_next.ok and os_adp.keys == ["next"]

    nav = BrowserNavSkill()
    r_sum = nav.execute({"action": "search_and_summarize", "query": "Python"}, ctx)
    assert r_sum.ok and "Python é uma linguagem versátil" in r_sum.message

    dic = DictationSkill()
    assert dic.execute({"action": "start"}, ctx).data["controlAction"] == "dictation_on"
    assert dic.execute({"action": "pause"}, ctx).data["controlAction"] == "dictation_pause"
    assert dic.execute({"action": "stop"}, ctx).data["controlAction"] == "dictation_off"
    assert dic.execute({"action": "type_text", "text": "olá mundo"}, ctx).ok
    assert os_adp.typed == ["olá mundo "]

