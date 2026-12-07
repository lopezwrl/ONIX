"""Testes unitários da Etapa 1: doctor.py e integração inicial em python/main.py."""

from __future__ import annotations

import io
import json
import sys
import types
import urllib.error
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

import doctor
import python.main as app_main


def _make_fake_node_modules(root: Path, packages: tuple[str, ...] = doctor.REQUIRED_NODE_PACKAGES) -> None:
    nm = root / "brain" / "node_modules"
    for pkg in packages:
        pkg_dir = nm / pkg
        pkg_dir.mkdir(parents=True, exist_ok=True)
        (pkg_dir / "package.json").write_text(
            json.dumps({"name": pkg, "version": "1.2.3"}),
            encoding="utf-8",
        )


def test_check_python_version_ok_and_fail(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "version_info", SimpleNamespace(major=3, minor=12, micro=0))
    ok_res = doctor.check_python_version()
    assert ok_res["status"] == "ok"
    assert "3.12.0" in ok_res["detail"]

    monkeypatch.setattr(sys, "version_info", SimpleNamespace(major=3, minor=10, micro=9))
    fail_res = doctor.check_python_version()
    assert fail_res["status"] == "fail"
    assert fail_res["solution"]
    assert "3.11" in fail_res["solution"]


def test_check_operating_system(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(doctor.platform, "system", lambda: "Windows")
    monkeypatch.setattr(doctor.platform, "release", lambda: "11")
    monkeypatch.setattr(doctor.platform, "machine", lambda: "AMD64")
    res = doctor.check_operating_system()
    assert res["status"] == "ok"
    assert "Windows" in res["detail"]

    monkeypatch.setattr(doctor.platform, "system", lambda: "Plan9")
    warn_res = doctor.check_operating_system()
    assert warn_res["status"] == "warn"
    assert warn_res["solution"]


def test_check_dependencies_ok_and_missing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _make_fake_node_modules(tmp_path)
    monkeypatch.setattr(doctor.importlib.metadata, "version", lambda pkg: "1.0.0")
    monkeypatch.setattr(doctor, "_get_node_version", lambda: ("node", "v24.21.0"))

    ok_res = doctor.check_dependencies(tmp_path)
    assert ok_res["status"] == "ok"
    assert len(ok_res["extra"]["python"]) == len(doctor.REQUIRED_PYTHON_PACKAGES)
    assert ok_res["extra"]["node_version"] == "v24.21.0"

    empty_root = tmp_path / "empty"
    empty_root.mkdir()

    def _missing_pkg(name: str) -> str:
        if name == "google-genai":
            raise doctor.importlib.metadata.PackageNotFoundError(name)
        return "1.0.0"

    monkeypatch.setattr(doctor.importlib.metadata, "version", _missing_pkg)
    monkeypatch.setattr(doctor, "_get_node_version", lambda: (None, None))
    fail_res = doctor.check_dependencies(empty_root)
    assert fail_res["status"] == "fail"
    assert "google-genai" in fail_res["detail"]
    assert fail_res["solution"]


def test_check_gemini_api_key_sources_and_no_secret_leak(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    secret = "AIzaSyTestSuperSecretKey999999999"
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)

    fake_vault_mod = types.ModuleType("python.security.vault")

    class _EmptyVault:
        def get(self, name: str) -> str | None:
            return None

    fake_vault_mod.SecretVault = _EmptyVault  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "python.security.vault", fake_vault_mod)

    missing_res = doctor.check_gemini_api_key(tmp_path, check_network=False)
    assert missing_res["status"] == "fail"
    assert missing_res["solution"]

    # .env file provides key without network check
    (tmp_path / ".env").write_text(f"GEMINI_API_KEY={secret}\n", encoding="utf-8")
    offline_res = doctor.check_gemini_api_key(tmp_path, check_network=False)
    assert offline_res["status"] == "ok"
    assert secret not in json.dumps(offline_res)

    # Online validation 200 OK
    class _OkResp:
        status = 200

        def __enter__(self) -> "_OkResp":
            return self

        def __exit__(self, *args: object) -> None:
            return None

    monkeypatch.setattr(doctor.urllib.request, "urlopen", lambda req, timeout=8: _OkResp())
    online_res = doctor.check_gemini_api_key(tmp_path, check_network=True, quick=False)
    assert online_res["status"] == "ok"
    assert online_res["extra"]["validated_online"] is True
    assert secret not in json.dumps(online_res)

    # Online HTTP 403 rejection
    def _raise_403(req: object, timeout: int = 8) -> object:
        raise urllib.error.HTTPError(
            url="https://generativelanguage.googleapis.com/v1beta/models",
            code=403,
            msg="Forbidden",
            hdrs=None,  # type: ignore[arg-type]
            fp=io.BytesIO(b""),
        )

    monkeypatch.setattr(doctor.urllib.request, "urlopen", _raise_403)
    bad_res = doctor.check_gemini_api_key(tmp_path, check_network=True, quick=False)
    assert bad_res["status"] == "fail"
    assert "403" in bad_res["detail"]
    assert bad_res["solution"]
    assert secret not in json.dumps(bad_res)


def test_check_audio_devices(monkeypatch: pytest.MonkeyPatch) -> None:
    fake_sd = types.ModuleType("sounddevice")
    fake_sd.query_devices = lambda: [  # type: ignore[attr-defined]
        {"name": "Mic", "max_input_channels": 1, "max_output_channels": 0},
        {"name": "Speaker", "max_input_channels": 0, "max_output_channels": 2},
    ]
    monkeypatch.setitem(sys.modules, "sounddevice", fake_sd)
    ok_res = doctor.check_audio_devices()
    assert ok_res["status"] == "ok"
    assert ok_res["extra"] == {"input_count": 1, "output_count": 1}

    fake_sd.query_devices = lambda: [  # type: ignore[attr-defined]
        {"name": "Speaker", "max_input_channels": 0, "max_output_channels": 2},
    ]
    fail_res = doctor.check_audio_devices()
    assert fail_res["status"] == "fail"
    assert "microfone" in fail_res["detail"].lower()
    assert fail_res["solution"]


def test_check_screen_and_accessibility(monkeypatch: pytest.MonkeyPatch) -> None:
    class _FakeMSS:
        monitors = [{}, {"top": 0, "left": 0, "width": 1920, "height": 1080}]

        def __enter__(self) -> "_FakeMSS":
            return self

        def __exit__(self, *args: object) -> None:
            return None

        def grab(self, region: dict[str, int]) -> object:
            return b"\x00"

    fake_mss = types.ModuleType("mss")
    fake_mss.MSS = _FakeMSS  # type: ignore[attr-defined]
    fake_pyautogui = types.ModuleType("pyautogui")
    fake_pyautogui.size = lambda: (1920, 1080)  # type: ignore[attr-defined]

    monkeypatch.setitem(sys.modules, "mss", fake_mss)
    monkeypatch.setitem(sys.modules, "pyautogui", fake_pyautogui)
    monkeypatch.setattr(doctor, "_check_macos_accessibility", lambda: None)
    monkeypatch.setattr(sys, "platform", "win32")

    ok_res = doctor.check_screen_and_accessibility(quick=False)
    assert ok_res["status"] == "ok"

    # macOS denied accessibility
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(doctor, "_check_macos_accessibility", lambda: False)
    mac_fail = doctor.check_screen_and_accessibility(quick=True)
    assert mac_fail["status"] == "fail"
    assert "macOS" in mac_fail["solution"]

    # Linux headless without DISPLAY
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.delenv("DISPLAY", raising=False)
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    linux_fail = doctor.check_screen_and_accessibility(quick=True)
    assert linux_fail["status"] == "fail"
    assert "DISPLAY" in linux_fail["detail"]


def test_check_playwright_chromium(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    browsers_dir = tmp_path / "browsers"
    if sys.platform == "win32":
        exe = browsers_dir / "chromium-1255" / "chrome-win64" / "chrome.exe"
    elif sys.platform == "darwin":
        exe = browsers_dir / "chromium-1255" / "chrome-mac-arm64" / "Google Chrome for Testing.app" / "Contents" / "MacOS" / "Google Chrome for Testing"
    else:
        exe = browsers_dir / "chromium-1255" / "chrome-linux64" / "chrome"
    exe.parent.mkdir(parents=True, exist_ok=True)
    exe.write_text("bin", encoding="utf-8")

    monkeypatch.setenv("PLAYWRIGHT_BROWSERS_PATH", str(browsers_dir))
    quick_ok = doctor.check_playwright_chromium(quick=True)
    assert quick_ok["status"] == "ok"

    # Mock full launch
    fake_browser = MagicMock()
    fake_pw_instance = MagicMock()
    fake_pw_instance.chromium.executable_path = str(exe)
    fake_pw_instance.chromium.launch.return_value = fake_browser

    class _Ctx:
        def __enter__(self) -> MagicMock:
            return fake_pw_instance

        def __exit__(self, *args: object) -> None:
            return None

    fake_sync_api = types.ModuleType("playwright.sync_api")
    fake_sync_api.sync_playwright = lambda: _Ctx()  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "playwright.sync_api", fake_sync_api)

    full_ok = doctor.check_playwright_chromium(quick=False)
    assert full_ok["status"] == "ok"
    fake_browser.close.assert_called_once()

    # Missing executable
    fake_pw_instance.chromium.executable_path = str(tmp_path / "missing-chrome.exe")
    fail_res = doctor.check_playwright_chromium(quick=False)
    assert fail_res["status"] == "fail"
    assert "playwright install chromium" in fail_res["solution"]


def test_check_internet_access(monkeypatch: pytest.MonkeyPatch) -> None:
    skip_res = doctor.check_internet_access(check_network=False, quick=False)
    assert skip_res["status"] == "skip"

    class _OkResp:
        status = 204

        def __enter__(self) -> "_OkResp":
            return self

        def __exit__(self, *args: object) -> None:
            return None

    monkeypatch.setattr(doctor.urllib.request, "urlopen", lambda req, timeout=5: _OkResp())
    ok_res = doctor.check_internet_access(check_network=True, quick=False)
    assert ok_res["status"] == "ok"

    def _raise_net(req: object, timeout: int = 5) -> object:
        raise urllib.error.URLError("offline")

    monkeypatch.setattr(doctor.urllib.request, "urlopen", _raise_net)
    fail_res = doctor.check_internet_access(check_network=True, quick=False)
    assert fail_res["status"] == "fail"
    assert fail_res["solution"]


def test_run_doctor_writes_log_and_json_cli_without_leaking_key(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    secret = "AIzaSySecretNeverLoggedOrPrinted000"
    monkeypatch.setenv("GEMINI_API_KEY", secret)

    monkeypatch.setattr(
        doctor,
        "check_python_version",
        lambda: doctor._make_result("python_version", "Versão do Python", "ok", "Python OK"),
    )
    monkeypatch.setattr(
        doctor,
        "check_operating_system",
        lambda: doctor._make_result("os_info", "Sistema operacional", "ok", "Windows OK", critical=False),
    )
    monkeypatch.setattr(
        doctor,
        "check_dependencies",
        lambda root_dir=None: doctor._make_result("dependencies", "Dependências Python e Node.js", "ok", "Deps OK"),
    )
    monkeypatch.setattr(
        doctor,
        "check_audio_devices",
        lambda: doctor._make_result("audio_devices", "Microfone e caixas de som", "ok", "Áudio OK", critical=False),
    )
    monkeypatch.setattr(
        doctor,
        "check_screen_and_accessibility",
        lambda quick=False: doctor._make_result("screen_accessibility", "Captura de tela e acessibilidade", "ok", "Tela OK", critical=False),
    )
    monkeypatch.setattr(
        doctor,
        "check_playwright_chromium",
        lambda quick=False: doctor._make_result("playwright_chromium", "Playwright e Chromium", "ok", "Playwright OK"),
    )

    monkeypatch.setattr(doctor, "ROOT_DIR", tmp_path)
    exit_code = doctor.main(["--quick", "--no-network", "--json"])
    assert exit_code == 0

    captured = capsys.readouterr()
    parsed = json.loads(captured.out)
    assert parsed["summary"]["total"] == 8
    assert parsed["ok"] is True
    assert secret not in captured.out

    log_file = tmp_path / "logs" / "doctor.log"
    assert log_file.is_file()
    log_text = log_file.read_text(encoding="utf-8")
    assert "Diagnóstico do Ambiente Ônix" in log_text
    assert secret not in log_text


def test_main_dotenv_and_first_run_integration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(app_main, "ROOT_DIR", tmp_path)

    # Empty GEMINI_API_KEY in .env should NOT shadow SecretVault
    (tmp_path / ".env").write_text("GEMINI_API_KEY=\nONIX_TEST_VAR=loaded_ok\n", encoding="utf-8")
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("ONIX_TEST_VAR", raising=False)
    app_main._load_env()
    assert "GEMINI_API_KEY" not in app_main.os.environ
    assert app_main.os.environ.get("ONIX_TEST_VAR") == "loaded_ok"

    # Existing env var is preserved (override=False)
    (tmp_path / ".env").write_text("ONIX_TEST_VAR=from_dotenv\n", encoding="utf-8")
    app_main._load_env()
    assert app_main.os.environ.get("ONIX_TEST_VAR") == "loaded_ok"

    # CLI flags
    parsed = app_main.parse_args(["--doctor", "--skip-doctor"])
    assert parsed.doctor is True
    assert parsed.skip_doctor is True

    # auto-exit skips first-run doctor
    auto_args = app_main.parse_args(["--auto-exit", "0.1"])
    assert app_main._run_first_start_doctor(auto_args) is None
    assert not (data_dir / ".first_run_ok").exists()

    # normal startup runs quick offline doctor and writes .first_run_ok when critical_ok=True
    normal_args = app_main.parse_args([])
    with patch.object(
        doctor,
        "run_doctor",
        return_value={
            "timestamp": "2026-12-07T00:00:00+00:00",
            "ok": True,
            "critical_ok": True,
            "summary": {"total": 8, "ok": 7, "warn": 0, "fail": 0, "skip": 1},
            "checks": [],
        },
    ) as mock_run:
        res = app_main._run_first_start_doctor(normal_args)
    assert res is not None
    mock_run.assert_called_once()
    assert (data_dir / ".first_run_ok").is_file()


def test_main_doctor_forwards_cli_flags(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(app_main, "ROOT_DIR", tmp_path)

    with patch.object(doctor, "main", return_value=0) as mock_doctor_main:
        rc = app_main.main(["--doctor", "--no-network", "--quick", "--json"])
    assert rc == 0
    mock_doctor_main.assert_called_once_with(["--no-network", "--quick", "--json"])

    with patch.object(doctor, "main", return_value=0) as mock_doctor_main:
        rc_plain = app_main.main(["--doctor"])
    assert rc_plain == 0
    mock_doctor_main.assert_called_once_with([])
