# /// script
# requires-python = ">=3.12,<3.15"
# dependencies = [
#   "strands-agents[bidi,bidi-aec,bidi-google,bidi-openai]==1.60.0",
#   "miniaudio==1.73; sys_platform == 'linux'",
#   "sounddevice==0.5.6; sys_platform != 'linux'",
# ]
# ///

"""Bidirectional audio sidecar for the Strands CLI voice runtime."""

from __future__ import annotations

import argparse
import asyncio
import base64
import ctypes
import json
import logging
import math
import os
import re
import signal
import sys
import threading
import time
from array import array
from collections.abc import AsyncGenerator, Callable, Generator, Iterator
from types import TracebackType
from typing import Any, Literal, NamedTuple

_event_stream = sys.stdout


def emit(event_type: str, **payload: Any) -> None:
    """Write one event to the Node parent process."""
    message = json.dumps({"type": event_type, **payload}, default=str, separators=(",", ":"))
    print(message, file=_event_stream, flush=True)


# uv can be one that is not on PATH, and tells its scripts where it is.
PACKAGES_DAMAGED = (
    f"The Python packages voice needs could not be loaded. Run {os.getenv('UV', 'uv')} cache clean, then try /voice on "
    "again."
)


def report_import_failure(kind: type[BaseException], error: BaseException, trace: TracebackType | None) -> None:
    """Report packages that do not load at startup."""
    sys.__excepthook__(kind, error, trace)
    emit("fatal_error", code=kind.__name__, message=PACKAGES_DAMAGED, detail=str(error))


if __name__ == "__main__":
    # Libraries can print to stdout. Keep it for events alone.
    _event_stream = os.fdopen(os.dup(1), "w", encoding="utf-8")
    os.dup2(2, 1)
    emit("starting")
    sys.excepthook = report_import_failure

AUDIO_SYSTEM_FAILED = (
    "The audio system could not be started. Check your system's sound settings, then try /voice on again."
)

import boto3

# sounddevice contains PortAudio for macOS and Windows, but not for Linux. miniaudio finds the sound system of Linux by
# itself. On macOS it would convert sample rates less well.
if sys.platform == "linux":
    import miniaudio  # pyright: ignore[reportMissingImports]

    AudioDeviceError = miniaudio.MiniaudioError
    # Without this list miniaudio pretends that a machine without sound has silent devices.
    LINUX_SOUND_SYSTEMS = [miniaudio.Backend.PULSEAUDIO, miniaudio.Backend.ALSA]
else:
    try:
        import sounddevice
    except Exception as error:
        if type(error).__name__ != "PortAudioError":
            raise
        emit("fatal_error", code="PortAudioError", message=AUDIO_SYSTEM_FAILED, detail=str(error))
        raise SystemExit(1) from error
    AudioDeviceError = sounddevice.PortAudioError

from strands import tool
from strands.bidi import BidiAgent  # pyright: ignore[reportMissingImports]
from strands.bidi._audio.processor import AudioProcessor  # pyright: ignore[reportMissingImports]
from strands.bidi.models import (  # pyright: ignore[reportMissingImports]
    AudioStreamConfig,
    BedrockNovaSonicModel,
    BidiModel,
    OpenAIRealtimeModel,
)
from strands.bidi.types import (  # pyright: ignore[reportMissingImports]
    AudioDelta,
    BidiAudioDeltaEvent,
    BidiBargeInEvent,
    BidiConnectionRestartEvent,
    BidiConnectionStartEvent,
    BidiConnectionStopEvent,
    BidiOutputEvent,
    BidiResponseStartEvent,
    BidiResponseStopEvent,
    BidiToolUseBlocksEvent,
    BidiTranscriptBlockEvent,
    BidiTranscriptDeltaEvent,
    BidiTranscriptStartEvent,
    InputStream,
    OutputStream,
)
from strands.types.content import Messages  # pyright: ignore[reportMissingImports]
from strands.types.tools import ToolResultBlock, ToolSpec  # pyright: ignore[reportAttributeAccessIssue]

sys.excepthook = sys.__excepthook__
if sys.platform != "linux":
    # sounddevice starts PortAudio on import, which would fix the list of devices for as long as the process runs.
    sounddevice._terminate()

API_KEYS = {
    "openai": ("OPENAI_API_KEY", "OpenAI"),
    "google": ("GEMINI_API_KEY", "Google"),
}
OPENAI_TRANSCRIPTION_MODEL = "gpt-transcribe"
SILENCE_DURATION_MS = {
    "HIGH": 350,
    "MEDIUM": 500,
    "LOW": 800,
}
SYSTEM_PROMPT = """
You are Strands Voice, the user's persistent real-time conversational supervisor over the active
Strands harness coding agent.

At the beginning of every response, call route_voice_turn exactly once:
- conversation: casual conversation, a general question you can answer confidently, or a
  clarification that needs no workspace state, live information, tools, or external action.
- status: a question about what the harness agent is doing, what happened, or whether work finished.
- delegate: any request to inspect, change, run, search, research, create, fix, continue, or otherwise
  act through the harness agent.
- cancel: a clear request to stop the harness agent's current work.
- narration: only for an internal grounded harness update.

For delegation, preserve the user's complete request. The harness agent owns files, tools, approvals,
coding work, and detailed execution. Do not claim that work started, changed, finished, or failed
unless the routing result says so. After routing, respond naturally and briefly. Continue talking
with the user while harness work runs. If the user interrupts you, stop speaking and listen.
""".strip()
NARRATION_PROMPT = """
Route this internal request as narration, then give the user a concise, natural update. Preserve the
grounded facts, omit awkward markdown and code syntax, and do not invent progress.

<harness_update>
{text}
</harness_update>
""".strip()
# Gemini Live 1 closes a connection after about 60 minutes.
GOOGLE_RESTART_AFTER_S = 3000
# Gemini can choose not to answer a turn, and nothing then reports that it is idle.
GOOGLE_SILENT_TURN_TIMEOUT_S = 10.0
RECAP_LIMIT = 8000
RECAP_MESSAGE_LIMIT = 1000
# One second of 10 ms chunks. Dropping older ones keeps the microphone and what the speaker played aligned.
AUDIO_BACKLOG_CHUNKS = 100
INPUT_LEVEL_FLOOR_DB = -60.0
INPUT_LEVEL_INTERVAL_SECONDS = 0.08
# macOS gives an app without microphone permission digital silence, which no working microphone produces.
SILENT_MICROPHONE_SECONDS = 8.0
# Nova Sonic answers within a second.
NOVA_ANSWER_TIMEOUT_S = 15.0
RECONNECT_DELAYS_S = (0.5, 1.0, 2.0, 4.0, 8.0)
# A connection that lasted this long gets the full number of reconnects again.
STABLE_CONNECTION_S = 60.0
# Audio is sent every few milliseconds, so a send that blocks this long means that the network is gone.
SEND_TIMEOUT_S = 5.0
NOVA_STOP_TIMEOUT_S = 2.0

MICROPHONE_DENIED = (
    "This terminal app is not allowed to use the microphone. Turn it on in System Settings > Privacy & Security > "
    "Microphone, quit and reopen the terminal app, then try /voice on again."
)
MICROPHONE_UNAVAILABLE = (
    "The microphone could not be opened. Another app may be using it, or it was disconnected. Check the input device "
    "in your system's sound settings, then try /voice on again."
)
SPEAKER_UNAVAILABLE = (
    "The speaker could not be opened. Another app may be using it, or it was disconnected. Check the output device "
    "in your system's sound settings, then try /voice on again."
)


class VoiceProblem(RuntimeError):
    """A failure whose message tells the user what happened and what to do next."""


class FailureRule(NamedTuple):
    """Words for the failures whose type or text matches a pattern."""

    pattern: str
    message: str
    transient: bool = False


AWS_FAILURES = (
    FailureRule(
        r"ExpiredToken|RequestExpired|SSOTokenLoadError|UnauthorizedSSOTokenError|TokenRetrievalError|SSOError|"
        r"LoginRefreshRequired|Login\w*Error",
        "Your AWS sign-in has expired or is missing. Sign in to AWS again, then try /voice on again.",
    ),
    FailureRule(
        r"ProfileNotFound|CredentialRetrievalError|PartialCredentials|NoCredentials|FileNotFoundError|"
        r"no AWS credentials|UnrecognizedClient|InvalidSignature|InvalidClientTokenId|IncompleteSignature|"
        r"AssumeRole|GetRoleCredentials",
        "Your AWS credentials did not work. Sign in to AWS again or choose another profile with /setup, then try "
        "/voice on again.",
    ),
    FailureRule(
        r"AccessDenied",
        "This AWS account or role is not allowed to use Nova Sonic in {region}. Ask your AWS administrator for access "
        "to {model}, or choose another provider in /voice.",
    ),
    FailureRule(
        r"ResourceNotFound|model identifier is invalid|invalid AWS region",
        "Nova Sonic is not available in {region}. Choose a Region that has it with /setup, such as us-east-1 or "
        "us-west-2, or choose another provider in /voice.",
    ),
    FailureRule(
        r"Throttling|TooManyRequests|ServiceQuotaExceeded",
        "AWS is limiting requests to Nova Sonic for this account. Wait a minute, then try /voice on again.",
    ),
)
API_KEY_FAILURES = (
    FailureRule(
        r"invalid_api_key|Incorrect API key|API [Kk]ey (?:not|expired|was reported)|API_KEY_INVALID|\b401\b",
        "{service} rejected {key}. Update it with /setup, then try /voice on again.",
    ),
    FailureRule(
        r"insufficient_quota|exceeded your current quota|billing",
        "Your {service} account is out of credit or quota. Check its billing page, or choose another provider in "
        "/voice.",
    ),
    FailureRule(
        r"rate_limit|RESOURCE_EXHAUSTED|\b429\b",
        "{service} is limiting requests for this account. Wait a minute, then try /voice on again.",
    ),
    FailureRule(
        r"model_not_found|does not exist|is not found|not supported for|PERMISSION_DENIED|\b40[34]\b",
        "Your {service} account cannot use {model}. Check its model access, or choose another provider in /voice.",
    ),
)
# These come before the failures of a provider, which can have the same status codes.
LOCAL_FAILURES = (
    FailureRule(
        r"SOCKS proxy|InvalidProxy|proxy rejected",
        "Voice could not reach {service} through your proxy, which must be an HTTP proxy. Check your proxy settings, "
        "then try /voice on again.",
    ),
    # Some packages load only once the conversation starts.
    FailureRule(r"ImportError|ModuleNotFoundError", PACKAGES_DAMAGED),
)
NETWORK_FAILURES = (
    FailureRule(
        r"CERTIFICATE|certificate|TLS_ERROR_NEGOTIATION",
        "A secure connection to {service} failed. A proxy or VPN may be inspecting traffic. Try another network, then "
        "/voice on again.",
    ),
    FailureRule(
        r"ServiceUnavailable|InternalServer|ModelStreamError|ModelNotReady|ModelTimeout|Timed out waiting for|"
        r"(?:HTTP|status:) 5\d\d",
        "{service} had a temporary problem. Try /voice on again in a moment.",
        transient=True,
    ),
    FailureRule(
        r"ConnectionClosed|ConnectionReset|ConnectionError|ConnectionAborted|BrokenPipe|APIError: 10(?:0[16]|1[1-4])|"
        r"SOCKET|SSL|TLS|HTTP_(?:STREAM|CONNECTION|GOAWAY)|(?:agent|loop|model) (?:not|already) started|"
        r"closed (?:stream|provider)",
        "The connection to {service} was lost. Check your internet connection, then try /voice on again.",
        transient=True,
    ),
    FailureRule(
        r"gaierror|DNS|EndpointConnection|ConnectionRefused|unreachable|REFUSED|NO_ROUTE|NETWORK_DOWN|"
        r"Connect call failed|No route to host|Network is down|Timeout|timed out",
        "{service} could not be reached. Check your internet connection or VPN, then try /voice on again.",
        transient=True,
    ),
)


def failure_causes(error: BaseException) -> list[BaseException]:
    """List what led to an error, leaving out the failed cleanup that hides it."""
    causes: list[BaseException] = []
    cause: BaseException | None = error
    while cause is not None and cause not in causes:
        causes.append(cause)
        cause = cause.__cause__ or cause.__context__
    return [cause for cause in causes if "failed stop sequence" not in str(cause)] or causes


def match_failure(error: BaseException, provider: str) -> FailureRule | None:
    """Find the words for an error in what led to it."""
    text = "\n".join(f"{type(cause).__name__}: {cause}" for cause in failure_causes(error))
    rules = (*LOCAL_FAILURES, *(AWS_FAILURES if provider == "bedrock" else API_KEY_FAILURES), *NETWORK_FAILURES)
    return next((rule for rule in rules if re.search(rule.pattern, text)), None)


def report_failure(error: BaseException, args: argparse.Namespace) -> None:
    """Tell the parent what went wrong, in words for the user, with the technical error beside it."""
    causes = failure_causes(error)
    problem = next((cause for cause in causes if isinstance(cause, VoiceProblem)), None)
    if problem is not None:
        source = problem.__cause__
        message = str(problem)
    else:
        source = causes[0]
        rule = match_failure(error, args.provider)
        key, service = API_KEYS.get(args.provider, ("", "Amazon Bedrock"))
        message = (
            rule.message if rule else "Voice stopped because of an unexpected problem. Try /voice on again."
        ).format(service=service, key=key, model=args.model, region=args.region or "this Region")
    detail = {"detail": f"{type(source).__name__}: {source}"} if source is not None and str(source) else {}
    emit("fatal_error", code=type(source or problem).__name__, message=message, **detail)


def microphone_denied() -> bool:
    """Return whether macOS refuses this terminal app the microphone. Opening it succeeds either way."""
    if sys.platform != "darwin":
        return False
    try:
        objc = ctypes.CDLL("/usr/lib/libobjc.A.dylib")
        framework = ctypes.CDLL("/System/Library/Frameworks/AVFoundation.framework/AVFoundation")
        pointer = ctypes.c_void_p
        get_class = ctypes.CFUNCTYPE(pointer, ctypes.c_char_p)(("objc_getClass", objc))
        get_selector = ctypes.CFUNCTYPE(pointer, ctypes.c_char_p)(("sel_registerName", objc))
        send = ctypes.CFUNCTYPE(ctypes.c_long, pointer, pointer, pointer)(("objc_msgSend", objc))
        capture_device = get_class(b"AVCaptureDevice")
        if not capture_device:
            return False
        status = send(
            capture_device,
            get_selector(b"authorizationStatusForMediaType:"),
            pointer.in_dll(framework, "AVMediaTypeAudio"),
        )
    except (OSError, AttributeError, ValueError):
        return False
    # AVAuthorizationStatus: 0 not asked yet, 1 restricted, 2 denied, 3 allowed.
    return status in (1, 2)


class SupervisorBridge:
    """Resolve BiDi routing tools through the Node conversation manager."""

    def __init__(self) -> None:
        self._next_request_id = 0
        self._pending: dict[str, asyncio.Future[Any]] = {}

    async def request(self, action: str, **payload: Any) -> Any:
        """Send one supervisor request and await its correlated result."""
        self._next_request_id += 1
        request_id = f"supervisor-{self._next_request_id}"
        future = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        emit("supervisor_request", request_id=request_id, action=action, **payload)
        try:
            return await asyncio.wait_for(future, timeout=30)
        finally:
            self._pending.pop(request_id, None)

    def resolve(self, command: dict[str, Any]) -> None:
        """Resolve a pending request from a parent control message."""
        request_id = str(command.get("request_id", ""))
        future = self._pending.get(request_id)
        if future is None or future.done():
            return
        if command.get("ok") is True:
            future.set_result(command.get("result"))
        else:
            future.set_exception(RuntimeError(str(command.get("error", "The harness action failed."))))

    def cancel(self) -> None:
        """Cancel unresolved requests during shutdown."""
        for future in self._pending.values():
            if not future.done():
                future.cancel()
        self._pending.clear()


_supervisor_bridge: SupervisorBridge | None = None


def supervisor_bridge() -> SupervisorBridge:
    """Return the bridge for the active sidecar session."""
    if _supervisor_bridge is None:
        raise RuntimeError("The voice supervisor is not connected.")
    return _supervisor_bridge


VoiceTurnIntent = Literal["conversation", "status", "delegate", "cancel", "narration"]


@tool
async def route_voice_turn(intent: VoiceTurnIntent, request: str) -> Any:
    """Route every voice turn before responding.

    Args:
        intent: Whether this turn is conversation, status, delegation, cancellation, or narration.
        request: The user's complete request or the supplied grounded harness update.
    """
    text = request.strip()
    if intent == "conversation":
        return {"mode": "conversation", "instruction": "Answer the user directly, naturally, and briefly."}
    if intent == "status":
        return await supervisor_bridge().request("get_current_work")
    if intent == "cancel":
        return await supervisor_bridge().request("cancel_current_work")
    if not text:
        raise ValueError("The routed request cannot be empty.")
    if intent == "delegate":
        return await supervisor_bridge().request("send_instruction", instruction=text)
    return {
        "mode": "narration",
        "instruction": "Summarize this grounded update naturally without adding facts.",
        "content": text,
    }


class WatchedConnection(BidiModel):
    """Raise when a connection closes or stops taking audio. The services themselves never report either."""

    async def send(self, content: Any) -> None:
        """Send content. Only audio has a time limit: a tool result can rightly wait for the model to be idle."""
        if not isinstance(content, AudioDelta):
            await super().send(content)
            return
        try:
            await asyncio.wait_for(super().send(content), timeout=SEND_TIMEOUT_S)
        except TimeoutError as error:
            raise ConnectionError("the voice connection stopped taking data") from error

    async def receive(self) -> AsyncGenerator[BidiOutputEvent, None]:
        """Receive events until the connection closes."""
        async for event in super().receive():
            yield event
        raise ConnectionError("the service closed the voice connection")


class RoutedNovaSonicModel(WatchedConnection, BedrockNovaSonicModel):
    """Require one routing tool call before each spoken response."""

    async def receive(self) -> AsyncGenerator[BidiOutputEvent, None]:
        """Report the connection only once Nova answers. A Region without Nova Sonic accepts it, but never answers."""
        events = super().receive()
        connected = await anext(events)
        try:
            first = await asyncio.wait_for(anext(events), timeout=NOVA_ANSWER_TIMEOUT_S)
        except TimeoutError as error:
            raise VoiceProblem(
                f"Nova Sonic did not answer in {self.region}. Try /voice on again, choose a Region that has it with "
                "/setup, such as us-east-1 or us-west-2, or choose another provider in /voice."
            ) from error
        yield connected
        yield first
        async for event in events:
            yield event

    async def stop(self) -> None:
        """Close the connection, or give up on one that was lost, which can wait forever to be closed."""
        closing = asyncio.create_task(super().stop())
        done, _ = await asyncio.wait({closing}, timeout=NOVA_STOP_TIMEOUT_S)
        if not done:
            closing.cancel()
        elif not closing.cancelled():
            closing.result()

    def _get_prompt_start_event(self, tools: list[ToolSpec]) -> str:
        event = json.loads(super()._get_prompt_start_event(tools))
        tool_configuration = event["event"]["promptStart"].get("toolConfiguration")
        if tool_configuration is not None:
            tool_configuration["toolChoice"] = {"tool": {"name": "route_voice_turn"}}
        return json.dumps(event, separators=(",", ":"))


class RoutedOpenAIRealtimeModel(WatchedConnection, OpenAIRealtimeModel):
    """Require routing for user turns and allow speech after the routing result."""

    def __init__(self, **kwargs: Any) -> None:
        self._route_result_pending = False
        super().__init__(**kwargs)

    async def _send_tool_result(self, tool_result: ToolResultBlock) -> None:
        # The SDK may defer response.create until the active response stops.
        self._route_result_pending = True
        await super()._send_tool_result(tool_result)

    async def _send_event(self, event: dict[str, Any]) -> None:
        routed_response = self._route_result_pending and event.get("type") == "response.create"
        if routed_response:
            event = {**event, "response": {**event.get("response", {}), "tool_choice": "none"}}
        await super()._send_event(event)
        if routed_response:
            self._route_result_pending = False

    def _convert_openai_event(self, openai_event: dict[str, Any], *args: Any) -> list[BidiOutputEvent] | None:
        # The model answers from the audio, so it needs no transcript of a cough or an unclear word.
        if openai_event.get("type") == "conversation.item.input_audio_transcription.failed":
            return None
        # The SDK logs a refused response, which would leave the user waiting for an answer.
        details = (openai_event.get("response") or {}).get("status_details") or {}
        code = (details.get("error") or {}).get("code")
        if code in ("insufficient_quota", "rate_limit_exceeded"):
            raise RuntimeError(code)
        return super()._convert_openai_event(openai_event, *args)


def conversation_recap(messages: Messages | None) -> str:
    """Render the end of the spoken conversation for a session that cannot replay it."""
    lines = [
        f"{message['role']}: {block['text'][:RECAP_MESSAGE_LIMIT]}"
        for message in messages or []
        for block in message["content"]
        if block.get("text")
    ]
    if not lines:
        return ""
    recap = "\n".join(lines)[-RECAP_LIMIT:]
    return (
        f"\n\nThe voice connection was replaced. Continue this conversation:\n<conversation>\n{recap}\n</conversation>"
    )


def create_google_model(args: argparse.Namespace) -> WatchedConnection:
    """Create the Gemini Live model with blocking routing calls."""
    # google-genai takes about a second to import, so only Gemini sessions load it.
    from strands.bidi.models import GoogleGeminiLiveModel  # pyright: ignore[reportMissingImports]

    class RoutedGeminiLiveModel(WatchedConnection, GoogleGeminiLiveModel):
        """Carry the conversation in the system prompt, because Gemini Live 1 rejects history turns."""

        _recap = ""

        async def start(
            self,
            system_prompt: str | None = None,
            tools: list[ToolSpec] | None = None,
            messages: Messages | None = None,
            **kwargs: Any,
        ) -> None:
            # A resumed session keeps the prompt it was created with.
            if kwargs.get("live_session_handle") is None:
                self._recap = conversation_recap(messages)
            await super().start(f"{system_prompt or ''}{self._recap}", tools, None, **kwargs)

    # google-genai logs that it uses GOOGLE_API_KEY whenever both are set, even when given a key.
    os.environ.pop("GOOGLE_API_KEY", None)
    route = route_voice_turn.tool_spec
    return RoutedGeminiLiveModel(
        model_id=args.model,
        voice=args.voice,
        # Without this, GOOGLE_GENAI_USE_VERTEXAI would send the session to Vertex AI.
        client_args={"api_key": os.environ["GEMINI_API_KEY"], "vertexai": False},
        connection={"restart_after_s": GOOGLE_RESTART_AFTER_S},
        params={
            "realtime_input_config": {
                "automatic_activity_detection": {
                    "silence_duration_ms": SILENCE_DURATION_MS[args.endpointing_sensitivity],
                }
            },
            # Gemini keeps talking while a call runs unless the function is declared blocking.
            "tools": [
                {
                    "function_declarations": [
                        {
                            "name": route["name"],
                            "description": route["description"],
                            "parameters": route["inputSchema"]["json"],
                            "behavior": "BLOCKING",
                        }
                    ]
                }
            ],
        },
    )


class PortAudioStream:
    """16-bit audio from or to one device, in chunks of 10 ms, the unit of echo cancellation."""

    def __init__(self, direction: Literal["input", "output"]) -> None:
        self._stream_type = sounddevice.RawInputStream if direction == "input" else sounddevice.RawOutputStream
        self._stream: Any = None
        self._initialized = False

    def open(self, config: AudioStreamConfig, callback: Callable[[Any], None]) -> None:
        """Start calling back on another thread: with each chunk of a microphone, or to fill each chunk of a speaker."""
        # The first of the open streams makes PortAudio list the devices again, so a reconnect finds new ones.
        sounddevice._initialize()
        self._initialized = True
        self._stream = self._stream_type(
            samplerate=config["sample_rate"],
            blocksize=config["sample_rate"] // 100,
            channels=config["channels"],
            dtype="int16",
            latency="low",
            callback=lambda data, *_: callback(data),
        )
        self._stream.start()

    def close(self) -> None:
        """Stop at once, without playing what is left."""
        if self._stream is not None:
            self._stream.close()
            self._stream = None
        if self._initialized:
            self._initialized = False
            sounddevice._terminate()


class MiniaudioStream:
    """The same as PortAudioStream, for Linux."""

    def __init__(self, direction: Literal["input", "output"]) -> None:
        self._direction = direction
        self._device: Any = None

    def open(self, config: AudioStreamConfig, callback: Callable[[Any], None]) -> None:
        """Start calling back as PortAudioStream does."""
        recording = self._direction == "input"
        self._device = (miniaudio.CaptureDevice if recording else miniaudio.PlaybackDevice)(
            nchannels=config["channels"],
            sample_rate=config["sample_rate"],
            buffersize_msec=10,
            backends=LINUX_SOUND_SYSTEMS,
            app_name="Strands",
        )
        chunks = self._record(callback) if recording else self._play(callback, 2 * config["channels"])
        next(chunks)
        self._device.start(chunks)

    def close(self) -> None:
        """Stop at once, without playing what is left."""
        if self._device is not None:
            self._device.close()
            self._device = None

    @staticmethod
    def _record(callback: Callable[[Any], None]) -> Generator[None, Any, None]:
        while True:
            callback((yield))

    @staticmethod
    def _play(callback: Callable[[Any], None], frame_size: int) -> Generator[bytearray, int, None]:
        chunk = bytearray()
        while True:
            frames = yield chunk
            chunk = bytearray(frames * frame_size)
            callback(chunk)


DeviceStream = MiniaudioStream if sys.platform == "linux" else PortAudioStream


class Microphone:
    """Read the microphone and remove what the speaker plays."""

    def __init__(self, processor: AudioProcessor) -> None:
        self._stream = DeviceStream("input")
        self._processor = processor
        self._silent_since: float | None = None
        self._warned_of_silence = False
        self._heard_sound = False

    async def start(self, agent: BidiAgent) -> None:
        """Start capture in the format of the model."""
        audio = agent.model.get_audio_config()
        config = audio["input"]
        self._format = config["format"]
        self._chunks: asyncio.Queue[bytes] = asyncio.Queue()
        self._processor.start(
            input_rate=config["sample_rate"],
            output_rate=audio["output"]["sample_rate"],
            num_channels=config["channels"],
        )
        loop = asyncio.get_running_loop()
        self._stream.open(config, lambda data: loop.call_soon_threadsafe(self._add_chunk, bytes(data)))

    async def stop(self) -> None:
        """Stop capture."""
        self._stream.close()

    async def __call__(self) -> AudioDelta:
        """Return the next chunk."""
        chunk = await self._chunks.get()
        # Echo cancellation can turn silence into faint sound while the speaker plays.
        self._check_for_sound(chunk)
        audio = await asyncio.to_thread(self._processor.process, chunk)
        return AudioDelta(format=self._format, source={"bytes": audio})

    def _add_chunk(self, chunk: bytes) -> None:
        if self._chunks.qsize() >= AUDIO_BACKLOG_CHUNKS:
            self._chunks.get_nowait()
        self._chunks.put_nowait(chunk)

    def _check_for_sound(self, audio: bytes) -> None:
        """Warn once when the microphone has only ever produced digital silence, and stop when macOS refuses it."""
        if self._heard_sound:
            return
        if any(audio):
            self._heard_sound = True
            if self._warned_of_silence:
                emit("microphone_silent", silent=False)
            return
        now = time.monotonic()
        if self._silent_since is None:
            self._silent_since = now
        if now - self._silent_since < SILENT_MICROPHONE_SECONDS:
            return
        if microphone_denied():
            raise VoiceProblem(MICROPHONE_DENIED)
        # The user can still refuse the permission, whose question may be open for longer than this.
        self._silent_since = now
        if not self._warned_of_silence:
            self._warned_of_silence = True
            emit("microphone_silent", silent=True)


class Speaker:
    """Play the audio of the model and tell the processor of the microphone what was played."""

    def __init__(self, processor: AudioProcessor) -> None:
        self._stream = DeviceStream("output")
        self._processor = processor
        self._waiting = bytearray()
        self._lock = threading.Lock()

    async def start(self, agent: BidiAgent) -> None:
        """Start playback in the format of the model."""
        self._clear()
        self._stream.open(agent.model.get_audio_config()["output"], self._fill)

    async def stop(self) -> None:
        """Stop playback."""
        self._stream.close()

    async def __call__(self, event: BidiOutputEvent) -> None:
        """Queue audio, or drop all of it when the user interrupts."""
        if isinstance(event, BidiBargeInEvent):
            self._clear()
        elif isinstance(event, BidiAudioDeltaEvent):
            with self._lock:
                self._waiting.extend(base64.b64decode(event.audio))

    def _fill(self, output: Any) -> None:
        with self._lock:
            audio = bytes(self._waiting[: len(output)])
            del self._waiting[: len(output)]
        output[:] = audio = audio.ljust(len(output), b"\0")
        self._processor.add_far_data(audio)

    def _clear(self) -> None:
        with self._lock:
            self._waiting.clear()
        self._processor.clear_far_data()


class MutableAudioInput:
    """Capture microphone audio while allowing mute and level reporting."""

    def __init__(self, input_stream: InputStream) -> None:
        self._input_stream = input_stream
        self._muted = False
        self._smoothed_level = 0.0
        self._last_level_emit = 0.0

    async def start(self, agent: BidiAgent) -> None:
        """Start microphone capture."""
        emit("opening_microphone")
        try:
            await self._input_stream.start(agent)
        except (OSError, AudioDeviceError) as error:
            raise VoiceProblem(MICROPHONE_UNAVAILABLE) from error

    async def stop(self) -> None:
        """Stop microphone capture."""
        await self._input_stream.stop()

    async def __call__(self) -> AudioDelta:
        """Return captured audio, replacing it with silence while muted."""
        event = await self._input_stream()
        audio = event.source["bytes"]
        self._report_input_level(audio)
        if not self._muted:
            return event
        return AudioDelta(format=event.format, source={"bytes": bytes(len(audio))})

    def set_muted(self, muted: bool) -> None:
        """Enable or disable microphone audio."""
        self._muted = muted
        if muted:
            self._smoothed_level = 0.0
            self._emit_input_level(0.0)

    def _report_input_level(self, audio: bytes) -> None:
        now = time.monotonic()
        if now - self._last_level_emit < INPUT_LEVEL_INTERVAL_SECONDS:
            return
        self._last_level_emit = now
        if self._muted:
            self._emit_input_level(0.0)
            return

        samples = array("h")
        samples.frombytes(audio)
        if sys.byteorder != "little":
            samples.byteswap()

        rms = math.sqrt(sum(sample * sample for sample in samples) / len(samples)) / 32768.0
        db = max(INPUT_LEVEL_FLOOR_DB, 20.0 * math.log10(max(rms, 1e-6)))
        level = (db - INPUT_LEVEL_FLOOR_DB) / -INPUT_LEVEL_FLOOR_DB
        smoothing = 0.45 if level > self._smoothed_level else 0.2
        self._smoothed_level += (level - self._smoothed_level) * smoothing
        self._emit_input_level(self._smoothed_level)

    @staticmethod
    def _emit_input_level(level: float) -> None:
        emit("input_level", level=round(level, 3))


class SidecarControl:
    """Read newline-delimited control messages from the Node parent process."""

    def __init__(self) -> None:
        self._commands: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

    async def start(self) -> None:
        """Start reading control messages."""
        loop = asyncio.get_running_loop()
        threading.Thread(target=self._read_lines, args=(loop,), name="voice-sidecar-control", daemon=True).start()

    async def next(self) -> dict[str, Any]:
        """Wait for the next control message."""
        return await self._commands.get()

    def _read_lines(self, loop: asyncio.AbstractEventLoop) -> None:
        # The text of stdin has the encoding of the system, which on Windows is not UTF-8.
        for line in sys.stdin.buffer:
            loop.call_soon_threadsafe(self._commands.put_nowait, json.loads(line))
        # The parent is gone.
        loop.call_soon_threadsafe(self._commands.put_nowait, {"type": "stop"})


class JsonEventOutput:
    """Project the stable Bidi event stream onto the CLI sidecar protocol."""

    def __init__(self) -> None:
        self._transcripts: dict[str, str] = {}
        self.connected_at: float | None = None

    async def start(self, agent: BidiAgent) -> None:
        """Prepare event projection."""
        del agent

    async def stop(self) -> None:
        """Clear incomplete transcripts."""
        self._transcripts.clear()

    async def __call__(self, event: BidiOutputEvent) -> None:
        """Emit the subset of events consumed by the Node parent."""
        if isinstance(event, BidiConnectionStartEvent):
            self.connected_at = time.monotonic()
            emit("connection_start", model=event.model)
        elif isinstance(event, BidiConnectionRestartEvent):
            self._transcripts.clear()
            emit("connection_restart", reason=event.reason)
        elif isinstance(event, BidiTranscriptDeltaEvent):
            transcript = f"{self._transcripts.get(event.content_id, '')}{event.delta}"
            self._transcripts[event.content_id] = transcript
            emit(
                "transcript",
                role=event.role,
                current_transcript=transcript,
                is_final=False,
            )
        elif isinstance(event, BidiTranscriptBlockEvent):
            self._transcripts.pop(event.content_id, None)
            emit(
                "transcript",
                role=event.role,
                current_transcript=event.transcript,
                is_final=True,
            )
        elif isinstance(event, BidiConnectionStopEvent):
            self._transcripts.clear()
            emit("connection_stop", reason=event.reason)


class ControlledAudioOutput:
    """Play conversational and narrated replies with interruption handling."""

    def __init__(
        self,
        output_stream: OutputStream,
        *,
        silent_turn_timeout_s: float | None = None,
        speech_ends_playback: bool = False,
    ) -> None:
        self._output_stream = output_stream
        self._speech_ends_playback = speech_ends_playback
        self._silent_turn_timeout_s = silent_turn_timeout_s
        self._silent_turn_timer: asyncio.TimerHandle | None = None
        self._response_id: str | None = None
        self._playback: Literal["stopped", "ready", "playing"] = "stopped"
        self._tool_response = False
        self._interrupted_response_id: str | None = None
        self._idle = asyncio.Event()
        self._audio_ends_at = 0.0
        self._playback_timer: asyncio.TimerHandle | None = None

    async def start(self, agent: BidiAgent) -> None:
        """Start speaker output."""
        try:
            await self._output_stream.start(agent)
        except (OSError, AudioDeviceError) as error:
            raise VoiceProblem(SPEAKER_UNAVAILABLE) from error

    async def stop(self) -> None:
        """Stop speaker output."""
        await self._output_stream.stop()
        self._clear_playback()
        self._interrupted_response_id = None
        self._finish_response(idle=False)

    async def __call__(self, event: BidiOutputEvent) -> None:
        """Route response audio according to the current playback request."""
        if isinstance(event, BidiConnectionStartEvent):
            self._interrupted_response_id = None
            self._finish_response()
        elif isinstance(event, BidiResponseStartEvent):
            self._response_id = event.response_id
            self._cancel_silent_turn_timer()
            self._idle.clear()
            self._playback = "ready"
            self._tool_response = False
        elif isinstance(event, BidiToolUseBlocksEvent):
            self._tool_response = True
        elif isinstance(event, BidiAudioDeltaEvent):
            self._tool_response = False
            if self._playback == "stopped":
                return
            if self._playback == "ready":
                self._playback = "playing"
                self._cancel_playback_timer()
                emit("speech_output_start")
            self._extend_playback(event)
            await self._output_stream(event)
        elif isinstance(event, BidiBargeInEvent):
            await self._interrupt()
        elif isinstance(event, BidiTranscriptStartEvent):
            # OpenAI reports a barge-in only while it generates, not while the rest of the reply plays.
            if event.role == "user" and self._speech_ends_playback and self._playback_timer is not None:
                await self._interrupt()
        elif isinstance(event, BidiTranscriptDeltaEvent):
            if event.role == "user" and self._silent_turn_timer is not None:
                self._await_reply()
        elif isinstance(event, BidiResponseStopEvent):
            self._end_response(event.response_id)
        elif isinstance(event, (BidiConnectionRestartEvent, BidiConnectionStopEvent)):
            await self.stop_speaking()
            self._interrupted_response_id = None
            self._finish_response(idle=False)

    async def wait_until_idle(self) -> None:
        """Wait until the model finishes its current response."""
        await self._idle.wait()

    def mark_response_pending(self) -> None:
        """Reserve playback before a programmatic response is submitted."""
        self._finish_response(idle=False)
        self._await_reply()

    async def stop_speaking(self) -> None:
        """Clear speaker output without ending the model's turn."""
        await self._output_stream(BidiBargeInEvent())
        was_speaking = self._clear_playback()
        self._playback = "stopped"
        if was_speaking:
            emit("speech_output_stopped")

    async def _interrupt(self) -> None:
        """Drop the rest of the reply because the user speaks."""
        await self._output_stream(BidiBargeInEvent())
        if self._clear_playback():
            emit("speech_output_interrupted")
        if self._response_id is not None:
            self._interrupted_response_id = self._response_id
            self._finish_response(idle=False)
        self._await_reply()

    def _end_response(self, response_id: str) -> None:
        if response_id == self._interrupted_response_id:
            self._interrupted_response_id = None
            return
        if self._playback == "playing":
            self._complete_after_playback()
        if self._tool_response:
            self._finish_response(idle=False)
            self._await_reply()
        else:
            self._finish_response()

    def _extend_playback(self, event: BidiAudioDeltaEvent) -> None:
        """Track when the queued audio ends. Models send it faster than it plays."""
        seconds = len(event.audio) * 3 / 4 / (2 * event.channels * event.sample_rate)
        self._audio_ends_at = max(self._audio_ends_at, time.monotonic()) + seconds

    def _complete_after_playback(self) -> None:
        self._playback_timer = asyncio.get_running_loop().call_later(
            max(0.0, self._audio_ends_at - time.monotonic()), self._complete_playback
        )

    def _complete_playback(self) -> None:
        self._playback_timer = None
        emit("speech_output_complete")

    def _clear_playback(self) -> bool:
        """Forget audio that will not play, and return whether any was playing."""
        was_speaking = self._playback == "playing" or self._playback_timer is not None
        self._cancel_playback_timer()
        self._audio_ends_at = 0.0
        return was_speaking

    def _cancel_playback_timer(self) -> None:
        if self._playback_timer is not None:
            self._playback_timer.cancel()
            self._playback_timer = None

    def _await_reply(self) -> None:
        """Hold narration for the next reply, or until the turn has stayed silent."""
        self._cancel_silent_turn_timer()
        self._idle.clear()
        if self._silent_turn_timeout_s is not None:
            loop = asyncio.get_running_loop()
            self._silent_turn_timer = loop.call_later(self._silent_turn_timeout_s, self._idle.set)

    def _cancel_silent_turn_timer(self) -> None:
        if self._silent_turn_timer is not None:
            self._silent_turn_timer.cancel()
            self._silent_turn_timer = None

    def _finish_response(self, *, idle: bool = True) -> None:
        self._cancel_silent_turn_timer()
        self._response_id = None
        self._playback = "stopped"
        self._tool_response = False
        if idle:
            self._idle.set()
        else:
            self._idle.clear()


def parse_args() -> argparse.Namespace:
    """Parse sidecar configuration."""
    parser = argparse.ArgumentParser(description="Run the Strands CLI bidirectional voice supervisor.")
    parser.add_argument("--provider", choices=["bedrock", "openai", "google"], required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--voice", required=True)
    parser.add_argument("--endpointing-sensitivity", choices=list(SILENCE_DURATION_MS), required=True)
    parser.add_argument("--muted", action="store_true")
    return parser.parse_args()


def find_devices() -> tuple[bool, bool]:
    """Return whether this machine has a microphone and a speaker."""
    try:
        if sys.platform == "linux":
            devices = miniaudio.Devices(LINUX_SOUND_SYSTEMS)
            return has_device(devices.get_captures), has_device(devices.get_playbacks)
        sounddevice._initialize()
        try:
            found = list(sounddevice.query_devices())
        finally:
            sounddevice._terminate()
    except AudioDeviceError as error:
        raise VoiceProblem(AUDIO_SYSTEM_FAILED) from error
    return any(device["max_input_channels"] > 0 for device in found), any(
        device["max_output_channels"] > 0 for device in found
    )


def has_device(query: Callable[[], list[Any]]) -> bool:
    """Return whether miniaudio finds a device. It fails for one that is busy, which can be another than voice opens."""
    try:
        return bool(query())
    except AudioDeviceError:
        return True


def preflight(args: argparse.Namespace) -> None:
    """Validate credentials and local audio devices, and find the AWS Region."""
    args.region = None
    if args.provider == "bedrock":
        session = boto3.Session()
        if session.get_credentials() is None:
            if os.getenv("AWS_BEARER_TOKEN_BEDROCK"):
                raise VoiceProblem(
                    "Nova Sonic does not accept a Bedrock API token. Choose an AWS profile with /setup, or choose "
                    "another provider in /voice."
                )
            raise VoiceProblem("AWS credentials were not found. Configure Bedrock with /setup, then try again.")
        # boto3 reads AWS_DEFAULT_REGION and the profile, but not AWS_REGION, in which /setup keeps its choice.
        args.region = os.getenv("AWS_REGION") or session.region_name or "us-east-1"
    else:
        key, name = API_KEYS[args.provider]
        value = os.getenv(key, "").strip()
        if not value:
            raise VoiceProblem(f"{key} is not configured. Add {name} credentials with /setup, then try again.")
        # The WebSocket client prints a header it cannot encode, which would show the key.
        if not (value.isascii() and value.isprintable()):
            raise VoiceProblem(
                f"{key} contains invalid characters. Update {name} credentials with /setup, then try again."
            )
        # The models read it from here, and a line break around it would break the request.
        os.environ[key] = value

    microphone, speaker = find_devices()
    if not microphone:
        raise VoiceProblem("No microphone input device was found. Connect a microphone, then try /voice on again.")
    if not speaker:
        raise VoiceProblem("No speaker output device was found. Connect a speaker, then try /voice on again.")
    if microphone_denied():
        raise VoiceProblem(MICROPHONE_DENIED)


def create_model(args: argparse.Namespace) -> WatchedConnection:
    """Create the model of one connection."""
    if args.provider == "google":
        return create_google_model(args)
    if args.provider == "bedrock":
        return RoutedNovaSonicModel(
            model_id=args.model,
            region=args.region,
            voice=args.voice,
            params={
                "turnDetectionConfiguration": {
                    "endpointingSensitivity": args.endpointing_sensitivity,
                }
            },
        )
    return RoutedOpenAIRealtimeModel(
        model_id=args.model,
        transcription_model_id=OPENAI_TRANSCRIPTION_MODEL,
        voice=args.voice,
        params={
            "tool_choice": {"type": "function", "name": "route_voice_turn"},
            "audio": {
                "input": {
                    "turn_detection": {
                        "silence_duration_ms": SILENCE_DURATION_MS[args.endpointing_sensitivity],
                    }
                }
            },
        },
    )


class VoiceConversation:
    """The spoken conversation, which goes on with a new agent when its connection drops."""

    def __init__(
        self,
        create_agent: Callable[[Messages | None], BidiAgent],
        provider: str,
        audio_input: MutableAudioInput,
        audio_output: ControlledAudioOutput,
        event_output: JsonEventOutput,
    ) -> None:
        self._create_agent = create_agent
        self._agent = create_agent(None)
        self._provider = provider
        self._audio_input = audio_input
        self._audio_output = audio_output
        self._event_output = event_output
        self._delays: Iterator[float] | None = None

    async def run(self) -> None:
        """Run the conversation, reconnecting with its history when a working connection drops."""
        while True:
            try:
                return await self._agent.run(
                    inputs=[self._audio_input], outputs=[self._audio_output, self._event_output]
                )
            except Exception as error:
                task = asyncio.current_task()
                if task is not None and task.cancelling():
                    # Voice was turned off, and the lost connection could not be closed.
                    raise
                failure = failure_causes(error)[0]
                rule = match_failure(failure, self._provider)
                delay = self._next_delay()
                if rule is None or not rule.transient or delay is None:
                    raise failure
                logging.warning("error=<%s>, retry_s=<%s> | voice connection dropped", failure, delay)
                emit("connection_restart", reason="dropped")
                await asyncio.sleep(delay)
                # The lost connection can leave the old model unable to start again.
                self._agent = self._create_agent(self._agent.messages)

    def _next_delay(self) -> float | None:
        """Return the wait before the next connection. A stable connection renews the waits."""
        connected_at, self._event_output.connected_at = self._event_output.connected_at, None
        if connected_at is not None and (self._delays is None or time.monotonic() - connected_at > STABLE_CONNECTION_S):
            self._delays = iter(RECONNECT_DELAYS_S)
        return next(self._delays, None) if self._delays else None

    async def narrate(self, text: str) -> None:
        """Speak an update once the model is idle, on the next connection if this one is lost."""
        while True:
            await self._audio_output.wait_until_idle()
            self._audio_output.mark_response_pending()
            try:
                # Sending waits while the connection is replaced, which can fail.
                await asyncio.wait_for(self._agent.send(NARRATION_PROMPT.format(text=text)), timeout=SEND_TIMEOUT_S)
                return
            except Exception as error:
                rule = match_failure(error, self._provider)
                if rule is None or not rule.transient:
                    raise


async def run_voice(args: argparse.Namespace) -> None:
    """Run the sidecar until the parent, signal, or model ends the session."""
    global _supervisor_bridge
    bridge = SupervisorBridge()
    _supervisor_bridge = bridge
    processor = AudioProcessor(echo_cancellation=True, stream_delay_ms=0, far_buffer_size=AUDIO_BACKLOG_CHUNKS)

    def create_agent(messages: Messages | None) -> BidiAgent:
        return BidiAgent(
            model=create_model(args),
            tools=[route_voice_turn],
            system_prompt=SYSTEM_PROMPT,
            messages=messages,
            name="Strands Voice",
        )

    audio_input = MutableAudioInput(Microphone(processor))
    audio_input.set_muted(args.muted)
    audio_output = ControlledAudioOutput(
        Speaker(processor),
        silent_turn_timeout_s=GOOGLE_SILENT_TURN_TIMEOUT_S if args.provider == "google" else None,
        speech_ends_playback=args.provider == "openai",
    )
    conversation = VoiceConversation(create_agent, args.provider, audio_input, audio_output, JsonEventOutput())
    control = SidecarControl()
    narrations: asyncio.Queue[str] = asyncio.Queue()
    stop_requested = asyncio.Event()
    loop = asyncio.get_running_loop()
    registered_signals: list[signal.Signals] = []

    for signal_number in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(signal_number, stop_requested.set)
            registered_signals.append(signal_number)
        except NotImplementedError:
            pass

    async def run_controls() -> None:
        while True:
            command = await control.next()
            command_type = command.get("type")
            if command_type == "set_muted":
                audio_input.set_muted(command["muted"])
            elif command_type == "narrate":
                await narrations.put(command["text"])
            elif command_type == "supervisor_result":
                bridge.resolve(command)
            elif command_type == "stop":
                return

    async def run_narrations() -> None:
        while True:
            await conversation.narrate(await narrations.get())

    tasks: list[asyncio.Task[Any]] = []
    await control.start()
    try:
        tasks = [
            asyncio.create_task(conversation.run()),
            asyncio.create_task(run_controls()),
            asyncio.create_task(run_narrations()),
            asyncio.create_task(stop_requested.wait()),
        ]
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            if task is tasks[3] or task.cancelled():
                continue
            task.result()
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        bridge.cancel()
        _supervisor_bridge = None
        for signal_number in registered_signals:
            loop.remove_signal_handler(signal_number)


def main() -> int:
    """Run the voice sidecar."""
    logging.basicConfig(level=logging.WARNING, stream=sys.stderr)
    args = parse_args()

    try:
        preflight(args)
        # asyncio.run also closes the loop, which waits forever for a connection that was lost.
        asyncio.new_event_loop().run_until_complete(run_voice(args))
        return 0
    except KeyboardInterrupt:
        return 0
    except Exception as error:
        report_failure(error, args)
        return 1


if __name__ == "__main__":
    os._exit(main())
