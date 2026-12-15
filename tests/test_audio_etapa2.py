"""Unit tests for Etapa 2: audio device recovery, Piper SynthesisConfig, barge-in, and Gemini Live."""

from __future__ import annotations

import asyncio
import queue
import sys
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import numpy as np
import pytest

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from python.ai.gemini_live import GeminiLiveAssistant
from python.audio import mic_monitor as mic_mod
from python.audio.mic_monitor import MicMonitor, refresh_audio_devices
from python.audio.tts_piper import PiperTTS
from python.audio.voice_pipeline import VoicePipeline
from python.ui.states import OrbState


def test_refresh_audio_devices_guard_and_reinit(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[str] = []
    fake_sd_ok = SimpleNamespace(
        _terminate=lambda: calls.append("terminate"),
        _initialize=lambda: calls.append("initialize"),
    )
    monkeypatch.setattr(mic_mod, "sd", fake_sd_ok)
    assert refresh_audio_devices() is True
    assert calls == ["terminate", "initialize"]

    fake_sd_no_hooks = SimpleNamespace()
    monkeypatch.setattr(mic_mod, "sd", fake_sd_no_hooks)
    assert refresh_audio_devices() is False


def test_mic_monitor_redetects_after_stream_error_and_device_change(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    events: list[str] = []
    device_lists = [
        [{"name": "Built-in Mic", "max_input_channels": 1, "max_output_channels": 0}],
        [{"name": "Built-in Mic", "max_input_channels": 1, "max_output_channels": 0}],
        [
            {"name": "Built-in Mic", "max_input_channels": 1, "max_output_channels": 0},
            {"name": "USB Headset", "max_input_channels": 1, "max_output_channels": 2},
        ],
    ]
    query_idx = {"i": 0}
    open_attempts = {"n": 0}

    class FakeInputStream:
        def __init__(self, **kwargs: object) -> None:
            del kwargs
            open_attempts["n"] += 1
            if open_attempts["n"] == 1:
                raise RuntimeError("Invalid device after unplug")
            self.active = True

        def start(self) -> None:
            events.append("stream_start")

        def stop(self) -> None:
            events.append("stream_stop")
            self.active = False

        def close(self) -> None:
            events.append("stream_close")

    def fake_query_devices() -> list[dict[str, object]]:
        idx = min(query_idx["i"], len(device_lists) - 1)
        return device_lists[idx]

    fake_sd = SimpleNamespace(
        InputStream=FakeInputStream,
        query_devices=fake_query_devices,
        default=SimpleNamespace(device=(0, 0)),
        _terminate=lambda: events.append("pa_terminate"),
        _initialize=lambda: events.append("pa_initialize"),
    )
    monkeypatch.setattr(mic_mod, "sd", fake_sd)

    mon = MicMonitor(sample_rate=16000, block_size=512)
    assert mon.start() is True
    assert open_attempts["n"] == 2
    assert "pa_terminate" in events and "pa_initialize" in events

    # Simulate USB device plugged in later
    query_idx["i"] = 2
    events.clear()
    assert mon.ensure_alive() is True
    assert "stream_stop" in events
    assert "pa_terminate" in events
    assert "pa_initialize" in events
    assert "stream_start" in events
    mon.stop()


def test_piper_tts_applies_synthesis_config_and_retries_on_output_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from python.audio import tts_piper as tts_mod

    captured_cfg: dict[str, object] = {}

    class FakeVoice:
        def synthesize(self, text: str, syn_config: object = None):
            captured_cfg["text"] = text
            captured_cfg["syn_config"] = syn_config
            pcm = np.full(1024, 0.1, dtype=np.float32)
            yield SimpleNamespace(sample_rate=22050, audio_float_array=pcm)

    out_attempts = {"n": 0}
    refresh_calls = {"n": 0}

    class FakeOutputStream:
        def __init__(self, **kwargs: object) -> None:
            del kwargs
            out_attempts["n"] += 1
            if out_attempts["n"] == 1:
                raise RuntimeError("Output device changed")

        def __enter__(self) -> FakeOutputStream:
            return self

        def __exit__(self, *args: object) -> None:
            return None

        def write(self, data: np.ndarray) -> None:
            assert data.ndim == 2

    monkeypatch.setattr(tts_mod.sd, "OutputStream", FakeOutputStream)
    monkeypatch.setattr(
        tts_mod,
        "refresh_audio_devices",
        lambda: refresh_calls.__setitem__("n", refresh_calls["n"] + 1) or True,
    )

    tts = PiperTTS(model_path="models/piper/fake.onnx", speaker_id=2, length_scale=1.15)
    tts._voice = FakeVoice()

    levels: list[float] = []
    assert tts.speak("Olá Loreny", on_level=levels.append) is True
    assert captured_cfg["text"] == "Olá Loreny"
    syn = captured_cfg["syn_config"]
    assert syn is not None
    assert getattr(syn, "speaker_id", None) == 2
    assert getattr(syn, "length_scale", None) == pytest.approx(1.15)
    assert out_attempts["n"] == 2
    assert refresh_calls["n"] == 1
    assert levels[-1] == 0.0


def test_voice_pipeline_barge_in_preserves_post_interruption_chunks() -> None:
    states: list[OrbState] = []

    class DummyVosk:
        is_ready = True

        def __init__(self) -> None:
            self.captured_chunks = 0

        def start_command_capture(self) -> None:
            self.captured_chunks = 0

        def process_command_chunk(self, chunk: np.ndarray) -> object | None:
            del chunk
            self.captured_chunks += 1
            return None

        def get_command_partial(self) -> str:
            return ""

        def finish_command_capture(self) -> object:
            return SimpleNamespace(text="que horas são", confidence=0.9)

        def reset_wake(self) -> None:
            pass

    class DummyVerifier:
        def verify(self, audio: np.ndarray) -> object:
            del audio
            return SimpleNamespace(enrolled=False, verified=True, score=1.0, reason="none")

    class DummyTTS:
        is_ready = True

        def __init__(self) -> None:
            self.stopped = False

        def stop(self) -> None:
            self.stopped = True

        def speak(self, text: str, on_level: object = None) -> bool:
            del text, on_level
            # Simulate barge-in occurring during playback
            return False

    class DummyBrain:
        is_connected = True

        def __init__(self) -> None:
            self.calls = 0

        def request(self, payload: dict[str, object], timeout: float = 2.0) -> dict[str, object]:
            del timeout
            self.calls += 1
            if payload.get("type") == "command" and self.calls == 1:
                return {"status": "ok", "reply": "Primeira resposta longa"}
            return {"status": "ok", "reply": "Agora são dez horas"}

    class DummyVault:
        def get(self, name: str) -> str | None:
            del name
            return None

        def verify_pin(self, pin: str) -> bool:
            del pin
            return False

    vosk = DummyVosk()
    tts = DummyTTS()
    brain = DummyBrain()
    pipeline = VoicePipeline(
        config={
            "stt": {"silence_end_sec": 0.05, "listen_timeout_sec": 0.25, "barge_in_enabled": True},
            "integrations": {"gemini_live": {"enabled": False}},
        },
        mic_monitor=None,
        vosk_engine=vosk,  # type: ignore[arg-type]
        speaker_verifier=DummyVerifier(),  # type: ignore[arg-type]
        tts=tts,  # type: ignore[arg-type]
        brain_client=brain,  # type: ignore[arg-type]
        vault=DummyVault(),  # type: ignore[arg-type]
        on_state=states.append,
        on_speaking_level=lambda _lvl: None,
        on_emergency_pause=lambda: None,
        request_pin=lambda _s, _c: (False, "", ""),
    )

    # Simulate _speak triggering barge-in via loud mic chunks
    post_barge_chunk = np.full(512, 0.35, dtype=np.float32)

    def _interrupting_speak(text: str, on_level: object = None) -> bool:
        del text, on_level
        for _ in range(9):
            pipeline._enqueue_chunk(post_barge_chunk)
        return False

    tts.speak = _interrupting_speak  # type: ignore[method-assign]

    interrupted = pipeline._handle_command("fala comigo", 0.9, np.ones(1600, dtype=np.float32))
    assert interrupted is True
    assert tts.stopped is True
    # Queued chunks after barge-in MUST remain intact
    assert pipeline._queue.qsize() >= 2

    # Next utterance capture consumes those preserved chunks directly
    pipeline._drain_queue_called = False  # sanity marker only
    text, conf, audio = pipeline._listen_utterance(timeout_sec=0.15)
    assert text == "que horas são"
    assert conf == pytest.approx(0.9)
    assert vosk.captured_chunks >= 2
    assert audio.size >= 1024


def test_gemini_live_assistant_missing_key_and_config(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    cfg = {
        "profile": {"assistant_name": "Ônix", "owner_name": "Loreny"},
        "integrations": {
            "gemini_live": {
                "enabled": True,
                "model": "gemini-4-live",
                "voice_name": "Aoede",
                "input_sample_rate": 16000,
                "output_sample_rate": 24000,
            }
        },
    }
    log_file = tmp_path / "gemini_live.log"
    live = GeminiLiveAssistant(config=cfg, api_key="", log_path=log_file)
    assert live.model == "gemini-4-live"
    assert live.input_sample_rate == 16000
    assert live.output_sample_rate == 24000
    assert live.is_available is False

    q: queue.Queue[np.ndarray | None] = queue.Queue()
    q.put(None)
    assert asyncio.run(live.run_session(q, play_audio=False)) is False
    assert "GEMINI_API_KEY" in (live.last_error or "")


def test_gemini_live_assistant_streaming_barge_in_and_tool_bridge(tmp_path: Path) -> None:
    states: list[OrbState] = []
    levels: list[float] = []
    tool_calls: list[tuple[str, dict[str, object]]] = []
    sent_audio: list[object] = []
    sent_tools: list[object] = []
    client_init_args: dict[str, object] = {}

    pcm_out = (np.full(480, 0.25, dtype=np.float32) * 32767.0).astype(np.int16).tobytes()

    msg_tool = SimpleNamespace(
        server_content=None,
        tool_call=SimpleNamespace(
            function_calls=[
                SimpleNamespace(id="call-1", name="execute_local_command", args={"command": "que horas são"})
            ]
        ),
        go_away=None,
    )
    msg_audio = SimpleNamespace(
        server_content=SimpleNamespace(
            interrupted=False,
            input_transcription=None,
            output_transcription=SimpleNamespace(text="Agora são dez horas."),
            model_turn=SimpleNamespace(
                parts=[SimpleNamespace(inline_data=SimpleNamespace(data=pcm_out))]
            ),
            turn_complete=False,
        ),
        tool_call=None,
        go_away=None,
    )
    msg_interrupted = SimpleNamespace(
        server_content=SimpleNamespace(
            interrupted=True,
            input_transcription=None,
            output_transcription=None,
            model_turn=None,
            turn_complete=True,
        ),
        tool_call=None,
        go_away=None,
    )

    class FakeSession:
        def __init__(self) -> None:
            self._delivered = False

        async def send_realtime_input(self, **kwargs: object) -> None:
            sent_audio.append(kwargs.get("audio"))

        async def send_tool_response(self, **kwargs: object) -> None:
            sent_tools.append(kwargs.get("function_responses"))

        async def receive(self):
            if not self._delivered:
                self._delivered = True
                yield msg_tool
                yield msg_audio
                yield msg_interrupted

    class FakeConnectCM:
        def __init__(self, session: FakeSession) -> None:
            self.session = session

        async def __aenter__(self) -> FakeSession:
            return self.session

        async def __aexit__(self, *args: object) -> None:
            return None

    class FakeClient:
        def __init__(self, **kwargs: object) -> None:
            client_init_args.update(kwargs)
            self._session = FakeSession()
            self.aio = SimpleNamespace(
                live=SimpleNamespace(
                    connect=lambda model, config: self._connect(model, config)
                )
            )

        def _connect(self, model: str, config: object) -> FakeConnectCM:
            client_init_args["connect_model"] = model
            client_init_args["connect_config"] = config
            return FakeConnectCM(self._session)

    def _on_tool(name: str, args: dict[str, object]) -> dict[str, object]:
        tool_calls.append((name, args))
        return {"status": "ok", "reply": "São dez horas."}

    cfg = {
        "profile": {"assistant_name": "Ônix", "owner_name": "Loreny"},
        "integrations": {
            "gemini_live": {
                "enabled": True,
                "model": "gemini-4-live",
                "voice_name": "Aoede",
                "input_sample_rate": 16000,
                "output_sample_rate": 24000,
            }
        },
    }
    secret_key = "SUPER-SECRET-TEST-KEY-999"
    log_file = tmp_path / "gemini_live.log"
    live = GeminiLiveAssistant(
        config=cfg,
        api_key=secret_key,
        on_state=states.append,
        on_speaking_level=levels.append,
        on_tool_call=_on_tool,
        client_factory=lambda **kw: FakeClient(**kw),
        log_path=log_file,
    )

    assert live.is_available is True

    audio_q: queue.Queue[np.ndarray | None] = queue.Queue()
    audio_q.put(np.full(320, 0.1, dtype=np.float32))
    audio_q.put(None)

    ok = asyncio.run(live.run_session(audio_q, play_audio=False))
    assert ok is True
    assert client_init_args["http_options"] == {"api_version": "v1beta"}
    assert client_init_args["connect_model"] == "gemini-4-live"
    assert len(sent_audio) >= 1
    assert tool_calls == [("execute_local_command", {"command": "que horas são"})]
    assert len(sent_tools) == 1
    assert OrbState.SPEAKING in states
    assert OrbState.LISTENING in states
    assert levels[-1] == 0.0

    # Ensure API key never appears in logs even on error
    def _failing_client(**kwargs: object) -> object:
        raise RuntimeError(f"Auth error with {secret_key}")

    live_err = GeminiLiveAssistant(
        config=cfg,
        api_key=secret_key,
        client_factory=_failing_client,
        log_path=log_file,
    )
    audio_q2: queue.Queue[np.ndarray | None] = queue.Queue()
    audio_q2.put(None)
    assert asyncio.run(live_err.run_session(audio_q2, play_audio=False)) is False
    assert secret_key not in (live_err.last_error or "")
    assert secret_key not in log_file.read_text(encoding="utf-8")


def test_voice_pipeline_falls_back_when_gemini_live_fails() -> None:
    states: list[OrbState] = []

    class DummyVosk:
        is_ready = True

        def start_command_capture(self) -> None:
            pass

        def process_command_chunk(self, chunk: np.ndarray) -> object | None:
            del chunk
            return None

        def get_command_partial(self) -> str:
            return ""

        def finish_command_capture(self) -> object:
            return SimpleNamespace(text="que horas são", confidence=0.92)

        def reset_wake(self) -> None:
            pass

    class DummyVerifier:
        def verify(self, audio: np.ndarray) -> object:
            del audio
            return SimpleNamespace(enrolled=False, verified=True, score=1.0, reason="none")

    class DummyTTS:
        is_ready = False

        def stop(self) -> None:
            pass

        def speak(self, text: str, on_level: object = None) -> bool:
            del text, on_level
            return True

    class DummyBrain:
        is_connected = True

        def __init__(self) -> None:
            self.commands: list[str] = []

        def request(self, payload: dict[str, object], timeout: float = 2.0) -> dict[str, object]:
            del timeout
            if payload.get("type") == "command":
                self.commands.append(str(payload.get("text")))
            return {"status": "ok", "reply": "São dez horas."}

    class DummyVault:
        def get(self, name: str) -> str | None:
            del name
            return None

        def verify_pin(self, pin: str) -> bool:
            del pin
            return False

    fake_live = MagicMock()
    fake_live.is_available = True
    stale_chunk = np.full(512, 0.99, dtype=np.float32)
    fresh_chunk = np.full(512, 0.25, dtype=np.float32)

    def _fail_live_then_push_fresh(**_kwargs: object) -> bool:
        # Stale audio in queue/preroll during failed Live session must be drained before local listen
        assert pipeline._queue.qsize() >= 1
        threading.Timer(0.05, lambda: pipeline._queue.put(fresh_chunk)).start()
        return False

    fake_live.run_session_sync.side_effect = _fail_live_then_push_fresh

    brain = DummyBrain()
    pipeline = VoicePipeline(
        config={
            "stt": {"silence_end_sec": 0.05, "listen_timeout_sec": 0.30},
            "integrations": {"gemini_live": {"enabled": True}},
        },
        mic_monitor=None,
        vosk_engine=DummyVosk(),  # type: ignore[arg-type]
        speaker_verifier=DummyVerifier(),  # type: ignore[arg-type]
        tts=DummyTTS(),  # type: ignore[arg-type]
        brain_client=brain,  # type: ignore[arg-type]
        vault=DummyVault(),  # type: ignore[arg-type]
        on_state=states.append,
        on_speaking_level=lambda _lvl: None,
        on_emergency_pause=lambda: None,
        request_pin=lambda _s, _c: (False, "", ""),
        gemini_live=fake_live,
    )

    pipeline._continuous_mode.set()
    pipeline._preroll.append(stale_chunk)
    pipeline._queue.put(stale_chunk)

    # Run _run in a thread and stop after first fallback command completes
    def _stop_after_cmd() -> None:
        deadline = threading.Event()
        for _ in range(40):
            if brain.commands:
                break
            deadline.wait(0.05)
        pipeline._stop_event.set()
        pipeline._queue.put(None)

    stopper = threading.Thread(target=_stop_after_cmd, daemon=True)
    stopper.start()
    pipeline._run()
    stopper.join(timeout=1.5)

    assert fake_live.run_session_sync.called
    assert brain.commands == ["que horas são"]
    assert pipeline._live_backoff_sec >= 15.0
    assert pipeline._live_retry_after > 0.0


def test_mic_monitor_stop_exception_on_unplug_still_recovers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    events: list[str] = []
    attempts = {"n": 0}

    class UnpluggingInputStream:
        def __init__(self, **kwargs: object) -> None:
            del kwargs
            attempts["n"] += 1
            self.active = attempts["n"] > 1

        def start(self) -> None:
            events.append(f"start_{attempts['n']}")

        def stop(self) -> None:
            events.append("stop_raises")
            raise RuntimeError("PortAudioError: device unplugged")

        def close(self) -> None:
            events.append("close_raises")
            raise RuntimeError("PortAudioError: invalid stream")

    fake_sd = SimpleNamespace(
        InputStream=UnpluggingInputStream,
        query_devices=lambda: [{"name": "USB Mic", "max_input_channels": 1, "max_output_channels": 0}],
        default=SimpleNamespace(device=(0, 0)),
        _terminate=lambda: events.append("terminate"),
        _initialize=lambda: events.append("initialize"),
    )
    monkeypatch.setattr(mic_mod, "sd", fake_sd)

    mon = MicMonitor(sample_rate=16000, block_size=512)
    assert mon.start() is True
    assert mon.ensure_alive() is True
    assert "stop_raises" in events
    assert "close_raises" in events
    assert "terminate" in events
    assert "start_2" in events
    mon.stop()


def test_piper_tts_retry_failure_returns_false_and_blocks_refresh_during_playback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from python.audio import tts_piper as tts_mod

    class FakeVoice:
        def synthesize(self, text: str, syn_config: object = None):
            del text, syn_config
            yield SimpleNamespace(sample_rate=22050, audio_float_array=np.full(512, 0.1, dtype=np.float32))

    class AlwaysFailOutputStream:
        def __init__(self, **kwargs: object) -> None:
            del kwargs
            raise RuntimeError("No output device")

    monkeypatch.setattr(tts_mod.sd, "OutputStream", AlwaysFailOutputStream)
    monkeypatch.setattr(tts_mod, "refresh_audio_devices", lambda: True)

    tts = PiperTTS(model_path="models/piper/fake.onnx")
    tts._voice = FakeVoice()
    assert tts.speak("Falha controlada") is False

    # Verify refresh_audio_devices refuses to tear down PortAudio while OutputStream is active
    terminate_calls = {"n": 0}
    monkeypatch.setattr(
        mic_mod,
        "sd",
        SimpleNamespace(
            _terminate=lambda: terminate_calls.__setitem__("n", terminate_calls["n"] + 1),
            _initialize=lambda: None,
        ),
    )
    entered_mid_playback: list[bool] = []

    class MidPlaybackStream:
        def __init__(self, **kwargs: object) -> None:
            del kwargs

        def __enter__(self) -> MidPlaybackStream:
            return self

        def __exit__(self, *args: object) -> None:
            return None

        def write(self, data: np.ndarray) -> None:
            del data
            # While OutputStream is active, refresh_audio_devices() must NOT call _terminate()
            entered_mid_playback.append(refresh_audio_devices())

    monkeypatch.setattr(tts_mod.sd, "OutputStream", MidPlaybackStream)
    monkeypatch.setattr(tts_mod, "refresh_audio_devices", refresh_audio_devices)
    assert tts.speak("Teste concorrência") is True
    assert entered_mid_playback and all(res is False for res in entered_mid_playback)
    assert terminate_calls["n"] == 0
    assert mic_mod.get_active_output_streams() == 0


def test_gemini_live_non_blocking_tool_call_and_drain_past_none(tmp_path: Path) -> None:
    import time as pytime

    heartbeat_ticks = {"n": 0}
    sent_tools: list[object] = []

    msg_tool = SimpleNamespace(
        server_content=None,
        tool_call=SimpleNamespace(
            function_calls=[
                SimpleNamespace(id="c1", name="execute_local_command", args={"command": "status"})
            ]
        ),
        go_away=None,
    )
    msg_done = SimpleNamespace(
        server_content=SimpleNamespace(
            interrupted=False,
            input_transcription=None,
            output_transcription=None,
            model_turn=None,
            turn_complete=True,
        ),
        tool_call=None,
        go_away=None,
    )

    class FakeSession:
        def __init__(self) -> None:
            self._sent = False

        async def send_realtime_input(self, **kwargs: object) -> None:
            del kwargs

        async def send_tool_response(self, **kwargs: object) -> None:
            sent_tools.append(kwargs.get("function_responses"))

        async def receive(self):
            if not self._sent:
                self._sent = True
                yield msg_tool
                yield msg_done

    class FakeConnectCM:
        def __init__(self, session: FakeSession) -> None:
            self._s = session

        async def __aenter__(self) -> FakeSession:
            return self._s

        async def __aexit__(self, *args: object) -> None:
            return None

    class FakeClient:
        def __init__(self, **_kw: object) -> None:
            self._s = FakeSession()
            self.aio = SimpleNamespace(live=SimpleNamespace(connect=lambda **_k: FakeConnectCM(self._s)))

    def _slow_sync_tool(name: str, args: dict[str, object]) -> dict[str, object]:
        del name, args
        pytime.sleep(0.12)
        return {"status": "ok", "reply": "feito"}

    cfg = {"integrations": {"gemini_live": {"enabled": True, "model": "gemini-4-live"}}}
    live = GeminiLiveAssistant(
        config=cfg,
        api_key="test-key",
        on_tool_call=_slow_sync_tool,
        client_factory=lambda **kw: FakeClient(**kw),
        log_path=tmp_path / "live.log",
    )

    # Verify _drain_output_queue clears past None sentinel
    live._audio_out_queue.put(None)
    live._audio_out_queue.put(np.ones(10, dtype=np.float32))
    live._drain_output_queue()
    assert live._audio_out_queue.empty()

    async def _run_with_heartbeat() -> bool:
        stop_hb = False

        async def _hb() -> None:
            while not stop_hb:
                heartbeat_ticks["n"] += 1
                await asyncio.sleep(0.02)

        hb_task = asyncio.create_task(_hb())
        q: queue.Queue[np.ndarray | None] = queue.Queue()
        q.put(None)  # Finite source finishes send_task immediately; recv_task must STILL complete!
        try:
            return await live.run_session(q, play_audio=False)
        finally:
            stop_hb = True
            await hb_task

    assert asyncio.run(_run_with_heartbeat()) is True
    assert len(sent_tools) == 1
    assert heartbeat_ticks["n"] >= 3


def test_voice_pipeline_continuous_barge_in_loop_and_go_away_backoff() -> None:
    captured_phases: list[str] = []

    class DummyVosk:
        is_ready = True

        def start_command_capture(self) -> None:
            pass

        def process_command_chunk(self, chunk: np.ndarray) -> object | None:
            del chunk
            return None

        def get_command_partial(self) -> str:
            return ""

        def finish_command_capture(self) -> object:
            return SimpleNamespace(text="comando continuo", confidence=0.9)

        def reset_wake(self) -> None:
            pass

    class DummyVerifier:
        is_enrolled = True

        def verify(self, audio: np.ndarray) -> object:
            del audio
            return SimpleNamespace(enrolled=True, verified=False, score=0.1, reason="mismatch")

    class DummyTTS:
        is_ready = True

        def stop(self) -> None:
            pass

        def speak(self, text: str, on_level: object = None) -> bool:
            del text, on_level
            return True

    class DummyBrain:
        is_connected = True

        def __init__(self) -> None:
            self.payloads: list[dict[str, object]] = []

        def request(self, payload: dict[str, object], timeout: float = 2.0) -> dict[str, object]:
            del timeout
            self.payloads.append(payload)
            return {"status": "ok", "reply": "ok", "notifications": []}

    class DummyVault:
        def get(self, name: str) -> str | None:
            del name
            return None

        def verify_pin(self, pin: str) -> bool:
            del pin
            return False

    fake_live = MagicMock()
    fake_live.is_available = True
    fake_live.last_close_reason = "go_away"
    fake_live.run_session_sync.return_value = True

    brain = DummyBrain()
    pipeline = VoicePipeline(
        config={
            "stt": {"silence_end_sec": 0.05, "listen_timeout_sec": 0.15},
            "voiceprint": {"enforce_verification": True},
            "integrations": {"gemini_live": {"enabled": True}},
        },
        mic_monitor=None,
        vosk_engine=DummyVosk(),  # type: ignore[arg-type]
        speaker_verifier=DummyVerifier(),  # type: ignore[arg-type]
        tts=DummyTTS(),  # type: ignore[arg-type]
        brain_client=brain,  # type: ignore[arg-type]
        vault=DummyVault(),  # type: ignore[arg-type]
        on_state=lambda _s: None,
        on_speaking_level=lambda _lvl: None,
        on_emergency_pause=lambda: None,
        request_pin=lambda _s, _c: (False, "", ""),
        gemini_live=fake_live,
    )

    # Verify Live tool call does not hardcode speakerVerified=True when enrolled + enforced
    pipeline._handle_live_tool_call("execute_local_command", {"command": "abrir navegador"})
    assert brain.payloads[-1]["speakerVerified"] is False
    assert brain.payloads[-1]["speakerEnrolled"] is True

    # Verify go_away backoff + continuous local barge-in loop executes _capture_barge_in_followup
    calls = {"cmd": 0}

    def _fake_listen(timeout_sec: float, preroll_chunks: object = None) -> tuple[str, float, np.ndarray]:
        del timeout_sec, preroll_chunks
        return "abrir relogio", 0.9, np.ones(1600, dtype=np.float32)

    def _fake_handle(text: str, conf: float, audio: np.ndarray) -> bool:
        del text, conf, audio
        calls["cmd"] += 1
        captured_phases.append(f"cmd_{calls['cmd']}")
        return calls["cmd"] == 1  # first command interrupted by barge-in!

    def _fake_followup() -> bool:
        captured_phases.append("barge_in_followup")
        pipeline._stop_event.set()
        return False

    pipeline._listen_utterance = _fake_listen  # type: ignore[method-assign]
    pipeline._handle_command = _fake_handle  # type: ignore[method-assign]
    pipeline._capture_barge_in_followup = _fake_followup  # type: ignore[method-assign]

    pipeline._continuous_mode.set()
    pipeline._run()

    assert fake_live.run_session_sync.call_count == 1
    assert pipeline._live_backoff_sec >= 2.0
    assert captured_phases == ["cmd_1", "barge_in_followup"]


def test_mic_monitor_fallback_when_default_minus_one_and_backoff_without_mic(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. When default input is -1 but a real mic exists at index 1, select index 1 automatically
    opened_devices: list[object] = []

    class OkStream:
        def __init__(self, **kwargs: object) -> None:
            opened_devices.append(kwargs.get("device"))
            self.active = True

        def start(self) -> None:
            pass

        def stop(self) -> None:
            self.active = False

        def close(self) -> None:
            pass

    fake_sd_with_fallback = SimpleNamespace(
        InputStream=OkStream,
        query_devices=lambda: [
            {"name": "Mapeador de som da Microsoft - Input", "max_input_channels": 2, "max_output_channels": 0},
            {"name": "Microfone Realtek", "max_input_channels": 2, "max_output_channels": 0},
        ],
        default=SimpleNamespace(device=(-1, 0)),
        _terminate=lambda: None,
        _initialize=lambda: None,
    )
    monkeypatch.setattr(mic_mod, "sd", fake_sd_with_fallback)
    mon1 = MicMonitor(sample_rate=16000, block_size=512)
    assert mon1.start() is True
    assert opened_devices == [1]
    mon1.stop()

    # 2. When no input device exists (-1 error), backoff avoids PortAudio spam until a mic appears
    reinit_calls = {"n": 0}
    has_mic = {"val": False}

    class MissingStream:
        def __init__(self, **kwargs: object) -> None:
            if not has_mic["val"]:
                raise RuntimeError("Error querying device -1")
            opened_devices.append(kwargs.get("device"))
            self.active = True

        def start(self) -> None:
            pass

        def stop(self) -> None:
            self.active = False

        def close(self) -> None:
            pass

    fake_sd_none = SimpleNamespace(
        InputStream=MissingStream,
        query_devices=lambda: (
            [{"name": "USB Mic", "max_input_channels": 1, "max_output_channels": 0}]
            if has_mic["val"]
            else [{"name": "Speakers", "max_input_channels": 0, "max_output_channels": 2}]
        ),
        default=SimpleNamespace(device=(0 if has_mic["val"] else -1, 0)),
        _terminate=lambda: reinit_calls.__setitem__("n", reinit_calls["n"] + 1),
        _initialize=lambda: None,
    )
    monkeypatch.setattr(mic_mod, "sd", fake_sd_none)
    mon2 = MicMonitor(sample_rate=16000, block_size=512)
    assert mon2.start() is False
    assert reinit_calls["n"] == 1  # single refresh on initial failure, never 3x
    # Immediate ensure_alive without device change respects backoff and does NOT spam PortAudio
    assert mon2.ensure_alive() is False
    assert reinit_calls["n"] == 1

    # Plugging in a USB mic bypasses backoff immediately and opens stream
    has_mic["val"] = True
    assert mon2.ensure_alive() is True
    assert reinit_calls["n"] == 2
    mon2.stop()


def test_gemini_live_mic_gating_voice_and_tool_logging(tmp_path: Path) -> None:
    log_file = tmp_path / "live_gate.log"
    live = GeminiLiveAssistant(
        config={"integrations": {"gemini_live": {"enabled": True, "mic_tail_delay_sec": 0.25}}},
        api_key="test-key",
        log_path=log_file,
    )
    assert live.voice_name == "Charon"
    assert live._should_mute_mic() is False

    live._enqueue_output_audio(np.ones(128, dtype=np.float32))
    assert live._should_mute_mic() is True

    live.interrupt()
    assert live._should_mute_mic() is False

    instr = live.build_system_instruction()
    assert "execute_local_command" in instr
    assert "NUNCA" in instr


def test_etapa1_vad_15s_no_cutoff_anti_echo_and_sleep_window(monkeypatch: pytest.MonkeyPatch) -> None:
    from python.audio.vad import SileroVADDetector
    from python.audio import voice_pipeline as vp_mod

    vad = SileroVADDetector(threshold=0.45, use_silero=True)
    assert vad.using_silero is True
    assert vad.speech_probability(np.zeros(512, dtype=np.float32)) < 0.45
    vad.reset()

    # Deterministic clock for testing 15s utterance without sleeping 15s
    fake_now = {"t": 100.0}
    monkeypatch.setattr(vp_mod.time, "monotonic", lambda: fake_now["t"])

    class DummyVosk:
        is_ready = True
        def start_command_capture(self) -> None: pass
        def process_command_chunk(self, _c: np.ndarray): return None
        def get_command_partial(self) -> str: return ""
        def finish_command_capture(self):
            return SimpleNamespace(text="frase longa de quinze segundos completa", confidence=0.9)
        def reset_wake(self) -> None: pass

    class DummyTTS:
        is_ready = True
        def speak(self, _text: str, on_level: object = None) -> bool:
            return True
        def stop(self) -> None: pass

    class DummyBrain:
        is_connected = True
        def request(self, payload: dict[str, object], timeout: float = 5.0) -> dict[str, object]:
            del payload, timeout
            return {"status": "ok", "reply": "Entendido."}

    class DummyVerifier:
        is_enrolled = False
        def verify(self, _a: np.ndarray):
            return SimpleNamespace(enrolled=False, verified=True, score=1.0, reason="disabled")

    class DummyVault:
        def verify_pin(self, _p: str) -> bool: return False

    states: list[OrbState] = []
    pipeline = VoicePipeline(
        config={
            "stt": {
                "silence_end_sec": 0.8,
                "max_utterance_sec": 30.0,
                "tts_mute_cooldown_sec": 0.30,
                "conversation_window_sec": 30.0,
                "barge_in_enabled": False,
            },
            "voiceprint": {"enforce_verification": False},
            "integrations": {"gemini_live": {"enabled": False}},
        },
        mic_monitor=None,
        vosk_engine=DummyVosk(),  # type: ignore[arg-type]
        speaker_verifier=DummyVerifier(),  # type: ignore[arg-type]
        tts=DummyTTS(),  # type: ignore[arg-type]
        brain_client=DummyBrain(),  # type: ignore[arg-type]
        vault=DummyVault(),  # type: ignore[arg-type]
        on_state=states.append,
        on_speaking_level=lambda _l: None,
        on_emergency_pause=lambda: None,
        request_pin=lambda _s, _c: (False, "", ""),
    )

    # 1) Simulate 15 seconds of speech (> 8s timeout_sec) without being cut off at 8s
    speech_chunk = np.full(512, 0.25, dtype=np.float32)
    silence_chunk = np.zeros(512, dtype=np.float32)
    # 10 chunks advancing clock by 1.5s each = 15s of active speech, then 1s silence
    orig_get = pipeline._queue.get
    step = {"i": 0}

    def _stepped_get(timeout: float = 0.1) -> np.ndarray:
        del timeout
        i = step["i"]
        step["i"] += 1
        if i < 10:
            fake_now["t"] += 1.5  # total 15.0s > 8.0s no-speech timeout
            return speech_chunk
        fake_now["t"] += 0.9  # exceeds silence_end_sec=0.8
        return silence_chunk

    pipeline._queue.get = _stepped_get  # type: ignore[method-assign]
    text, _, _ = pipeline._listen_utterance(timeout_sec=8.0)
    pipeline._queue.get = orig_get  # type: ignore[method-assign]
    assert text == "frase longa de quinze segundos completa"
    assert pipeline._last_timings["capture_ms"] >= 14000.0

    # 2) Anti-echo 300ms mute after TTS
    pipeline._speak("Olá", final_state=OrbState.LISTENING)
    pipeline._enqueue_chunk(speech_chunk)  # within 0.30s -> dropped
    assert pipeline._queue.empty()
    fake_now["t"] += 0.35  # past 300ms cooldown -> accepted
    pipeline._enqueue_chunk(speech_chunk)
    assert pipeline._queue.qsize() == 1
    pipeline._drain_queue()

    # 3) "dorme" exits continuous mode
    pipeline._continuous_mode.set()
    pipeline._handle_command("dorme", 0.95, np.ones(1600, dtype=np.float32))
    assert not pipeline._continuous_mode.is_set()
    assert states[-1] == OrbState.SLEEPING


def test_extract_voice_prosody_returns_energy_and_speech_rate() -> None:
    from python.audio.voice_pipeline import _extract_voice_prosody

    t = np.linspace(0, 1.0, 16000, endpoint=False, dtype=np.float32)
    wave = 0.25 * np.sin(2.0 * np.pi * 220.0 * t).astype(np.float32)
    prosody = _extract_voice_prosody(wave, "oi onix tudo bem", sample_rate=16000)
    assert prosody["durationSec"] == 1.0
    assert prosody["rms"] > 0.15
    assert prosody["wordsPerSec"] == 4.0


def test_piper_tts_inserts_real_silence_on_ellipsis_pauses() -> None:
    from python.audio.tts_piper import PiperTTS

    class DummyVoice:
        def synthesize(self, text: str, syn_config=None):
            del text, syn_config
            yield SimpleNamespace(sample_rate=16000, audio_float_array=np.full(160, 0.2, dtype=np.float32))

    tts = PiperTTS("models/piper/pt_BR-faber-medium.onnx", length_scale=1.50)
    tts._voice = DummyVoice()
    pcm, sr = tts.synthesize_pcm("1... 2... 3")
    assert sr == 16000
    # 3 chunks (480) + 2 silence gaps of 0.55s (17600)
    assert pcm.size >= 17600 + 480




