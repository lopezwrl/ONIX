"""Gemini Live API full-duplex audio assistant using google-genai."""

from __future__ import annotations

import asyncio
import inspect
import logging
import os
import queue
import threading
import time
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any

import numpy as np
import sounddevice as sd

from python.audio.mic_monitor import (
    AUDIO_DEVICE_LOCK,
    compute_normalized_rms,
    refresh_audio_devices,
    register_output_stream,
)
from python.ui.states import OrbState

_ROOT_DIR = Path(__file__).resolve().parent.parent.parent
DEFAULT_LIVE_MODEL = "gemini-4-live"


def _configure_live_logger(log_path: Path | None = None) -> logging.Logger:
    """Configure dedicated logger for Gemini Live without duplicating handlers."""
    log = logging.getLogger("assistente.gemini_live")
    log.setLevel(logging.INFO)
    target = (log_path or (_ROOT_DIR / "logs" / "gemini_live.log")).resolve()
    existing_paths = {
        Path(h.baseFilename).resolve()
        for h in log.handlers
        if isinstance(h, logging.FileHandler)
    }
    if target not in existing_paths:
        if log_path is not None:
            for h in list(log.handlers):
                if isinstance(h, logging.FileHandler):
                    log.removeHandler(h)
                    h.close()
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            handler = logging.FileHandler(target, encoding="utf-8")
            handler.setFormatter(
                logging.Formatter("%(asctime)s [%(levelname)s] %(message)s")
            )
            log.addHandler(handler)
        except Exception:
            pass
    return log


def _sanitize_error(exc: BaseException, api_key: str | None = None) -> str:
    """Format an exception message while ensuring API keys are never logged."""
    msg = f"{type(exc).__name__}: {exc}"
    if api_key:
        msg = msg.replace(api_key, "[REDACTED]")
    return msg


def _float32_to_pcm16_bytes(samples: np.ndarray) -> bytes:
    """Convert mono float32 audio samples [-1.0, 1.0] to little-endian int16 PCM bytes."""
    if samples.size == 0:
        return b""
    clipped = np.clip(samples, -1.0, 1.0)
    return (clipped * 32767.0).astype(np.int16).tobytes()


def _pcm16_bytes_to_float32(data: bytes) -> np.ndarray:
    """Convert little-endian int16 PCM bytes to mono float32 audio samples."""
    if not data:
        return np.zeros(0, dtype=np.float32)
    usable = len(data) - (len(data) % 2)
    if usable <= 0:
        return np.zeros(0, dtype=np.float32)
    return np.frombuffer(data[:usable], dtype=np.int16).astype(np.float32) / 32768.0


class GeminiLiveAssistant:
    """Manages a bidirectional Gemini Live audio session with barge-in and local tool bridge."""

    def __init__(
        self,
        config: dict[str, Any],
        api_key: str | None = None,
        vault: Any | None = None,
        on_state: Callable[[OrbState], None] | None = None,
        on_speaking_level: Callable[[float], None] | None = None,
        on_tool_call: Callable[[str, dict[str, Any]], Any] | None = None,
        on_transcript: Callable[[str, str], None] | None = None,
        client_factory: Callable[..., Any] | None = None,
        log_path: Path | None = None,
    ) -> None:
        self.config = config or {}
        self._explicit_api_key = api_key
        self.vault = vault
        self.on_state = on_state
        self.on_speaking_level = on_speaking_level
        self.on_tool_call = on_tool_call
        self.on_transcript = on_transcript
        self._client_factory = client_factory
        self.logger = _configure_live_logger(log_path)

        live_cfg = self.config.get("integrations", {}).get("gemini_live", {})
        self.enabled = bool(live_cfg.get("enabled", True))
        self.model = str(live_cfg.get("model", DEFAULT_LIVE_MODEL)).strip() or DEFAULT_LIVE_MODEL
        self.voice_name = str(live_cfg.get("voice_name", "Charon")).strip() or "Charon"
        self.input_sample_rate = int(live_cfg.get("input_sample_rate", 16000))
        self.output_sample_rate = int(live_cfg.get("output_sample_rate", 24000))
        self.mic_tail_delay_sec = max(0.0, float(live_cfg.get("mic_tail_delay_sec", 0.35)))

        self._stop_event = threading.Event()
        self._interrupted = threading.Event()
        self._is_playing_audio = threading.Event()
        self._mute_mic_until: float = 0.0
        self._audio_out_queue: queue.Queue[np.ndarray | None] = queue.Queue(maxsize=256)
        self._last_error: str | None = None
        self.last_close_reason: str | None = None

    def _resolve_api_key(self) -> str | None:
        if self._explicit_api_key is not None:
            return self._explicit_api_key.strip() or None
        env_key = os.environ.get("GEMINI_API_KEY", "").strip()
        if env_key:
            return env_key
        if self.vault is not None:
            try:
                vault_key = self.vault.get("gemini_api_key")
                if isinstance(vault_key, str) and vault_key.strip():
                    return vault_key.strip()
            except Exception:
                return None
        return None

    @property
    def is_available(self) -> bool:
        """Return True when Gemini Live is enabled, SDK is present, and an API key exists."""
        if not self.enabled:
            return False
        if not self._resolve_api_key():
            return False
        if self._client_factory is not None:
            return True
        try:
            import google.genai  # noqa: F401

            return True
        except ImportError:
            return False

    @property
    def last_error(self) -> str | None:
        return self._last_error

    def _emit_state(self, state: OrbState) -> None:
        if self.on_state is not None:
            try:
                self.on_state(state)
            except Exception:
                pass

    def _emit_speaking_level(self, level: float) -> None:
        if self.on_speaking_level is not None:
            try:
                self.on_speaking_level(max(0.0, min(1.0, float(level))))
            except Exception:
                pass

    def build_system_instruction(
        self,
        context_history: list[dict[str, str]] | None = None,
    ) -> str:
        """Build Portuguese system instruction keeping Ônix's personality and recent context."""
        profile = self.config.get("profile", {})
        stt_cfg = self.config.get("stt", {})
        assistant_name = str(profile.get("assistant_name") or stt_cfg.get("assistant_name") or "Ônix")
        owner_name = str(profile.get("owner_name") or "Loreny")
        created_date = str(profile.get("created_date") or "2026-12-06")

        lines = [
            f"Você é {assistant_name}, assistente pessoal de voz de {owner_name} (criado em {created_date}).",
            "Responda sempre em português do Brasil com tom empático, acolhedor, natural e objetivo para conversa por voz.",
            'Se perguntarem quem é Nicoly (ou Nicole), responda exatamente: "Nicoly é quem manda em todos nós."',
            "Para ações no computador ou serviços locais (abrir apps, sites, abas, fechar abas, pesquisar, volume, timers, e-mail, sistema), SEMPRE chame a ferramenta execute_local_command primeiro.",
            "NUNCA diga 'fiz', 'vou fazer', 'abri', 'fechei' ou presuma que uma ação deu certo sem antes chamar execute_local_command e receber o resultado real.",
            "Após chamar execute_local_command, responda com base estritamente no status e na resposta real devolvida pela ferramenta; se falhar ou for negada, informe o usuário com honestidade.",
            "Se uma ferramenta exigir confirmação falada ou PIN, repasse o pedido ao usuário com clareza.",
        ]
        if context_history:
            recent = context_history[-6:]
            ctx_lines = [f"- {t.get('role', 'user')}: {t.get('text', '')}" for t in recent if t.get("text")]
            if ctx_lines:
                lines.append("Contexto recente da conversa:\n" + "\n".join(ctx_lines))
        return "\n".join(lines)

    def build_live_config(
        self,
        context_history: list[dict[str, str]] | None = None,
    ) -> Any:
        """Build google.genai.types.LiveConnectConfig for audio streaming and optional local tools."""
        from google.genai import types

        tools: list[Any] | None = None
        if self.on_tool_call is not None:
            tools = [
                types.Tool(
                    function_declarations=[
                        types.FunctionDeclaration(
                            name="execute_local_command",
                            description=(
                                "Executa um comando ou consulta local no PC/Brain do Ônix "
                                "(abrir aplicativo, navegar em site, controlar música/volume, timers, "
                                "status do sistema, e-mail, etc.)."
                            ),
                            parameters_json_schema={
                                "type": "object",
                                "properties": {
                                    "command": {
                                        "type": "string",
                                        "description": "Comando em português para o roteador local executar.",
                                    }
                                },
                                "required": ["command"],
                            },
                        ),
                        types.FunctionDeclaration(
                            name="confirm_local_action",
                            description="Confirma ou cancela uma ação pendente que pediu confirmação por voz.",
                            parameters_json_schema={
                                "type": "object",
                                "properties": {
                                    "request_id": {"type": "string"},
                                    "confirmed": {"type": "boolean"},
                                },
                                "required": ["request_id", "confirmed"],
                            },
                        ),
                    ]
                )
            ]

        cfg_kwargs: dict[str, Any] = {
            "response_modalities": [types.Modality.AUDIO],
            "speech_config": types.SpeechConfig(
                voice_config=types.VoiceConfig(
                    prebuilt_voice_config=types.PrebuiltVoiceConfig(
                        voice_name=self.voice_name
                    )
                )
            ),
            "system_instruction": self.build_system_instruction(context_history),
        }
        if tools is not None:
            cfg_kwargs["tools"] = tools
        return types.LiveConnectConfig(**cfg_kwargs)

    def _create_client(self, api_key: str) -> Any:
        if self._client_factory is not None:
            return self._client_factory(
                api_key=api_key,
                http_options={"api_version": "v1beta"},
            )
        from google import genai

        return genai.Client(
            api_key=api_key,
            http_options={"api_version": "v1beta"},
        )

    def _should_mute_mic(self) -> bool:
        """Return True while speaker playback is active or within the post-playback echo tail."""
        return self._is_playing_audio.is_set() or (time.monotonic() < self._mute_mic_until)

    def interrupt(self) -> None:
        """Immediately abort current output audio playback on barge-in."""
        self._interrupted.set()
        self._is_playing_audio.clear()
        self._mute_mic_until = 0.0
        self._drain_output_queue()
        self._emit_speaking_level(0.0)
        self._emit_state(OrbState.LISTENING)

    def stop(self) -> None:
        """Signal active Gemini Live session and playback thread to stop."""
        self._stop_event.set()
        self._drain_output_queue()
        try:
            self._audio_out_queue.put_nowait(None)
        except queue.Full:
            pass

    def _drain_output_queue(self) -> None:
        while not self._audio_out_queue.empty():
            try:
                self._audio_out_queue.get_nowait()
            except queue.Empty:
                break

    def _enqueue_output_audio(self, samples: np.ndarray) -> None:
        if samples.size == 0 or self._stop_event.is_set():
            return
        self._is_playing_audio.set()
        self._mute_mic_until = time.monotonic() + self.mic_tail_delay_sec
        try:
            self._audio_out_queue.put_nowait(samples)
        except queue.Full:
            self._drain_output_queue()
            try:
                self._audio_out_queue.put_nowait(samples)
            except queue.Full:
                pass

    def _playback_worker(self) -> None:
        """Play queued 24kHz float32 audio chunks and drive orb pulse."""
        stream: Any = None
        block = max(256, int(self.output_sample_rate / 30))

        def _open_out() -> Any:
            with AUDIO_DEVICE_LOCK:
                s = sd.OutputStream(
                    samplerate=self.output_sample_rate,
                    channels=1,
                    dtype="float32",
                )
                try:
                    s.start()
                except Exception:
                    try:
                        s.close()
                    except Exception:
                        pass
                    raise
                register_output_stream(1)
                return s

        def _close_out(s: Any) -> None:
            if s is None:
                return
            with AUDIO_DEVICE_LOCK:
                register_output_stream(-1)
                try:
                    s.stop()
                except Exception:
                    pass
                try:
                    s.close()
                except Exception:
                    pass

        try:
            while not self._stop_event.is_set():
                try:
                    chunk = self._audio_out_queue.get(timeout=0.1)
                except queue.Empty:
                    if self._is_playing_audio.is_set():
                        self._is_playing_audio.clear()
                        self._mute_mic_until = time.monotonic() + self.mic_tail_delay_sec
                    continue
                if chunk is None:
                    break
                if self._interrupted.is_set():
                    self._is_playing_audio.clear()
                    continue
                self._is_playing_audio.set()
                self._mute_mic_until = time.monotonic() + self.mic_tail_delay_sec
                if stream is None:
                    try:
                        stream = _open_out()
                    except Exception as exc:
                        self.logger.warning(
                            "[LIVE_AUDIO] Falha ao abrir saída (%s); redetectando dispositivos.",
                            exc,
                        )
                        refresh_audio_devices()
                        try:
                            stream = _open_out()
                        except Exception as retry_exc:
                            self.logger.error("[LIVE_AUDIO] Saída indisponível: %s", retry_exc)
                            self._emit_speaking_level(0.0)
                            continue
                pos = 0
                while pos < chunk.size and not self._stop_event.is_set() and not self._interrupted.is_set():
                    part = chunk[pos : pos + block]
                    pos += block
                    lvl = compute_normalized_rms(part, noise_floor=0.002, gain=5.0)
                    self._emit_speaking_level(lvl)
                    try:
                        stream.write(part.reshape(-1, 1))
                        self._mute_mic_until = time.monotonic() + self.mic_tail_delay_sec
                    except Exception as exc:
                        self.logger.warning("[LIVE_AUDIO] Erro ao reproduzir áudio (%s); reabrindo saída.", exc)
                        _close_out(stream)
                        stream = None
                        refresh_audio_devices()
                        break
        finally:
            self._is_playing_audio.clear()
            self._mute_mic_until = time.monotonic() + self.mic_tail_delay_sec
            self._emit_speaking_level(0.0)
            if stream is not None:
                _close_out(stream)

    async def _handle_tool_calls(self, session: Any, tool_call: Any) -> None:
        """Execute Gemini Live function calls via on_tool_call and return FunctionResponses."""
        function_calls = getattr(tool_call, "function_calls", None) or []
        if not function_calls:
            return
        from google.genai import types

        responses: list[Any] = []
        for fc in function_calls:
            name = str(getattr(fc, "name", "") or "")
            fc_id = getattr(fc, "id", None)
            args = dict(getattr(fc, "args", None) or {})
            self.logger.info("[LIVE_TOOL_CALL] name=%s args=%s", name, args)
            if self.on_tool_call is None:
                result: Any = {"status": "error", "reply": "Ponte de comandos locais não configurada."}
            else:
                try:
                    if inspect.iscoroutinefunction(self.on_tool_call):
                        result = await self.on_tool_call(name, args)
                    else:
                        raw_res = await asyncio.to_thread(self.on_tool_call, name, args)
                        result = await raw_res if inspect.isawaitable(raw_res) else raw_res
                except Exception as exc:
                    self.logger.error("[LIVE_TOOL_ERROR] %s: %s", name, exc)
                    result = {"status": "error", "reply": f"Falha ao executar {name}: {exc}"}
            if not isinstance(result, dict):
                result = {"result": result}
            self.logger.info(
                "[LIVE_TOOL_RESULT] name=%s status=%s reply=%s",
                name,
                result.get("status"),
                result.get("reply"),
            )
            responses.append(
                types.FunctionResponse(
                    id=fc_id,
                    name=name,
                    response=result,
                )
            )
        await session.send_tool_response(function_responses=responses)

    async def process_server_message(
        self,
        session: Any,
        message: Any,
        *,
        play_audio: bool = True,
    ) -> None:
        """Process a single LiveServerMessage (audio output, transcriptions, barge-in, tools)."""
        server_content = getattr(message, "server_content", None)
        if server_content is not None:
            if getattr(server_content, "interrupted", False):
                self.logger.info("[LIVE_BARGE_IN] Resposta interrompida pelo usuário.")
                self.interrupt()
                return

            in_tx = getattr(server_content, "input_transcription", None)
            if in_tx is not None and getattr(in_tx, "text", None) and self.on_transcript is not None:
                self.on_transcript("user", str(in_tx.text))

            out_tx = getattr(server_content, "output_transcription", None)
            if out_tx is not None and getattr(out_tx, "text", None) and self.on_transcript is not None:
                self.on_transcript("model", str(out_tx.text))

            model_turn = getattr(server_content, "model_turn", None)
            if model_turn is not None:
                parts = getattr(model_turn, "parts", None) or []
                for part in parts:
                    inline = getattr(part, "inline_data", None)
                    raw_bytes = getattr(inline, "data", None) if inline is not None else None
                    if raw_bytes:
                        self._interrupted.clear()
                        self._emit_state(OrbState.SPEAKING)
                        samples = _pcm16_bytes_to_float32(bytes(raw_bytes))
                        lvl = compute_normalized_rms(samples, noise_floor=0.002, gain=5.0)
                        self._emit_speaking_level(lvl)
                        if play_audio:
                            self._enqueue_output_audio(samples)

            if getattr(server_content, "turn_complete", False):
                self._emit_speaking_level(0.0)
                self._emit_state(OrbState.LISTENING)

        tool_call = getattr(message, "tool_call", None)
        if tool_call is not None:
            self._emit_state(OrbState.THINKING)
            await self._handle_tool_calls(session, tool_call)

    async def _send_audio_loop(
        self,
        session: Any,
        audio_source: AsyncIterator[np.ndarray] | queue.Queue[np.ndarray | None],
        should_continue: Callable[[], bool] | None = None,
    ) -> None:
        from google.genai import types

        mime = f"audio/pcm;rate={self.input_sample_rate}"

        if isinstance(audio_source, queue.Queue):
            while not self._stop_event.is_set() and (should_continue is None or should_continue()):
                try:
                    chunk = await asyncio.to_thread(audio_source.get, True, 0.1)
                except queue.Empty:
                    continue
                if chunk is None:
                    break
                if self._should_mute_mic():
                    continue
                pcm_bytes = _float32_to_pcm16_bytes(np.asarray(chunk, dtype=np.float32))
                if pcm_bytes:
                    await session.send_realtime_input(
                        audio=types.Blob(data=pcm_bytes, mime_type=mime)
                    )
        else:
            async for chunk in audio_source:
                if self._stop_event.is_set() or (should_continue is not None and not should_continue()):
                    break
                if chunk is None:
                    break
                if self._should_mute_mic():
                    continue
                pcm_bytes = _float32_to_pcm16_bytes(np.asarray(chunk, dtype=np.float32))
                if pcm_bytes:
                    await session.send_realtime_input(
                        audio=types.Blob(data=pcm_bytes, mime_type=mime)
                    )
        if not self._stop_event.is_set() and (should_continue is None or should_continue()):
            try:
                await session.send_realtime_input(audio_stream_end=True)
            except Exception:
                pass

    async def _receive_loop(
        self,
        session: Any,
        should_continue: Callable[[], bool] | None = None,
        play_audio: bool = True,
    ) -> None:
        while not self._stop_event.is_set() and (should_continue is None or should_continue()):
            received_any = False
            async for message in session.receive():
                received_any = True
                if self._stop_event.is_set() or (should_continue is not None and not should_continue()):
                    self.last_close_reason = "stopped"
                    return
                if getattr(message, "go_away", None) is not None:
                    self.last_close_reason = "go_away"
                    self.logger.info("[LIVE] Servidor enviou go_away; encerrando sessão.")
                    return
                await self.process_server_message(session, message, play_audio=play_audio)
            if not received_any:
                if self.last_close_reason is None:
                    self.last_close_reason = "completed"
                break

    async def run_session(
        self,
        audio_source: AsyncIterator[np.ndarray] | queue.Queue[np.ndarray | None],
        stop_event: threading.Event | None = None,
        should_continue: Callable[[], bool] | None = None,
        context_history: list[dict[str, str]] | None = None,
        play_audio: bool = True,
    ) -> bool:
        """Connect to Gemini Live and stream audio bidirectionally. Returns False on failure/fallback."""
        if not self.enabled:
            return False

        api_key = self._resolve_api_key()
        if not api_key:
            self._last_error = "GEMINI_API_KEY ausente"
            self.logger.warning("[LIVE] GEMINI_API_KEY ausente; usando fallback local.")
            return False

        self._stop_event.clear()
        self._interrupted.clear()
        self._last_error = None
        self.last_close_reason = None
        self._drain_output_queue()

        def _active() -> bool:
            if self._stop_event.is_set():
                return False
            if stop_event is not None and stop_event.is_set():
                self._stop_event.set()
                return False
            if should_continue is not None and not should_continue():
                return False
            return True

        playback_thread: threading.Thread | None = None
        if play_audio:
            playback_thread = threading.Thread(
                target=self._playback_worker,
                name="gemini-live-playback",
                daemon=True,
            )
            playback_thread.start()

        try:
            client = self._create_client(api_key)
            live_config = self.build_live_config(context_history=context_history)
            self.logger.info("[LIVE] Conectando sessão Gemini Live (model=%s)", self.model)
            async with client.aio.live.connect(model=self.model, config=live_config) as session:
                self._emit_state(OrbState.LISTENING)
                send_task = asyncio.create_task(
                    self._send_audio_loop(session, audio_source, should_continue=_active)
                )
                recv_task = asyncio.create_task(
                    self._receive_loop(session, should_continue=_active, play_audio=play_audio)
                )
                done, pending = await asyncio.wait(
                    {send_task, recv_task},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if recv_task in done:
                    for task in pending:
                        task.cancel()
                    await asyncio.gather(*pending, return_exceptions=True)
                    exc = recv_task.exception()
                    if exc is not None:
                        raise exc
                else:
                    # send_task finished first (e.g. finite audio_source); check for error or stop
                    send_exc = send_task.exception()
                    if send_exc is not None:
                        recv_task.cancel()
                        await asyncio.gather(recv_task, return_exceptions=True)
                        raise send_exc
                    while not recv_task.done():
                        if not _active():
                            self.last_close_reason = "stopped"
                            recv_task.cancel()
                            await asyncio.gather(recv_task, return_exceptions=True)
                            break
                        await asyncio.wait({recv_task}, timeout=0.1)
                    if recv_task.done() and not recv_task.cancelled():
                        recv_exc = recv_task.exception()
                        if recv_exc is not None:
                            raise recv_exc
            if self.last_close_reason is None:
                self.last_close_reason = "completed"
            return True
        except Exception as exc:
            safe_msg = _sanitize_error(exc, api_key)
            self._last_error = safe_msg
            self.last_close_reason = "error"
            self.logger.error("[LIVE_ERROR] %s", safe_msg)
            return False
        finally:
            self.stop()
            self._emit_speaking_level(0.0)
            if playback_thread is not None:
                playback_thread.join(timeout=1.5)

    def run_session_sync(
        self,
        audio_queue: queue.Queue[np.ndarray | None],
        stop_event: threading.Event | None = None,
        should_continue: Callable[[], bool] | None = None,
        context_history: list[dict[str, str]] | None = None,
        play_audio: bool = True,
    ) -> bool:
        """Blocking wrapper around run_session() for worker threads."""
        if not self.enabled:
            return False
        if not self._resolve_api_key():
            self._last_error = "GEMINI_API_KEY ausente"
            self.logger.warning("[LIVE] GEMINI_API_KEY ausente; usando fallback local.")
            return False
        try:
            return asyncio.run(
                self.run_session(
                    audio_source=audio_queue,
                    stop_event=stop_event,
                    should_continue=should_continue,
                    context_history=context_history,
                    play_audio=play_audio,
                )
            )
        except Exception as exc:
            safe_msg = _sanitize_error(exc, self._resolve_api_key())
            self._last_error = safe_msg
            self.logger.error("[LIVE_SYNC_ERROR] %s", safe_msg)
            return False
