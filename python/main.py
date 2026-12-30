"""Entrypoint for the personal voice assistant (UI + Audio + Brain launcher)."""

from __future__ import annotations

import argparse
import ctypes
import logging
from logging.handlers import RotatingFileHandler
import os
import signal
import socket
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from ctypes import wintypes
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from PyQt6.QtCore import QObject, QTimer, pyqtSignal
from PyQt6.QtWidgets import QApplication

from python.audio.mic_monitor import MicMonitor
from python.audio.tts_piper import PiperTTS
from python.audio.voice_pipeline import VoicePipeline
from python.bridge.ws_client import BrainClient
from python.config import load_config
from python.security.guardrails import (
    AuditLogger,
    AutonomyPolicy,
    EmergencyStopController,
    GuardrailManager,
)
from python.security.vault import SecretVault
from python.stt.gemini_stt import GeminiSTTEngine
from python.stt.vosk_engine import VoskEngine
from python.stt.whisper_engine import WhisperEngine
from python.ui.hotkey import CrossPlatformEmergencyHotkey
from python.ui.orb_window import FloatingOrbWindow
from python.ui.states import OrbState
from python.voiceprint.face_id import FaceVerifier
from python.voiceprint.speaker_id import SpeakerVerifier


class _PinBridge(QObject):
    """Marshals synchronous PIN prompts from worker threads to the Qt GUI thread."""

    prompt_needed = pyqtSignal(str, object)

    def __init__(self, orb: FloatingOrbWindow) -> None:
        super().__init__()
        self.orb = orb
        self._done = threading.Event()
        self._result: tuple[bool, str, str] = (False, "", "")
        self.prompt_needed.connect(self._show_dialog)

    def _show_dialog(self, summary: str, challenge: object) -> None:
        ch_str = str(challenge) if challenge else None
        self._result = self.orb.prompt_pin_sync(summary, ch_str)
        self._done.set()

    def request_pin(self, summary: str, challenge: str | None) -> tuple[bool, str, str]:
        self._done.clear()
        self.prompt_needed.emit(summary, challenge)
        self._done.wait(timeout=120.0)
        return self._result


class _InitBridge(QObject):
    """Marshals background startup completion onto the Qt GUI thread."""

    ready = pyqtSignal(object)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Assistente de Voz Pessoal")
    parser.add_argument("--no-mic", action="store_true", help="Desativa captura do microfone")
    parser.add_argument("--no-brain", action="store_true", help="Não inicia o cérebro Node.js")
    parser.add_argument("--no-models", action="store_true", help="Não carrega Vosk/ONNX/Piper (UI leve)")
    parser.add_argument(
        "--state",
        choices=[s.value for s in OrbState],
        default=OrbState.SLEEPING.value,
        help="Estado inicial da bolinha",
    )
    parser.add_argument(
        "--auto-exit",
        type=float,
        default=0.0,
        help="Encerra automaticamente após N segundos (para testes)",
    )
    parser.add_argument(
        "--print-ram",
        action="store_true",
        help="Imprime consumo de RAM (WorkingSet/Private) antes de encerrar",
    )
    parser.add_argument(
        "--ephemeral-keys",
        action="store_true",
        help="Usa chaves efêmeras em memória (apenas para testes sem acesso ao cofre)",
    )
    parser.add_argument(
        "--doctor",
        action="store_true",
        help="Executa o diagnóstico de ambiente (doctor.py) e encerra",
    )
    parser.add_argument(
        "--skip-doctor",
        action="store_true",
        help="Ignora o auto-diagnóstico no primeiro início",
    )
    parser.add_argument(
        "--no-network",
        action="store_true",
        help="Repassado ao --doctor: ignora testes de rede e validação online da chave",
    )
    parser.add_argument(
        "--quick",
        action="store_true",
        help="Repassado ao --doctor: modo rápido sem testes lentos",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Repassado ao --doctor: imprime o relatório em JSON",
    )
    return parser.parse_args(argv)


def get_process_ram_mb(pid: int | None = None) -> tuple[float, float]:
    """Return (working_set_mb, private_mb) for a process on Windows."""
    if sys.platform != "win32":
        return 0.0, 0.0

    class _PMCEx(ctypes.Structure):
        _fields_ = [
            ("cb", wintypes.DWORD),
            ("PageFaultCount", wintypes.DWORD),
            ("PeakWorkingSetSize", ctypes.c_size_t),
            ("WorkingSetSize", ctypes.c_size_t),
            ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
            ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
            ("PagefileUsage", ctypes.c_size_t),
            ("PeakPagefileUsage", ctypes.c_size_t),
            ("PrivateUsage", ctypes.c_size_t),
        ]

    k32 = ctypes.windll.kernel32
    k32.GetCurrentProcess.restype = wintypes.HANDLE
    k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k32.OpenProcess.restype = wintypes.HANDLE
    psapi = ctypes.windll.psapi
    psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PMCEx), wintypes.DWORD]
    psapi.GetProcessMemoryInfo.restype = wintypes.BOOL

    handle = k32.GetCurrentProcess() if pid is None else k32.OpenProcess(0x0400 | 0x0010, False, pid)
    if not handle:
        return 0.0, 0.0
    try:
        pmc = _PMCEx()
        pmc.cb = ctypes.sizeof(_PMCEx)
        if not psapi.GetProcessMemoryInfo(handle, ctypes.byref(pmc), pmc.cb):
            return 0.0, 0.0
        return pmc.WorkingSetSize / 1048576.0, pmc.PrivateUsage / 1048576.0
    finally:
        if pid is not None:
            k32.CloseHandle(handle)


def _pick_available_bridge_port(host: str, preferred_port: int) -> int:
    """Return preferred_port if free on host, otherwise reserve an available ephemeral port."""
    for candidate in (preferred_port, 0):
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
                sock.bind((host, candidate))
                return int(sock.getsockname()[1])
        except OSError:
            continue
    return preferred_port


def _start_brain_process(
    config: dict,
    vault: SecretVault,
    ephemeral_keys: bool = False,
    port_out: dict[str, int] | None = None,
) -> tuple[subprocess.Popen[bytes] | None, str]:
    session_token = os.urandom(24).hex()
    if ephemeral_keys:
        db_key = os.environ.get("ASSISTENTE_DB_KEY") or os.urandom(32).hex()
    else:
        db_key = os.environ.get("ASSISTENTE_DB_KEY") or vault.get_or_create_key("sqlite_db_key", num_bytes=32)

    env = os.environ.copy()
    env["ASSISTENTE_SESSION_TOKEN"] = session_token
    env["ASSISTENTE_DB_KEY"] = db_key
    env["ASSISTENTE_ROOT_DIR"] = str(ROOT_DIR)
    if ephemeral_keys:
        env["ASSISTENTE_DB_PATH"] = str(ROOT_DIR / "data" / f"ephemeral_{os.getpid()}.db")

    # Inject stored OAuth/API/mobile secrets from OS keyring if configured
    if not ephemeral_keys:
        try:
            from scripts.google_oauth_login import refresh_access_token
            refresh_access_token(vault)
        except Exception:
            pass
        for env_key, vault_key in (
            ("GEMINI_API_KEY", "gemini_api_key"),
            ("EMAIL_OAUTH_TOKEN", "email_oauth_token"),
            ("TIKTOK_OAUTH_TOKEN", "tiktok_oauth_token"),
            ("TELEGRAM_BOT_TOKEN", "telegram_bot_token"),
            ("TELEGRAM_ALLOWED_CHAT_ID", "telegram_allowed_chat_id"),
            ("GOOGLE_CALENDAR_OAUTH_TOKEN", "google_calendar_oauth_token"),
            ("MOBILE_PWA_TOKEN", "mobile_pwa_token"),
            ("ASSISTENTE_PIN_HASH", "user_pin_hash"),
        ):
            if env_key not in env:
                try:
                    val = vault.get(vault_key)
                except Exception:
                    val = None
                if val:
                    env[env_key] = val

    server_js = ROOT_DIR / "brain" / "src" / "server.js"
    if not server_js.exists():
        return None, session_token

    flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    bridge_cfg = config.get("bridge", {})
    host = str(bridge_cfg.get("host", "127.0.0.1"))
    preferred_port = int(bridge_cfg.get("port", 8765))
    if sys.platform == "win32":
        pwa_port = int(config.get("integrations", {}).get("mobile_pwa", {}).get("port", 8788))
        cleanup_ps = (
            f"Get-NetTCPConnection -LocalPort {preferred_port},{pwa_port} -State Listen -ErrorAction SilentlyContinue | "
            "ForEach-Object { $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue; "
            "if ($p -and $p.ProcessName -eq 'node') { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } }"
        )
        try:
            subprocess.run(
                ["powershell.exe", "-NoProfile", "-WindowStyle", "Hidden", "-Command", cleanup_ps],
                creationflags=flags,
                timeout=3.0,
                check=False,
            )
        except Exception:
            pass
    active_port = _pick_available_bridge_port(host, preferred_port)
    if active_port != preferred_port:
        logging.getLogger("assistente.main").info(
            "Porta %d ocupada; iniciando cérebro Node na porta livre %d.",
            preferred_port,
            active_port,
        )
    env["ASSISTENTE_BRIDGE_PORT"] = str(active_port)
    if port_out is not None:
        port_out["port"] = active_port
    proc = subprocess.Popen(
        ["node", str(server_js)],
        cwd=str(ROOT_DIR / "brain"),
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        creationflags=flags,
    )
    if proc.stderr is not None:
        brain_logger = logging.getLogger("assistente.brain_proc")

        def _drain_stderr() -> None:
            try:
                assert proc.stderr is not None
                for raw_line in iter(proc.stderr.readline, b""):
                    msg = raw_line.decode("utf-8", errors="replace").rstrip()
                    if msg:
                        brain_logger.warning("[NODE] %s", msg)
            except Exception:
                pass

        threading.Thread(target=_drain_stderr, name="brain-stderr", daemon=True).start()
    time.sleep(0.25)
    return proc, session_token


def _setup_logging() -> None:
    log_path = ROOT_DIR / "data" / "assistant.log"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    handlers: list[logging.Handler] = [
        RotatingFileHandler(
            log_path,
            maxBytes=512 * 1024,
            backupCount=2,
            encoding="utf-8",
        )
    ]
    if sys.stdout is not None:
        handlers.append(logging.StreamHandler(sys.stdout))
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        handlers=handlers,
    )


def _cleanup_ephemeral_db(pid: int) -> None:
    """Remove temporary SQLite/WAL files created during --ephemeral-keys runs."""
    data_dir = ROOT_DIR / "data"
    for suffix in ("", "-shm", "-wal"):
        p = data_dir / f"ephemeral_{pid}.db{suffix}"
        for attempt in range(3):
            try:
                if p.exists():
                    p.unlink()
                break
            except OSError:
                if attempt < 2:
                    time.sleep(0.1)


def _load_env() -> None:
    """Carrega variáveis de .env na raiz sem sobrescrever variáveis já definidas."""
    env_path = ROOT_DIR / ".env"
    if not env_path.is_file():
        return
    try:
        from dotenv import load_dotenv
    except ImportError:
        return
    had_gemini_key = "GEMINI_API_KEY" in os.environ
    load_dotenv(dotenv_path=env_path, override=False)
    if not had_gemini_key and os.environ.get("GEMINI_API_KEY", "").strip() == "":
        os.environ.pop("GEMINI_API_KEY", None)


def _run_first_start_doctor(args: argparse.Namespace) -> dict[str, object] | None:
    """Executa diagnóstico rápido apenas no primeiro início normal (sem --auto-exit/--no-models)."""
    if args.skip_doctor or args.auto_exit > 0 or args.no_models:
        return None
    marker = ROOT_DIR / "data" / ".first_run_ok"
    if marker.exists():
        return None

    logger = logging.getLogger("onix.doctor")
    try:
        import doctor as doctor_mod

        report = doctor_mod.run_doctor(
            quick=True,
            check_network=False,
            root_dir=ROOT_DIR,
            write_log=True,
        )
    except Exception as exc:
        logger.warning("Falha ao executar diagnóstico inicial (doctor.py): %s", exc)
        return None

    summary = report.get("summary", {})
    logger.info(
        "Diagnóstico inicial: %s OK, %s aviso(s), %s erro(s), %s pulado(s).",
        summary.get("ok", 0),
        summary.get("warn", 0),
        summary.get("fail", 0),
        summary.get("skip", 0),
    )
    for chk in report.get("checks", []):
        if chk.get("status") == "fail":
            log_fn = logger.error if chk.get("critical") else logger.warning
            log_fn(
                "Diagnóstico [%s]: %s | Solução: %s",
                chk.get("name"),
                chk.get("detail"),
                chk.get("solution") or "Consulte logs/doctor.log",
            )

    if report.get("critical_ok"):
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.write_text(str(report.get("timestamp", "ok")) + "\n", encoding="utf-8")
    else:
        print(
            "[AVISO] Diagnóstico inicial do Ônix detectou pendências críticas. "
            "Execute 'python doctor.py' ou veja logs/doctor.log.",
            file=sys.stderr,
        )
    return report


def main(argv: list[str] | None = None) -> int:
    _load_env()
    args = parse_args(argv)
    _setup_logging()
    if args.doctor:
        import doctor as doctor_mod

        doctor_argv: list[str] = []
        if args.no_network:
            doctor_argv.append("--no-network")
        if args.quick:
            doctor_argv.append("--quick")
        if args.json:
            doctor_argv.append("--json")
        return doctor_mod.main(doctor_argv)

    first_run_report = _run_first_start_doctor(args)
    config = load_config()

    app = QApplication(sys.argv)
    app.setQuitOnLastWindowClosed(False)

    vault = SecretVault()
    audit_logger = AuditLogger(log_path=ROOT_DIR / "logs" / "actions_audit.jsonl")
    emergency_controller = EmergencyStopController(audit_logger=audit_logger)
    autonomy_policy = AutonomyPolicy.from_config(config)
    guardrail_manager = GuardrailManager(
        audit_logger=audit_logger,
        emergency_controller=emergency_controller,
        autonomy_policy=autonomy_policy,
    )
    state: dict[str, object] = {
        "brain_proc": None,
        "brain_client": None,
        "mic_monitor": None,
        "pipeline": None,
        "shutting_down": False,
        "audit_logger": audit_logger,
        "emergency_controller": emergency_controller,
        "guardrail_manager": guardrail_manager,
    }

    def quit_app() -> None:
        state["shutting_down"] = True
        brain_proc = state["brain_proc"]
        brain_client = state["brain_client"]
        pipeline = state["pipeline"]
        if args.print_ram:
            py_ws, py_priv = get_process_ram_mb()
            node_ws, node_priv = (0.0, 0.0)
            if isinstance(brain_proc, subprocess.Popen) and brain_proc.poll() is None:
                node_ws, node_priv = get_process_ram_mb(brain_proc.pid)
            total_ws = py_ws + node_ws
            total_priv = py_priv + node_priv
            print(
                f"RAM_REPORT PythonWS={py_ws:.2f}MB NodeWS={node_ws:.2f}MB "
                f"TotalWS={total_ws:.2f}MB TotalPrivate={total_priv:.2f}MB",
                flush=True,
            )
        if pipeline is not None:
            pipeline.stop()  # type: ignore[union-attr]
        if brain_client is not None:
            brain_client.close()  # type: ignore[union-attr]
        if isinstance(brain_proc, subprocess.Popen) and brain_proc.poll() is None:
            brain_proc.terminate()
            try:
                brain_proc.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                brain_proc.kill()
        if args.ephemeral_keys:
            _cleanup_ephemeral_db(os.getpid())
        emergency_hotkey.unregister()
        orb.cleanup()
        app.quit()

    orb = FloatingOrbWindow(
        config=config,
        mic_monitor=None,
        brain_client=None,
        on_quit=quit_app,
    )
    orb.set_state(
        OrbState.THINKING if (not args.no_models or not args.no_brain) else OrbState(args.state)
    )
    pin_bridge = _PinBridge(orb)
    init_bridge = _InitBridge()

    hotkey_combo = str(config.get("ui", {}).get("emergency_hotkey", "Ctrl+Alt+Shift+K"))

    def _on_emergency_stop_cb() -> None:
        pipeline = state.get("pipeline")
        if pipeline is not None:
            try:
                pipeline.tts.stop()  # type: ignore[union-attr]
                pipeline._continuous_mode.clear()  # type: ignore[union-attr]
                if pipeline.gemini_live is not None:  # type: ignore[union-attr]
                    pipeline.gemini_live.stop()  # type: ignore[union-attr]
            except Exception:
                pass
        orb.pause_requested.emit()

    emergency_controller.register_callback(_on_emergency_stop_cb)

    def emergency_kill() -> None:
        emergency_controller.trigger(reason=f"hotkey:{hotkey_combo}")
        pipeline = state["pipeline"]
        if pipeline is not None:
            try:
                pipeline.stop()  # type: ignore[union-attr]
            except Exception:
                pass
        brain_proc = state["brain_proc"]
        if isinstance(brain_proc, subprocess.Popen) and brain_proc.poll() is None:
            brain_proc.kill()
        os._exit(0)

    emergency_hotkey = CrossPlatformEmergencyHotkey(
        on_trigger=emergency_kill,
        combo=hotkey_combo,
        parent=orb,
        hotkey_id=1,
    )
    emergency_hotkey.register(app=app, parent=orb)

    signal.signal(signal.SIGINT, lambda *_: quit_app())

    if args.auto_exit > 0:
        QTimer.singleShot(int(args.auto_exit * 1000), quit_app)

    # Show the orb immediately so startup feels instant while models load in background
    orb.show()

    def _on_init_ready(result: dict[str, object]) -> None:
        if state["shutting_down"]:
            return
        mic_monitor = result.get("mic_monitor")
        brain_client = result.get("brain_client")
        mic_ok = bool(result.get("mic_ok", True))

        orb.mic_monitor = mic_monitor  # type: ignore[assignment]
        orb.brain_client = brain_client

        initial_state = OrbState(args.state)
        if not mic_ok and initial_state == OrbState.SLEEPING:
            initial_state = OrbState.ERROR
        orb.set_state(initial_state)

        vosk_engine = result.get("vosk_engine")
        verifier = result.get("verifier")
        face_verifier = result.get("face_verifier")
        tts = result.get("tts")
        whisper_engine = result.get("whisper_engine")
        gemini_stt = result.get("gemini_stt")

        if not args.no_models and not args.no_mic and vosk_engine and verifier and tts:
            pipeline = VoicePipeline(
                config=config,
                mic_monitor=mic_monitor,  # type: ignore[arg-type]
                vosk_engine=vosk_engine,  # type: ignore[arg-type]
                speaker_verifier=verifier,  # type: ignore[arg-type]
                tts=tts,  # type: ignore[arg-type]
                brain_client=brain_client,  # type: ignore[arg-type]
                vault=vault,
                on_state=lambda st: orb.state_requested.emit(st),
                on_speaking_level=lambda lvl: orb.speaking_level_requested.emit(lvl),
                on_emergency_pause=lambda: orb.pause_requested.emit(),
                request_pin=pin_bridge.request_pin,
                on_quit_app=lambda: orb.quit_requested.emit(),
                whisper_engine=whisper_engine,  # type: ignore[arg-type]
                gemini_stt=gemini_stt,  # type: ignore[arg-type]
                emergency_controller=emergency_controller,
                on_chat_message=lambda role, text: orb.chat_message_received.emit(role, text),
                on_reply_mode_changed=lambda speak: orb.reply_mode_received.emit(speak),
                face_verifier=face_verifier,  # type: ignore[arg-type]
            )
            state["pipeline"] = pipeline
            orb.quit_requested.connect(quit_app)
            orb.manual_trigger_requested.connect(pipeline.trigger_manual_listen)
            orb.voice_lock_toggled.connect(pipeline.set_enforce_verification)
            orb.continuous_mode_toggled.connect(pipeline.set_continuous_mode)
            orb.text_command_submitted.connect(pipeline.submit_text_command)
            orb.reply_mode_toggled.connect(pipeline.set_speak_replies)
            pipeline.start()

    init_bridge.ready.connect(_on_init_ready)

    def _bootstrap_worker() -> None:
        bridge_cfg = config.get("bridge", {})
        stt_cfg = config.get("stt", {})
        vp_cfg = config.get("voiceprint", {})
        tts_cfg = config.get("tts", {})
        audio_cfg = config.get("audio", {})

        def start_brain() -> tuple[subprocess.Popen[bytes] | None, BrainClient]:
            session_token = os.environ.get("ASSISTENTE_SESSION_TOKEN", "")
            brain_proc: subprocess.Popen[bytes] | None = None
            port_box = {"port": int(bridge_cfg.get("port", 8765))}
            if not args.no_brain and not state["shutting_down"]:
                brain_proc, session_token = _start_brain_process(
                    config,
                    vault,
                    ephemeral_keys=args.ephemeral_keys,
                    port_out=port_box,
                )
                state["brain_proc"] = brain_proc
            client = BrainClient(
                host=str(bridge_cfg.get("host", "127.0.0.1")),
                port=port_box["port"],
                session_token=session_token,
            )
            if not args.no_brain and not state["shutting_down"]:
                if not client.connect(timeout=12.0):
                    logging.getLogger("assistente.main").warning(
                        "Falha inicial ao conectar WebSocket do cérebro Node (poll=%s)",
                        brain_proc.poll() if brain_proc is not None else "none",
                    )
            state["brain_client"] = client
            return brain_proc, client

        def start_mic() -> tuple[MicMonitor | None, bool]:
            if args.no_mic:
                return None, True
            monitor = MicMonitor(
                sample_rate=int(audio_cfg.get("sample_rate", 16000)),
                block_size=int(audio_cfg.get("block_size", 512)),
                smoothing=float(audio_cfg.get("rms_smoothing", 0.25)),
                gain=float(audio_cfg.get("rms_gain", 8.0)),
                noise_floor=float(audio_cfg.get("noise_floor", 0.005)),
                device=audio_cfg.get("device"),
            )
            ok = monitor.start()
            state["mic_monitor"] = monitor
            return monitor, ok

        vosk_engine = VoskEngine(
            model_path=ROOT_DIR / str(stt_cfg.get("vosk_model_path", "models/vosk-model-small-pt-0.3")),
            sample_rate=int(audio_cfg.get("sample_rate", 16000)),
            wake_word=str(stt_cfg.get("wake_word", "computador")),
            wake_words=list(stt_cfg.get("wake_words", ["computador", "assistente"])),
            emergency_phrase=str(stt_cfg.get("emergency_phrase", "silêncio total")),
            emergency_phrases=list(stt_cfg.get("emergency_phrases", [])) or None,
            openwakeword_model_path=stt_cfg.get("openwakeword_model_path") or None,
        )
        verifier = SpeakerVerifier(
            onnx_model_path=ROOT_DIR / str(vp_cfg.get("onnx_model_path", "")),
            store_path=ROOT_DIR / str(vp_cfg.get("store_path", "data/voiceprint.enc")),
            threshold=float(vp_cfg.get("similarity_threshold", 0.52)),
            sample_rate=int(audio_cfg.get("sample_rate", 16000)),
            vault=vault,
        )
        face_cfg = config.get("face_id", {})
        face_verifier: FaceVerifier | None = None
        if bool(face_cfg.get("enabled", False)):
            face_verifier = FaceVerifier(
                detector_model_path=ROOT_DIR / str(face_cfg.get("detector_model_path", "models/face/face_detection_yunet_2023mar.onnx")),
                recognizer_model_path=ROOT_DIR / str(face_cfg.get("recognizer_model_path", "models/face/face_recognition_sface_2021dec.onnx")),
                store_path=ROOT_DIR / str(face_cfg.get("store_path", "data/faceprint.enc")),
                threshold=float(face_cfg.get("similarity_threshold", 0.38)),
                camera_index=int(face_cfg.get("camera_index", 0)),
                vault=vault,
            )
        tts = PiperTTS(
            model_path=ROOT_DIR / str(tts_cfg.get("piper_model_path", "")),
            config_path=ROOT_DIR / str(tts_cfg.get("piper_config_path", "")),
            speaker_id=int(tts_cfg.get("speaker_id", 0)),
            length_scale=float(tts_cfg.get("length_scale", 1.0)),
        )
        whisper_engine: WhisperEngine | None = None
        if bool(stt_cfg.get("whisper_enabled", True)):
            whisper_engine = WhisperEngine(
                model_size=str(stt_cfg.get("whisper_model", "base")),
                download_root=ROOT_DIR / str(stt_cfg.get("whisper_dir", "models/whisper")),
            )

        gemini_stt: GeminiSTTEngine | None = None
        if bool(stt_cfg.get("gemini_stt_enabled", True)) and not bool(config.get("privacy", {}).get("offline_only", False)):
            gemini_stt = GeminiSTTEngine(
                vault=None if args.ephemeral_keys else vault,
                model=str(stt_cfg.get("gemini_model", "auto")),
                custom_vocab=[
                    str(config.get("profile", {}).get("assistant_name", "Ônix")),
                    str(config.get("profile", {}).get("owner_name", "Loreny")),
                    "Nicoly",
                    "WhatsApp",
                    "YouTube Music",
                    "Gmail",
                    "GitHub",
                    "Brave",
                    "TeamViewer",
                ],
            )

        should_preload_whisper = (
            whisper_engine is not None
            and (
                bool(stt_cfg.get("whisper_preload", False))
                or gemini_stt is None
                or not gemini_stt.is_ready
            )
        )

        def load_verifier() -> None:
            if not args.ephemeral_keys:
                verifier.load()
            elif verifier.model_available:
                import sherpa_onnx
                cfg_vp = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
                    model=str(verifier.onnx_model_path),
                    num_threads=1,
                    debug=False,
                    provider="cpu",
                )
                if cfg_vp.validate():
                    verifier._extractor = sherpa_onnx.SpeakerEmbeddingExtractor(cfg_vp)

        with ThreadPoolExecutor(max_workers=6) as pool:
            f_brain = pool.submit(start_brain)
            f_mic = pool.submit(start_mic)
            f_models = []
            if not args.no_models:
                f_models.append(pool.submit(vosk_engine.load))
                if should_preload_whisper and whisper_engine is not None:
                    f_models.append(pool.submit(whisper_engine.load))
                f_models.append(pool.submit(load_verifier))
                if face_verifier is not None and not args.ephemeral_keys:
                    f_models.append(pool.submit(face_verifier.load))
                f_models.append(pool.submit(tts.load))
            _, brain_client = f_brain.result()
            mic_monitor, mic_ok = f_mic.result()
            for fm in f_models:
                fm.result()

        init_bridge.ready.emit({
            "brain_client": brain_client,
            "mic_monitor": mic_monitor,
            "mic_ok": mic_ok,
            "vosk_engine": vosk_engine,
            "verifier": verifier,
            "face_verifier": face_verifier,
            "tts": tts,
            "whisper_engine": whisper_engine,
            "gemini_stt": gemini_stt,
        })

    threading.Thread(target=_bootstrap_worker, name="onix-bootstrap", daemon=True).start()

    exit_code = app.exec()
    if state["pipeline"] is not None:
        state["pipeline"].stop()  # type: ignore[union-attr]
    if state["brain_client"] is not None:
        state["brain_client"].close()  # type: ignore[union-attr]
    brain_proc = state["brain_proc"]
    if isinstance(brain_proc, subprocess.Popen) and brain_proc.poll() is None:
        brain_proc.terminate()
    emergency_hotkey.unregister()
    orb.cleanup()
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
