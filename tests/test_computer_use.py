"""Unit tests for Etapa 5: Gemini Computer Use agent, safety, pruning, and coordinates."""

from __future__ import annotations

import json
import sys
import threading
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from google.genai import types

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from python.ai import (
    DEFAULT_COMPUTER_USE_MODEL,
    MAX_RECENT_TURN_WITH_SCREENSHOTS,
    ComputerUseAgent,
    ComputerUseResult,
    denormalize_coord,
    prune_old_screenshots,
)
from python.browser import BrowserResult
from python.os_layer import OSResult


class FakeOSAdapter:
    """In-memory mock OSAdapter recording all mouse/keyboard actions."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, Any]] = []

    def mouse_click(
        self,
        x: int | None = None,
        y: int | None = None,
        button: str = "left",
        clicks: int = 1,
    ) -> OSResult:
        self.calls.append(("mouse_click", {"x": x, "y": y, "button": button, "clicks": clicks}))
        return OSResult(ok=True, message="Clique ok")

    def mouse_move(self, x: int, y: int) -> OSResult:
        self.calls.append(("mouse_move", {"x": x, "y": y}))
        return OSResult(ok=True, message="Move ok")

    def mouse_scroll(
        self,
        clicks: int,
        x: int | None = None,
        y: int | None = None,
    ) -> OSResult:
        self.calls.append(("mouse_scroll", {"clicks": clicks, "x": x, "y": y}))
        return OSResult(ok=True, message="Scroll ok")

    def type_text(self, text: str, interval: float = 0.01) -> OSResult:
        self.calls.append(("type_text", {"text": text, "interval": interval}))
        return OSResult(ok=True, message="Type ok")

    def press_hotkey(self, *keys: str) -> OSResult:
        self.calls.append(("press_hotkey", list(keys)))
        return OSResult(ok=True, message="Hotkey ok")


class FakeBrowser:
    """In-memory mock browser controller supporting screenshot_bytes and open_url."""

    def __init__(self) -> None:
        self.opened_urls: list[str] = []
        self.screenshot_count = 0
        self.is_started = True
        self._active_index = 0
        self._pages = [SimpleNamespace(url="https://example.com")]

    def screenshot_bytes(self, full_page: bool = False) -> BrowserResult:
        self.screenshot_count += 1
        return BrowserResult(
            ok=True,
            message="ok",
            data={
                "bytes": b"\x89PNG\r\n\x1a\nfake-browser-png",
                "width": 1280,
                "height": 720,
            },
        )

    def open_url(self, url: str) -> BrowserResult:
        self.opened_urls.append(url)
        self._pages[0].url = url
        return BrowserResult(ok=True, message="navigated", data={"url": url})


class FakeModelsAPI:
    """Mock client.models returning scripted responses and recording requests."""

    def __init__(self, responses: list[Any] | Any) -> None:
        self._responses = list(responses) if isinstance(responses, list) else responses
        self.requests: list[dict[str, Any]] = []

    def generate_content(
        self,
        *,
        model: str,
        contents: list[Any],
        config: Any,
    ) -> Any:
        self.requests.append({"model": model, "contents": contents, "config": config})
        if callable(self._responses):
            return self._responses(len(self.requests), model, contents, config)
        if not self._responses:
            return _make_text_response("Concluído")
        item = self._responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


class FakeClient:
    """Mock google.genai.Client."""

    def __init__(self, responses: list[Any] | Any) -> None:
        self.models = FakeModelsAPI(responses)


def _make_fc_response(
    calls: list[tuple[str, dict[str, Any]]],
    text: str | None = None,
) -> types.GenerateContentResponse:
    parts: list[types.Part] = []
    if text:
        parts.append(types.Part(text=text))
    for idx, (name, args) in enumerate(calls):
        parts.append(
            types.Part(
                function_call=types.FunctionCall(id=f"call_{idx}", name=name, args=args)
            )
        )
    return SimpleNamespace(
        candidates=[SimpleNamespace(content=types.Content(role="model", parts=parts))]
    )


def _make_text_response(text: str) -> Any:
    return SimpleNamespace(
        candidates=[
            SimpleNamespace(
                content=types.Content(role="model", parts=[types.Part(text=text)])
            )
        ]
    )


def _load_default_config() -> dict[str, Any]:
    cfg_path = ROOT_DIR / "config" / "default.json"
    return json.loads(cfg_path.read_text(encoding="utf-8"))


def test_denormalize_coord_clamping_and_scaling() -> None:
    assert denormalize_coord(0, 1920) == 0
    assert denormalize_coord(500, 1920) == 960
    assert denormalize_coord(1000, 1920) == 1919
    assert denormalize_coord(1500, 1920) == 1919
    assert denormalize_coord(-50, 1080) == 0
    assert denormalize_coord(250, 1000) == 250
    assert denormalize_coord(500, 0) == 0


def test_prune_old_screenshots_keeps_max_recent_images_and_preserves_text() -> None:
    assert MAX_RECENT_TURN_WITH_SCREENSHOTS == 3
    contents: list[types.Content] = []
    for i in range(6):
        contents.append(
            types.Content(
                role="user",
                parts=[
                    types.Part(text=f"passo {i}"),
                    types.Part(
                        function_response=types.FunctionResponse(
                            name="click",
                            response={"ok": True, "step": i},
                            parts=[
                                types.FunctionResponsePart(
                                    inline_data=types.FunctionResponseBlob(
                                        mime_type="image/png",
                                        data=f"png-{i}".encode(),
                                    )
                                )
                            ],
                        )
                    ),
                    types.Part.from_bytes(data=f"raw-{i}".encode(), mime_type="image/png"),
                ],
            )
        )
        contents.append(
            types.Content(
                role="model",
                parts=[types.Part(text=f"resposta {i}")],
            )
        )

    pruned = prune_old_screenshots(contents, max_recent=3)

    user_turns = [c for c in pruned if c.role == "user"]
    assert len(user_turns) == 6

    turns_with_images = 0
    for idx, turn in enumerate(user_turns):
        texts = [p.text for p in turn.parts if getattr(p, "text", None)]
        assert f"passo {idx}" in texts
        fr_parts = [p.function_response for p in turn.parts if getattr(p, "function_response", None)]
        assert len(fr_parts) == 1
        assert fr_parts[0].response == {"ok": True, "step": idx}

        has_inline = any(getattr(p, "inline_data", None) is not None for p in turn.parts)
        has_fr_img = bool(fr_parts[0].parts)
        if has_inline or has_fr_img:
            turns_with_images += 1
            assert idx >= 3
        else:
            assert idx < 3

    assert turns_with_images == 3


def test_config_includes_prompt_injection_detection_and_default_json() -> None:
    cfg = _load_default_config()
    cu_cfg = cfg["integrations"]["computer_use"]
    assert cu_cfg["enabled"] is True
    assert cu_cfg["model"] == DEFAULT_COMPUTER_USE_MODEL
    assert "gemini-3.5-flash" in cu_cfg["fallback_models"]
    assert "gemini-2.5-computer-use-preview-10-2025" in cu_cfg["fallback_models"]
    assert cu_cfg["enable_prompt_injection_detection"] is True
    assert cu_cfg["max_steps"] == 8
    assert cu_cfg["max_recent_screenshots"] == 3

    agent = ComputerUseAgent(config=cfg, api_key="test-key")
    desktop_cfg = agent.build_generate_config(mode="desktop")
    browser_cfg = agent.build_generate_config(mode="browser")

    assert desktop_cfg.tools[0].computer_use.enable_prompt_injection_detection is True
    assert browser_cfg.tools[0].computer_use.enable_prompt_injection_detection is True
    assert desktop_cfg.tools[0].computer_use.environment == types.Environment.ENVIRONMENT_DESKTOP
    assert browser_cfg.tools[0].computer_use.environment == types.Environment.ENVIRONMENT_BROWSER


def test_multistep_loop_modern_and_legacy_actions(tmp_path: Path) -> None:
    os_adapter = FakeOSAdapter()
    browser = FakeBrowser()
    fake_client = FakeClient(
        [
            _make_fc_response(
                [
                    ("click", {"x": 500, "y": 500}),
                    ("double_click", {"x": 250, "y": 250}),
                    ("right_click", {"x": 1000, "y": 1000}),
                    ("move", {"x": 100, "y": 200}),
                    ("type", {"text": "ola", "press_enter": False}),
                    ("hotkey", {"keys": ["ctrl", "c"]}),
                    ("press_key", {"key": "Enter"}),
                    ("scroll", {"direction": "down", "magnitude": 300}),
                    ("wait", {"seconds": 0}),
                    ("take_screenshot", {}),
                ]
            ),
            _make_fc_response(
                [
                    ("click_at", {"x": 500, "y": 500}),
                    ("hover_at", {"x": 100, "y": 100}),
                    ("type_text_at", {"x": 200, "y": 300, "text": "busca", "press_enter": True}),
                    ("scroll_at", {"x": 500, "y": 500, "direction": "up", "magnitude": 200}),
                    ("key_combination", {"keys": "Control_L+a"}),
                    ("navigate", {"url": "https://example.org/docs"}),
                ]
            ),
            _make_text_response("Objetivo concluído com sucesso."),
        ]
    )

    agent = ComputerUseAgent(
        config=_load_default_config(),
        os_adapter=os_adapter,
        browser=browser,
        api_key="test-secret-key",
        client_factory=lambda **_: fake_client,
        log_path=tmp_path / "computer_use.log",
    )

    result = agent.run("Executar fluxo de teste", mode="browser")

    assert isinstance(result, ComputerUseResult)
    assert result.ok is True
    assert result.stopped is False
    assert result.steps_taken == 3
    assert "Objetivo concluído" in result.message
    assert len(result.actions) == 16
    assert browser.opened_urls == ["https://example.org/docs"]
    # 500/1000 on 1280x720 -> (640, 360), 1000/1000 -> (1279, 719)
    assert ("mouse_click", {"x": 640, "y": 360, "button": "left", "clicks": 1}) in os_adapter.calls
    assert ("mouse_click", {"x": 1279, "y": 719, "button": "right", "clicks": 1}) in os_adapter.calls
    assert ("press_hotkey", ["ctrl", "a"]) in os_adapter.calls


def test_max_steps_stops_loop_at_limit(tmp_path: Path) -> None:
    os_adapter = FakeOSAdapter()
    browser = FakeBrowser()
    infinite_calls = [
        _make_fc_response([("click", {"x": 500, "y": 500})]) for _ in range(10)
    ]
    fake_client = FakeClient(infinite_calls)

    cfg = _load_default_config()
    cfg["integrations"]["computer_use"]["max_steps"] = 3

    agent = ComputerUseAgent(
        config=cfg,
        os_adapter=os_adapter,
        browser=browser,
        api_key="test-key",
        client_factory=lambda **_: fake_client,
        log_path=tmp_path / "cu.log",
    )

    result = agent.run("Loop infinito", mode="browser")
    assert result.ok is False
    assert result.stopped is False
    assert result.steps_taken == 3
    assert len(result.actions) == 3
    assert len(fake_client.models.requests) == 3


def test_stop_event_interrupts_execution(tmp_path: Path) -> None:
    os_adapter = FakeOSAdapter()
    browser = FakeBrowser()
    stop_event = threading.Event()

    def scripted_response(call_num: int, *_args: Any) -> Any:
        if call_num == 1:
            return _make_fc_response([("click", {"x": 500, "y": 500})])
        stop_event.set()
        return _make_fc_response([("click", {"x": 200, "y": 200})])

    fake_client = FakeClient(scripted_response)
    agent = ComputerUseAgent(
        config=_load_default_config(),
        os_adapter=os_adapter,
        browser=browser,
        api_key="test-key",
        stop_event=stop_event,
        client_factory=lambda **_: fake_client,
        log_path=tmp_path / "cu.log",
    )

    result = agent.run("Parar no meio", mode="browser")
    assert result.ok is False
    assert result.stopped is True
    assert len(os_adapter.calls) == 1


def test_safety_decision_blocks_without_confirmation_and_runs_when_confirmed(tmp_path: Path) -> None:
    os_adapter = FakeOSAdapter()
    browser = FakeBrowser()
    sensitive_call = _make_fc_response(
        [
            (
                "click",
                {
                    "x": 500,
                    "y": 500,
                    "safety_decision": {
                        "decision": "require_confirmation",
                        "explanation": "Ação financeira irreversível.",
                    },
                },
            )
        ]
    )

    # 1) Sem callback -> bloqueado
    agent_no_cb = ComputerUseAgent(
        config=_load_default_config(),
        os_adapter=os_adapter,
        browser=browser,
        api_key="test-key",
        on_confirm_safety=None,
        client_factory=lambda **_: FakeClient([sensitive_call]),
        log_path=tmp_path / "cu1.log",
    )
    res_blocked = agent_no_cb.run("Confirmar compra", mode="browser")
    assert res_blocked.ok is False
    assert "bloqueada por segurança" in res_blocked.message.lower()
    assert len(os_adapter.calls) == 0

    # 2) Callback retorna False -> bloqueado
    seen_explanations: list[str] = []
    agent_deny = ComputerUseAgent(
        config=_load_default_config(),
        os_adapter=os_adapter,
        browser=browser,
        api_key="test-key",
        on_confirm_safety=lambda expl, _act: (seen_explanations.append(expl), False)[1],
        client_factory=lambda **_: FakeClient([sensitive_call]),
        log_path=tmp_path / "cu2.log",
    )
    res_denied = agent_deny.run("Confirmar compra", mode="browser")
    assert res_denied.ok is False
    assert seen_explanations == ["Ação financeira irreversível."]
    assert len(os_adapter.calls) == 0

    # 3) Callback retorna True -> executa e registra safety_acknowledged
    fake_client_allow = FakeClient([sensitive_call, _make_text_response("Compra confirmada.")])
    agent_allow = ComputerUseAgent(
        config=_load_default_config(),
        os_adapter=os_adapter,
        browser=browser,
        api_key="test-key",
        on_confirm_safety=lambda _expl, _act: True,
        client_factory=lambda **_: fake_client_allow,
        log_path=tmp_path / "cu3.log",
    )
    res_ok = agent_allow.run("Confirmar compra", mode="browser")
    assert res_ok.ok is True
    assert len(os_adapter.calls) == 1
    assert res_ok.actions[0]["safety_acknowledged"] is True


def test_security_blocks_non_http_url_and_shell_actions(tmp_path: Path) -> None:
    os_adapter = FakeOSAdapter()
    browser = FakeBrowser()
    fake_client = FakeClient(
        [
            _make_fc_response(
                [
                    ("navigate", {"url": "javascript:alert(1)"}),
                    ("navigate", {"url": "file:///C:/Windows/System32/cmd.exe"}),
                    ("run_shell", {"command": "rm -rf /"}),
                ]
            ),
            _make_text_response("Finalizado."),
        ]
    )
    agent = ComputerUseAgent(
        config=_load_default_config(),
        os_adapter=os_adapter,
        browser=browser,
        api_key="test-key",
        client_factory=lambda **_: fake_client,
        log_path=tmp_path / "cu.log",
    )

    res = agent.run("Testar bloqueios", mode="browser")
    assert res.ok is True
    assert browser.opened_urls == []
    assert all(act["result"]["ok"] is False for act in res.actions)


def test_missing_api_key_no_crash_and_log_redaction(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    log_file = tmp_path / "computer_use.log"

    # Sem chave de API -> não quebra e is_available é False
    agent_missing = ComputerUseAgent(
        config=_load_default_config(),
        os_adapter=FakeOSAdapter(),
        browser=FakeBrowser(),
        api_key=None,
        vault=None,
        log_path=log_file,
    )
    assert agent_missing.is_available is False
    res_missing = agent_missing.run("Abrir navegador", mode="browser")
    assert res_missing.ok is False
    assert "GEMINI_API_KEY" in res_missing.message

    # Erro contendo a chave deve ser redatado nos logs e no retorno
    secret = "AIzaSyFakeSecretKeyForRedactionTest123456"

    class FailingModels:
        def generate_content(self, **_kwargs: Any) -> Any:
            raise RuntimeError(f"Auth failed for key={secret}")

    agent_fail = ComputerUseAgent(
        config=_load_default_config(),
        os_adapter=FakeOSAdapter(),
        browser=FakeBrowser(),
        api_key=secret,
        client_factory=lambda **_: SimpleNamespace(models=FailingModels()),
        log_path=log_file,
    )
    res_fail = agent_fail.run("Testar redação", mode="browser")
    assert res_fail.ok is False
    assert secret not in res_fail.message
    assert "[REDACTED]" in res_fail.message

    log_content = log_file.read_text(encoding="utf-8")
    assert secret not in log_content
    assert "[REDACTED]" in log_content


def test_desktop_mss_capture_uses_real_screen_dimensions(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    @dataclass
    class FakeShot:
        width: int = 2560
        height: int = 1440
        rgb: bytes = b"\x00\x00\x00"
        size: tuple[int, int] = (2560, 1440)

    class FakeMSS:
        monitors = [
            {"left": 0, "top": 0, "width": 2560, "height": 1440},
            {"left": 0, "top": 0, "width": 2560, "height": 1440},
        ]

        def __enter__(self) -> FakeMSS:
            return self

        def __exit__(self, *_args: Any) -> bool:
            return False

        def grab(self, _monitor: dict[str, int]) -> FakeShot:
            return FakeShot()

    import mss
    import mss.tools

    monkeypatch.setattr(mss, "mss", lambda: FakeMSS())
    monkeypatch.setattr(mss.tools, "to_png", lambda _rgb, _size: b"\x89PNG\r\n\x1a\nfake-desktop")

    os_adapter = FakeOSAdapter()
    fake_client = FakeClient(
        [
            _make_fc_response([("click", {"x": 500, "y": 500})]),
            _make_text_response("Clicado no desktop."),
        ]
    )
    agent = ComputerUseAgent(
        config=_load_default_config(),
        os_adapter=os_adapter,
        api_key="test-key",
        client_factory=lambda **_: fake_client,
        log_path=tmp_path / "cu_desktop.log",
    )

    res = agent.run("Clicar no centro do desktop", mode="desktop")
    assert res.ok is True
    assert ("mouse_click", {"x": 1280, "y": 720, "button": "left", "clicks": 1}) in os_adapter.calls
