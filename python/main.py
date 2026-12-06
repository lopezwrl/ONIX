"""Entrypoint for the personal voice assistant (UI + Audio + Brain launcher)."""

from __future__ import annotations

import argparse
import ctypes
import logging
import os
import signal
import subprocess
import sys
import threading
import time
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
from python.security.vault import SecretVault
from python.stt.vosk_engine import VoskEngine
from python.stt.whisper_engine import WhisperEngine
from python.ui.hotkey import GlobalHotkeyFilter
from python.ui.orb_window import FloatingOrbWindow
from python.ui.states import OrbState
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


def _start_brain_process(
    config: dict,
    vault: SecretVault,
    ephemeral_keys: bool = False,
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
    proc = subprocess.Popen(
        ["node", str(server_js)],
        cwd=str(ROOT_DIR / "brain"),
        env=env,
        creationflags=flags,
    )
    time.sleep(0.4)
    return proc, session_token


def _setup_logging() -> None:
    log_path = ROOT_DIR / "data" / "assistant.log"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    handlers: list[logging.Handler] = [logging.FileHandler(log_path, encoding="utf-8")]
    if sys.stdout is not None:
        handlers.append(logging.StreamHandler(sys.stdout))
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        handlers=handlers,
    )


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    _setup_logging()
    config = load_config()

    app = QApplication(sys.argv)
    app.setQuitOnLastWindowClosed(False)

    vault = SecretVault()
    brain_proc: subprocess.Popen[bytes] | None = None
    session_token = os.environ.get("ASSISTENTE_SESSION_TOKEN", "")

    if not args.no_brain:
        brain_proc, session_token = _start_brain_process(
            config,
            vault,
            ephemeral_keys=args.ephemeral_keys,
        )

    bridge_cfg = config.get("bridge", {})
    brain_client = BrainClient(
        host=str(bridge_cfg.get("host", "127.0.0.1")),
        port=int(bridge_cfg.get("port", 8765)),
        session_token=session_token,
    )
    if not args.no_brain:
        brain_client.connect(timeout=2.5)

    mic_monitor: MicMonitor | None = None
    mic_ok = True
    if not args.no_mic:
        audio_cfg = config.get("audio", {})
        mic_monitor = MicMonitor(
            sample_rate=int(audio_cfg.get("sample_rate", 16000)),
            block_size=int(audio_cfg.get("block_size", 512)),
            smoothing=float(audio_cfg.get("rms_smoothing", 0.25)),
            gain=float(audio_cfg.get("rms_gain", 8.0)),
            noise_floor=float(audio_cfg.get("noise_floor", 0.005)),
            device=audio_cfg.get("device"),
        )
        mic_ok = mic_monitor.start()

    stt_cfg = config.get("stt", {})
    vosk_engine = VoskEngine(
        model_path=ROOT_DIR / str(stt_cfg.get("vosk_model_path", "models/vosk-model-small-pt-0.3")),
        sample_rate=int(config.get("audio", {}).get("sample_rate", 16000)),
        wake_word=str(stt_cfg.get("wake_word", "computador")),
        wake_words=list(stt_cfg.get("wake_words", ["computador", "assistente"])),
        emergency_phrase=str(stt_cfg.get("emergency_phrase", "silêncio total")),
        openwakeword_model_path=stt_cfg.get("openwakeword_model_path") or None,
    )

    vp_cfg = config.get("voiceprint", {})
    verifier = SpeakerVerifier(
        onnx_model_path=ROOT_DIR / str(vp_cfg.get("onnx_model_path", "")),
        store_path=ROOT_DIR / str(vp_cfg.get("store_path", "data/voiceprint.enc")),
        threshold=float(vp_cfg.get("similarity_threshold", 0.65)),
        sample_rate=int(config.get("audio", {}).get("sample_rate", 16000)),
        vault=vault,
    )

    tts_cfg = config.get("tts", {})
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

    if not args.no_models:
        vosk_engine.load()
        if whisper_engine is not None:
            whisper_engine.load()
        if not args.ephemeral_keys:
            verifier.load()
        elif verifier.model_available:
            # Load ONNX extractor without accessing OS keyring during ephemeral RAM tests
            import sherpa_onnx
            cfg_vp = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
                model=str(verifier.onnx_model_path),
                num_threads=1,
                debug=False,
                provider="cpu",
            )
            if cfg_vp.validate():
                verifier._extractor = sherpa_onnx.SpeakerEmbeddingExtractor(cfg_vp)
        tts.load()

    pipeline: VoicePipeline | None = None

    def quit_app() -> None:
        if args.print_ram:
            py_ws, py_priv = get_process_ram_mb()
            node_ws, node_priv = (0.0, 0.0)
            if brain_proc is not None and brain_proc.poll() is None:
                node_ws, node_priv = get_process_ram_mb(brain_proc.pid)
            total_ws = py_ws + node_ws
            total_priv = py_priv + node_priv
            print(
                f"RAM_REPORT PythonWS={py_ws:.2f}MB NodeWS={node_ws:.2f}MB "
                f"TotalWS={total_ws:.2f}MB TotalPrivate={total_priv:.2f}MB",
                flush=True,
            )
        if pipeline is not None:
            pipeline.stop()
        brain_client.close()
        if brain_proc is not None and brain_proc.poll() is None:
            brain_proc.terminate()
            try:
                brain_proc.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                brain_proc.kill()
        hotkey_filter.unregister()
        orb.cleanup()
        app.quit()

    orb = FloatingOrbWindow(
        config=config,
        mic_monitor=mic_monitor,
        brain_client=brain_client if not args.no_brain else None,
        on_quit=quit_app,
    )
    initial_state = OrbState(args.state)
    if not mic_ok and initial_state == OrbState.SLEEPING:
        initial_state = OrbState.ERROR
    orb.set_state(initial_state)

    pin_bridge = _PinBridge(orb)
    if not args.no_models and not args.no_mic:
        pipeline = VoicePipeline(
            config=config,
            mic_monitor=mic_monitor,
            vosk_engine=vosk_engine,
            speaker_verifier=verifier,
            tts=tts,
            brain_client=brain_client,
            vault=vault,
            on_state=lambda st: orb.state_requested.emit(st),
            on_speaking_level=lambda lvl: orb.speaking_level_requested.emit(lvl),
            on_emergency_pause=lambda: orb.pause_requested.emit(),
            request_pin=pin_bridge.request_pin,
            on_quit_app=lambda: orb.quit_requested.emit(),
            whisper_engine=whisper_engine,
        )
        orb.quit_requested.connect(quit_app)
        orb.manual_trigger_requested.connect(pipeline.trigger_manual_listen)
        orb.voice_lock_toggled.connect(pipeline.set_enforce_verification)
        orb.continuous_mode_toggled.connect(pipeline.set_continuous_mode)
        pipeline.start()

    hotkey_combo = str(config.get("ui", {}).get("emergency_hotkey", "Ctrl+Alt+Shift+K"))

    def emergency_kill() -> None:
        if brain_proc is not None and brain_proc.poll() is None:
            brain_proc.kill()
        os._exit(0)

    hotkey_filter = GlobalHotkeyFilter(hotkey_id=1, on_trigger=emergency_kill)
    if hotkey_filter.register(hotkey_combo):
        app.installNativeEventFilter(hotkey_filter)

    signal.signal(signal.SIGINT, lambda *_: quit_app())

    if args.auto_exit > 0:
        QTimer.singleShot(int(args.auto_exit * 1000), quit_app)

    orb.show()
    exit_code = app.exec()
    if pipeline is not None:
        pipeline.stop()
    brain_client.close()
    if brain_proc is not None and brain_proc.poll() is None:
        brain_proc.terminate()
    hotkey_filter.unregister()
    orb.cleanup()
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
