"""Diagnóstico completo do ambiente do Ônix (Python, Node, Áudio, Gemini, Playwright e Rede)."""

from __future__ import annotations

import argparse
import ctypes
import importlib.metadata
import json
import os
import platform
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

REQUIRED_PYTHON = (3, 11)

REQUIRED_PYTHON_PACKAGES: tuple[str, ...] = (
    "PyQt6",
    "sounddevice",
    "numpy",
    "vosk",
    "faster-whisper",
    "sherpa-onnx",
    "piper-tts",
    "keyring",
    "cryptography",
    "websockets",
    "pytest",
    "google-genai",
    "playwright",
    "python-dotenv",
    "mss",
    "Pillow",
    "pyautogui",
)

REQUIRED_NODE_PACKAGES: tuple[str, ...] = (
    "ajv",
    "better-sqlite3-multiple-ciphers",
    "ws",
)

_STATUS_LABEL = {
    "ok": "OK",
    "warn": "AVISO",
    "fail": "ERRO",
    "skip": "PULADO",
}

_STATUS_COLOR = {
    "ok": "\033[92m",
    "warn": "\033[93m",
    "fail": "\033[91m",
    "skip": "\033[90m",
}
_RESET = "\033[0m"
_BOLD = "\033[1m"


def _make_result(
    check_id: str,
    name: str,
    status: str,
    detail: str,
    *,
    solution: str | None = None,
    critical: bool = True,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "id": check_id,
        "name": name,
        "status": status,
        "ok": status in ("ok", "skip"),
        "critical": critical,
        "detail": detail,
        "solution": solution,
        "extra": extra or {},
    }


def _load_env_file(root_dir: Path) -> bool:
    env_path = root_dir / ".env"
    if not env_path.is_file():
        return False
    try:
        from dotenv import load_dotenv

        had_gemini_key = "GEMINI_API_KEY" in os.environ
        load_dotenv(dotenv_path=env_path, override=False)
        if not had_gemini_key and os.environ.get("GEMINI_API_KEY", "").strip() == "":
            os.environ.pop("GEMINI_API_KEY", None)
        return True
    except Exception:
        return False


def check_python_version() -> dict[str, Any]:
    """1. Verifica se a versão do Python é >= 3.11."""
    ver = sys.version_info
    ver_str = f"{ver.major}.{ver.minor}.{ver.micro}"
    if (ver.major, ver.minor) >= REQUIRED_PYTHON:
        return _make_result(
            "python_version",
            "Versão do Python",
            "ok",
            f"Python {ver_str} compatível (executável: {sys.executable}).",
            critical=True,
            extra={"version": ver_str, "executable": sys.executable},
        )
    return _make_result(
        "python_version",
        "Versão do Python",
        "fail",
        f"Python {ver_str} detectado; é necessário Python >= {REQUIRED_PYTHON[0]}.{REQUIRED_PYTHON[1]}.",
        solution=(
            "Instale Python 3.11 ou 3.12 (https://www.python.org/downloads/) e "
            "recrie o ambiente executando install.bat (Windows) ou ./install.sh (macOS/Linux)."
        ),
        critical=True,
        extra={"version": ver_str},
    )


def check_operating_system() -> dict[str, Any]:
    """2. Detecta sistema operacional e arquitetura."""
    sys_name = platform.system()
    release = platform.release()
    machine = platform.machine()
    friendly = {
        "Windows": "Windows",
        "Darwin": "macOS",
        "Linux": "Linux",
    }.get(sys_name, sys_name or "Desconhecido")

    status = "ok" if sys_name in ("Windows", "Darwin", "Linux") else "warn"
    solution = (
        None
        if status == "ok"
        else "Sistema operacional não homologado; recomenda-se Windows 10/11, macOS 13+ ou Linux."
    )
    return _make_result(
        "os_info",
        "Sistema operacional",
        status,
        f"{friendly} {release} ({machine}) [platform={sys.platform}].",
        solution=solution,
        critical=False,
        extra={"system": sys_name, "release": release, "machine": machine, "platform": sys.platform},
    )


def _get_node_version() -> tuple[str | None, str | None]:
    node_bin = shutil.which("node")
    if not node_bin:
        return None, None
    try:
        proc = subprocess.run(
            [node_bin, "--version"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if proc.returncode == 0:
            return node_bin, proc.stdout.strip()
    except Exception:
        pass
    return node_bin, None


def check_dependencies(root_dir: Path = ROOT_DIR) -> dict[str, Any]:
    """3. Verifica dependências Python e pacotes Node.js (brain/node_modules)."""
    py_versions: dict[str, str] = {}
    py_missing: list[str] = []
    for pkg in REQUIRED_PYTHON_PACKAGES:
        try:
            py_versions[pkg] = importlib.metadata.version(pkg)
        except importlib.metadata.PackageNotFoundError:
            py_missing.append(pkg)

    node_bin, node_version = _get_node_version()
    node_modules_dir = root_dir / "brain" / "node_modules"
    node_versions: dict[str, str] = {}
    node_missing: list[str] = []

    if not node_modules_dir.is_dir():
        node_missing = list(REQUIRED_NODE_PACKAGES)
    else:
        for pkg in REQUIRED_NODE_PACKAGES:
            pkg_json = node_modules_dir / pkg / "package.json"
            if pkg_json.is_file():
                try:
                    data = json.loads(pkg_json.read_text(encoding="utf-8"))
                    node_versions[pkg] = str(data.get("version", "desconhecida"))
                except Exception:
                    node_versions[pkg] = "desconhecida"
            else:
                node_missing.append(pkg)

    issues: list[str] = []
    solutions: list[str] = []
    if py_missing:
        issues.append(f"Pacotes Python ausentes: {', '.join(py_missing)}")
        solutions.append("pip install -r requirements.txt")
    if not node_bin or not node_version:
        issues.append("Node.js não encontrado no PATH")
        solutions.append("Instale o Node.js 20+ LTS (https://nodejs.org/)")
    if node_missing:
        issues.append(f"Pacotes Node ausentes em brain/node_modules: {', '.join(node_missing)}")
        solutions.append("npm --prefix brain ci (ou npm --prefix brain install)")

    if not issues:
        return _make_result(
            "dependencies",
            "Dependências Python e Node.js",
            "ok",
            (
                f"{len(py_versions)} pacotes Python instalados; "
                f"Node {node_version} com {len(node_versions)} pacotes principais em brain/node_modules."
            ),
            critical=True,
            extra={
                "python": py_versions,
                "node_version": node_version,
                "node_packages": node_versions,
            },
        )

    installer_hint = "Execute install.bat (Windows) ou ./install.sh (macOS/Linux), ou rode: " + " ; ".join(solutions)
    return _make_result(
        "dependencies",
        "Dependências Python e Node.js",
        "fail",
        " | ".join(issues) + ".",
        solution=installer_hint,
        critical=True,
        extra={
            "python": py_versions,
            "python_missing": py_missing,
            "node_version": node_version,
            "node_packages": node_versions,
            "node_missing": node_missing,
        },
    )


def _get_gemini_key_from_sources() -> tuple[str | None, str | None]:
    env_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if env_key:
        return env_key, "variável de ambiente / .env"
    try:
        from python.security.vault import SecretVault

        vault_key = (SecretVault().get("gemini_api_key") or "").strip()
        if vault_key:
            return vault_key, "SecretVault (cofre do sistema)"
    except Exception:
        pass
    return None, None


def _validate_gemini_key_online(api_key: str) -> tuple[bool, str]:
    req = urllib.request.Request(
        "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1",
        headers={"x-goog-api-key": api_key},
    )
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            status = getattr(resp, "status", 200)
            if 200 <= int(status) < 300:
                return True, "Chave validada com sucesso na API do Gemini."
            return False, f"API retornou status inesperado ({status})."
    except urllib.error.HTTPError as exc:
        return False, f"API Gemini rejeitou a chave (HTTP {exc.code})."
    except Exception as exc:
        return False, f"Falha de comunicação ao validar na API Gemini ({type(exc).__name__})."


def check_gemini_api_key(
    root_dir: Path = ROOT_DIR,
    check_network: bool = True,
    quick: bool = False,
) -> dict[str, Any]:
    """4. Verifica presença e validade de GEMINI_API_KEY sem nunca expor seu valor."""
    _load_env_file(root_dir)
    api_key, source = _get_gemini_key_from_sources()
    if not api_key:
        return _make_result(
            "gemini_api_key",
            "Chave GEMINI_API_KEY",
            "fail",
            "Nenhuma GEMINI_API_KEY encontrada em .env, variáveis de ambiente ou SecretVault.",
            solution=(
                "Copie .env.example para .env e preencha GEMINI_API_KEY=<sua_chave> "
                "(obtenha em https://aistudio.google.com/apikey), ou salve no cofre via: "
                "python scripts/set_secret.py gemini"
            ),
            critical=False,
            extra={"present": False, "source": None},
        )

    if not check_network or quick:
        return _make_result(
            "gemini_api_key",
            "Chave GEMINI_API_KEY",
            "ok",
            f"Chave encontrada via {source} (validação online ignorada em modo offline/rápido).",
            critical=False,
            extra={"present": True, "source": source, "validated_online": False},
        )

    valid, msg = _validate_gemini_key_online(api_key)
    if valid:
        return _make_result(
            "gemini_api_key",
            "Chave GEMINI_API_KEY",
            "ok",
            f"Chave encontrada via {source}. {msg}",
            critical=False,
            extra={"present": True, "source": source, "validated_online": True},
        )

    return _make_result(
        "gemini_api_key",
        "Chave GEMINI_API_KEY",
        "fail",
        f"Chave encontrada via {source}, porém: {msg}",
        solution=(
            "Confirme se a chave está ativa em https://aistudio.google.com/apikey, "
            "verifique sua conexão de rede ou execute com --no-network para pular o teste online."
        ),
        critical=False,
        extra={"present": True, "source": source, "validated_online": False},
    )


def check_audio_devices() -> dict[str, Any]:
    """5. Verifica microfone e dispositivos de saída de áudio via sounddevice."""
    try:
        import sounddevice as sd

        raw_devices = sd.query_devices()
        devices = [raw_devices] if isinstance(raw_devices, dict) else list(raw_devices)
        inputs = [d for d in devices if int(d.get("max_input_channels", 0)) > 0]
        outputs = [d for d in devices if int(d.get("max_output_channels", 0)) > 0]
    except Exception as exc:
        return _make_result(
            "audio_devices",
            "Microfone e caixas de som",
            "fail",
            f"Erro ao consultar dispositivos de áudio: {type(exc).__name__}.",
            solution=(
                "Verifique se o pacote sounddevice/PortAudio está instalado corretamente "
                "e se há drivers de áudio ativos no sistema."
            ),
            critical=False,
        )

    if inputs and outputs:
        return _make_result(
            "audio_devices",
            "Microfone e caixas de som",
            "ok",
            f"{len(inputs)} microfone(s)/entrada(s) e {len(outputs)} alto-falante(s)/saída(s) detectados.",
            critical=False,
            extra={"input_count": len(inputs), "output_count": len(outputs)},
        )

    missing_parts: list[str] = []
    if not inputs:
        missing_parts.append("nenhum microfone detectado")
    if not outputs:
        missing_parts.append("nenhuma caixa de som/saída de áudio detectada")

    return _make_result(
        "audio_devices",
        "Microfone e caixas de som",
        "fail",
        "Áudio incompleto: " + " e ".join(missing_parts) + ".",
        solution=(
            "Conecte um microfone/fone de ouvido e habilite permissões de microfone nas "
            "configurações de privacidade do sistema operacional."
        ),
        critical=False,
        extra={"input_count": len(inputs), "output_count": len(outputs)},
    )


def _check_macos_accessibility() -> bool | None:
    if sys.platform != "darwin":
        return None
    try:
        lib = ctypes.cdll.LoadLibrary(
            "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices"
        )
        lib.AXIsProcessTrusted.restype = ctypes.c_bool
        return bool(lib.AXIsProcessTrusted())
    except Exception:
        return None


def check_screen_and_accessibility(quick: bool = False) -> dict[str, Any]:
    """6. Verifica permissões de captura de tela e acessibilidade/controle GUI."""
    if sys.platform.startswith("linux") and not (
        os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")
    ):
        return _make_result(
            "screen_accessibility",
            "Captura de tela e acessibilidade",
            "fail",
            "Sessão gráfica Linux não detectada (DISPLAY e WAYLAND_DISPLAY vazios).",
            solution=(
                "Execute o Ônix dentro de uma sessão gráfica X11 ou Wayland "
                "(e garanta permissão xhost/xdg-desktop-portal se necessário)."
            ),
            critical=False,
        )

    screen_ok = False
    monitor_count = 0
    screen_err = ""
    try:
        import mss

        mss_cls = getattr(mss, "MSS", None) or mss.mss
        with mss_cls() as sct:
            monitor_count = max(0, len(sct.monitors) - 1)
            if not quick and len(sct.monitors) > 1:
                sct.grab({"top": 0, "left": 0, "width": 1, "height": 1})
            screen_ok = len(sct.monitors) > 0
    except Exception as exc:
        screen_err = f"{type(exc).__name__}"

    gui_ok = False
    gui_err = ""
    try:
        import pyautogui

        size = pyautogui.size()
        gui_ok = size[0] > 0 and size[1] > 0
    except Exception as exc:
        gui_err = f"{type(exc).__name__}"

    mac_trusted = _check_macos_accessibility()

    if screen_ok and gui_ok and mac_trusted is not False:
        return _make_result(
            "screen_accessibility",
            "Captura de tela e acessibilidade",
            "ok",
            f"Captura de tela disponível ({monitor_count} monitor(es)) e controle de interface operacional.",
            critical=False,
            extra={"monitors": monitor_count},
        )

    if sys.platform == "darwin":
        sol = (
            "No macOS, abra Ajustes do Sistema > Privacidade e Segurança e habilite este terminal/Python "
            "em 'Gravação de Tela' e 'Acessibilidade'."
        )
    elif sys.platform.startswith("linux"):
        sol = (
            "No Linux, execute em sessão gráfica X11/Wayland e instale dependências de GUI "
            "(ex.: python3-tk, scrot, xdotool)."
        )
    else:
        sol = (
            "No Windows, execute em uma sessão de área de trabalho interativa (não em serviço isolado) "
            "e verifique permissões de captura/UAC."
        )

    reasons: list[str] = []
    if not screen_ok:
        reasons.append(f"captura de tela indisponível ({screen_err or 'sem monitores'})")
    if not gui_ok:
        reasons.append(f"controle GUI/acessibilidade indisponível ({gui_err or 'tela inválida'})")
    if mac_trusted is False:
        reasons.append("permissão de Acessibilidade do macOS não concedida")

    return _make_result(
        "screen_accessibility",
        "Captura de tela e acessibilidade",
        "fail",
        "Falha de tela/acessibilidade: " + "; ".join(reasons) + ".",
        solution=sol,
        critical=False,
    )


def _find_playwright_chromium_fast() -> Path | None:
    """Localiza o binário do Chromium no cache do Playwright sem iniciar o driver Node."""
    env_dir = os.environ.get("PLAYWRIGHT_BROWSERS_PATH", "").strip()
    if env_dir and env_dir != "0":
        base = Path(env_dir)
    elif sys.platform == "win32":
        local_app = os.environ.get("LOCALAPPDATA")
        base = Path(local_app) / "ms-playwright" if local_app else Path.home() / "AppData" / "Local" / "ms-playwright"
    elif sys.platform == "darwin":
        base = Path.home() / "Library" / "Caches" / "ms-playwright"
    else:
        xdg_cache = os.environ.get("XDG_CACHE_HOME")
        base = Path(xdg_cache) / "ms-playwright" if xdg_cache else Path.home() / ".cache" / "ms-playwright"

    if not base.is_dir():
        return None

    candidates: list[str] = []
    if sys.platform == "win32":
        candidates = ["chrome-win64/chrome.exe", "chrome-win/chrome.exe"]
    elif sys.platform == "darwin":
        candidates = [
            "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
            "chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
            "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
        ]
    else:
        candidates = ["chrome-linux64/chrome", "chrome-linux/chrome"]

    for ch_dir in sorted(base.glob("chromium-*"), reverse=True):
        for rel in candidates:
            exe = ch_dir / rel
            if exe.is_file():
                return exe
    return None


def check_playwright_chromium(quick: bool = False) -> dict[str, Any]:
    """7. Verifica se Playwright e o navegador Chromium estão instalados."""
    try:
        from playwright.sync_api import sync_playwright
    except Exception as exc:
        return _make_result(
            "playwright_chromium",
            "Playwright e Chromium",
            "fail",
            f"Pacote playwright não importável ({type(exc).__name__}).",
            solution="Instale o Playwright e o navegador com: pip install playwright && python -m playwright install chromium",
            critical=True,
        )

    if quick:
        exe_fast = _find_playwright_chromium_fast()
        if exe_fast is not None:
            return _make_result(
                "playwright_chromium",
                "Playwright e Chromium",
                "ok",
                "Playwright + Chromium instalados (binário verificado).",
                critical=True,
                extra={"executable": str(exe_fast)},
            )
        return _make_result(
            "playwright_chromium",
            "Playwright e Chromium",
            "fail",
            "Navegador Chromium do Playwright não encontrado no cache local.",
            solution="Execute: python -m playwright install chromium",
            critical=True,
        )

    try:
        with sync_playwright() as p:
            exe_path = Path(p.chromium.executable_path)
            if not exe_path.exists():
                return _make_result(
                    "playwright_chromium",
                    "Playwright e Chromium",
                    "fail",
                    f"Navegador Chromium do Playwright não encontrado em: {exe_path}.",
                    solution="Execute: python -m playwright install chromium",
                    critical=True,
                )
            browser = p.chromium.launch(headless=True)
            browser.close()
        return _make_result(
            "playwright_chromium",
            "Playwright e Chromium",
            "ok",
            "Playwright + Chromium instalados (inicialização headless OK).",
            critical=True,
            extra={"executable": str(exe_path)},
        )
    except Exception as exc:
        extra_linux = " Se estiver no Linux, rode também: python -m playwright install-deps chromium" if sys.platform.startswith("linux") else ""
        return _make_result(
            "playwright_chromium",
            "Playwright e Chromium",
            "fail",
            f"Chromium do Playwright falhou ao verificar/abrir ({type(exc).__name__}).",
            solution="Execute: python -m playwright install chromium." + extra_linux,
            critical=True,
        )


def check_internet_access(check_network: bool = True, quick: bool = False) -> dict[str, Any]:
    """8. Verifica acesso à internet."""
    if not check_network or quick:
        return _make_result(
            "internet_access",
            "Acesso à internet",
            "skip",
            "Verificação de internet ignorada (--no-network ou --quick).",
            critical=False,
        )

    req = urllib.request.Request("https://www.google.com/generate_204", method="HEAD")
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            status = getattr(resp, "status", 200)
            return _make_result(
                "internet_access",
                "Acesso à internet",
                "ok",
                f"Conexão HTTPS ativa (status {status}).",
                critical=False,
            )
    except Exception as exc:
        return _make_result(
            "internet_access",
            "Acesso à internet",
            "fail",
            f"Sem acesso à internet ou HTTPS bloqueado ({type(exc).__name__}).",
            solution=(
                "Verifique sua conexão Wi-Fi/cabo, DNS, proxy ou firewall. "
                "Para executar o diagnóstico offline, use: python doctor.py --no-network"
            ),
            critical=False,
        )


def format_report(report: dict[str, Any], use_color: bool = False) -> str:
    """Formata o relatório de diagnóstico em português legível."""
    lines: list[str] = []
    title = "=== Diagnóstico do Ambiente Ônix (doctor.py) ==="
    if use_color:
        lines.append(f"{_BOLD}{title}{_RESET}")
    else:
        lines.append(title)
    lines.append(f"Data/Hora (UTC): {report['timestamp']}")
    lines.append("")

    for item in report["checks"]:
        status = item["status"]
        label = _STATUS_LABEL.get(status, status.upper())
        if use_color:
            color = _STATUS_COLOR.get(status, "")
            prefix = f"{color}[{label}]{_RESET}"
        else:
            prefix = f"[{label}]"
        lines.append(f"{prefix} {item['name']}: {item['detail']}")
        if item.get("solution"):
            lines.append(f"        Solução: {item['solution']}")

    summary = report["summary"]
    lines.append("")
    lines.append(
        f"Resumo: {summary['ok']} OK, {summary['warn']} aviso(s), "
        f"{summary['fail']} erro(s), {summary['skip']} pulado(s)."
    )
    return "\n".join(lines)


def _write_log(root_dir: Path, report: dict[str, Any]) -> Path:
    log_dir = root_dir / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_path = log_dir / "doctor.log"
    content = format_report(report, use_color=False) + "\n" + ("-" * 60) + "\n"
    with log_path.open("a", encoding="utf-8") as fh:
        fh.write(content)
    return log_path


def check_brave_browser() -> dict[str, Any]:
    """Verifica se o navegador Brave está instalado para abrir YouTube Music/links."""
    candidates: list[Path] = []
    if sys.platform == "win32":
        for base in (os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)"), os.environ.get("LOCALAPPDATA")):
            if base:
                candidates.append(Path(base) / "BraveSoftware" / "Brave-Browser" / "Application" / "brave.exe")
    elif sys.platform == "darwin":
        candidates.append(Path("/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"))
    else:
        for bin_name in ("brave-browser", "brave"):
            found = shutil.which(bin_name)
            if found:
                candidates.append(Path(found))
    found_path = next((p for p in candidates if p.exists()), None)
    if found_path:
        return _make_result(
            "brave_browser",
            "Navegador Brave",
            "ok",
            f"Brave encontrado em {found_path}.",
            critical=False,
        )
    return _make_result(
        "brave_browser",
        "Navegador Brave",
        "warn",
        "Brave não encontrado nos caminhos padrão (usará navegador padrão do sistema).",
        fix="Instale o Brave Browser ou ajuste o navegador padrão do sistema.",
        critical=False,
    )


def run_doctor(
    *,
    quick: bool = False,
    check_network: bool = True,
    root_dir: Path | None = None,
    write_log: bool = True,
) -> dict[str, Any]:
    """Executa todos os 8 checks de diagnóstico e retorna um dicionário estruturado."""
    resolved_root = Path(root_dir) if root_dir is not None else ROOT_DIR
    checks = [
        check_python_version(),
        check_operating_system(),
        check_dependencies(resolved_root),
        check_gemini_api_key(resolved_root, check_network=check_network, quick=quick),
        check_audio_devices(),
        check_screen_and_accessibility(quick=quick),
        check_playwright_chromium(quick=quick),
        check_brave_browser(),
        check_internet_access(check_network=check_network, quick=quick),
    ]

    counts = {"total": len(checks), "ok": 0, "warn": 0, "fail": 0, "skip": 0}
    critical_fail = 0
    for c in checks:
        st = c["status"]
        if st in counts:
            counts[st] += 1
        if st == "fail" and c.get("critical", True):
            critical_fail += 1

    report: dict[str, Any] = {
        "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "ok": counts["fail"] == 0,
        "critical_ok": critical_fail == 0,
        "quick": quick,
        "check_network": check_network,
        "summary": counts,
        "checks": checks,
        "log_path": str(resolved_root / "logs" / "doctor.log"),
    }

    if write_log:
        log_path = _write_log(resolved_root, report)
        report["log_path"] = str(log_path)

    return report


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Diagnóstico completo de ambiente do Ônix (Assistente Pessoal)."
    )
    parser.add_argument(
        "--quick",
        action="store_true",
        help="Modo rápido: pula testes lentos (rede, chamada à API e inicialização do navegador).",
    )
    parser.add_argument(
        "--no-network",
        action="store_true",
        help="Não realiza testes de rede nem validação online da GEMINI_API_KEY.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Imprime a saída estruturada em JSON (sem cores).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    args = parse_args(argv)
    report = run_doctor(
        quick=bool(args.quick),
        check_network=not bool(args.no_network),
    )

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        use_color = bool(getattr(sys.stdout, "isatty", lambda: False)())
        print(format_report(report, use_color=use_color))
        print(f"Log salvo em: {report['log_path']}")

    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
