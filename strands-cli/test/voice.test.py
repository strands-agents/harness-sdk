"""Offline voice checks using the sidecar's pinned Python dependencies."""

import asyncio
import base64
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any, ClassVar
from unittest.mock import AsyncMock, MagicMock, patch

SIDECAR_PATH = Path(__file__).parents[1] / "src" / "agent" / "voice-sidecar.py"
SPEC = importlib.util.spec_from_file_location("voice_sidecar", SIDECAR_PATH)
assert SPEC is not None and SPEC.loader is not None
sidecar = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sidecar)
ARGUMENTS = ("--model", "model", "--voice", "tiffany", "--endpointing-sensitivity", "LOW")
ROUTE_RESULT = sidecar.ToolResultBlock(tool_use_id="route-1", status="success", content=[{"text": "accepted"}])


class RecordingSocket:
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []
        self.fail_response = False

    async def send(self, message: str) -> None:
        event = json.loads(message)
        if self.fail_response and event["type"] == "response.create":
            raise ConnectionError("response send failed")
        self.events.append(event)


def model_and_socket() -> tuple[Any, RecordingSocket]:
    model = sidecar.RoutedOpenAIRealtimeModel(
        model_id="gpt-realtime-2.1",
        transcription_model_id="gpt-transcribe",
        api_key="test-key",
    )
    socket = RecordingSocket()
    model._websocket = socket
    return model, socket


class VoiceRoutingTests(unittest.IsolatedAsyncioTestCase):
    async def test_speaks_after_a_result_deferred_until_response_stop(self) -> None:
        model, socket = model_and_socket()
        state = model._session_state
        state.active_responses.add("routing-response")
        state.pending_tools.add("route-1")

        await model._send_tool_result(ROUTE_RESULT)
        self.assertEqual([event["type"] for event in socket.events], ["conversation.item.create"])
        state.active_responses.clear()
        await model._flush_response_request(state)

        self.assertEqual(socket.events[-1], {"type": "response.create", "response": {"tool_choice": "none"}})
        await model._send_event({"type": "response.create"})
        self.assertEqual(socket.events[-1], {"type": "response.create"})

    async def test_speaks_after_an_immediate_routing_result(self) -> None:
        model, socket = model_and_socket()
        await model._send_tool_result(ROUTE_RESULT)
        self.assertEqual(socket.events[-1], {"type": "response.create", "response": {"tool_choice": "none"}})

    async def test_preserves_the_routing_result_until_a_response_is_sent(self) -> None:
        model, socket = model_and_socket()
        socket.fail_response = True
        with self.assertRaises(ConnectionError):
            await model._send_tool_result(ROUTE_RESULT)

        socket.fail_response = False
        await model._flush_response_request(model._session_state)
        self.assertEqual(socket.events[-1], {"type": "response.create", "response": {"tool_choice": "none"}})


class GeminiConnection:
    """One scripted connection of the Gemini Live WebSocket protocol."""

    def __init__(self, uri: str, headers: dict[str, str]) -> None:
        self.uri = uri
        self.headers = headers
        self.sent: list[dict[str, Any]] = []
        self.incoming: asyncio.Queue[dict[str, Any] | Exception] = asyncio.Queue()

    async def send(self, message: str) -> None:
        self.sent.append(json.loads(message))

    async def recv(self, decode: bool | None = None) -> bytes:
        message = await self.incoming.get()
        if isinstance(message, Exception):
            raise message
        return json.dumps(message).encode()

    async def close(self) -> None:
        self.incoming.put_nowait(ConnectionError("connection closed"))

    @property
    def setup(self) -> dict[str, Any]:
        return self.sent[0]["setup"]

    def push(self, **message: Any) -> None:
        self.incoming.put_nowait(message)

    async def wait_sent(self, key: str) -> dict[str, Any]:
        async with asyncio.timeout(2):
            while True:
                for message in self.sent:
                    if key in message:
                        return message[key]
                await asyncio.sleep(0.005)


@asynccontextmanager
async def gemini_session(*arguments: str, environment: dict[str, str] | None = None, fail_second: bool = False):
    """Run the sidecar against scripted Gemini connections."""
    connections: list[GeminiConnection] = []
    controls: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
    sink = RecordingOutput()

    @asynccontextmanager
    async def connect(uri: str, additional_headers: dict[str, str], **_: Any):
        connection = GeminiConnection(uri, additional_headers)
        connections.append(connection)
        if fail_second and len(connections) == 2:
            connection.incoming.put_nowait(ConnectionError("no connection"))
        else:
            connection.push(setupComplete={})
        try:
            yield connection
        finally:
            await connection.close()

    async def microphone() -> Any:
        await asyncio.sleep(0.01)
        return sidecar.AudioDelta(format="pcm", source={"bytes": b"\x01\x02" * 160})

    source = AsyncMock(side_effect=microphone)
    with (
        patch.dict(os.environ, {"GEMINI_API_KEY": "gemini-key", **(environment or {})}),
        patch.object(sys, "argv", ["sidecar.py", "--provider", "google", *ARGUMENTS, *arguments]),
        patch.object(sidecar, "audio_devices", return_value=[{"max_input_channels": 1, "max_output_channels": 1}]),
        patch("google.genai.live.ws_connect", connect),
        patch.object(sidecar, "Microphone", return_value=source),
        patch.object(sidecar, "Speaker", return_value=sink),
        patch.object(
            sidecar,
            "SidecarControl",
            return_value=SimpleNamespace(start=AsyncMock(), next=controls.get),
        ),
        patch.object(sidecar, "emit") as emit,
    ):
        args = sidecar.parse_args()
        sidecar.preflight(args)
        task = asyncio.create_task(sidecar.run_voice(args))

        async def wait_event(event_type: str, **expected: Any) -> dict[str, Any]:
            async with asyncio.timeout(2):
                while True:
                    if task.done():
                        task.result()
                    for event in emit.call_args_list:
                        if event.args == (event_type,) and expected.items() <= event.kwargs.items():
                            return event.kwargs
                    await asyncio.sleep(0.005)

        try:
            await wait_event("connection_start")
            yield SimpleNamespace(
                connections=connections, controls=controls, sink=sink, wait_event=wait_event, emit=emit
            )
        finally:
            controls.put_nowait({"type": "stop"})
            await asyncio.wait_for(task, timeout=2)


def spoken(audio: bytes = bytes(480), **content: Any) -> dict[str, Any]:
    data = base64.b64encode(audio).decode()
    return {
        "modelTurn": {"parts": [{"inlineData": {"data": data, "mimeType": "audio/pcm;rate=24000"}}]},
        **content,
    }


class GeminiSessionTests(unittest.IsolatedAsyncioTestCase):
    async def test_configures_the_live_session_from_the_selected_options(self) -> None:
        environment = {"GEMINI_API_KEY": " gemini-key\r\n", "GOOGLE_API_KEY": "other-key"}
        arguments = ("--voice", "Kore", "--endpointing-sensitivity", "HIGH")
        async with gemini_session(*arguments, environment=environment) as run:
            connection = run.connections[0]
            audio = (await connection.wait_sent("realtime_input"))["audio"]

        self.assertIn("generativelanguage.googleapis.com", connection.uri)
        self.assertNotIn("key", connection.uri)
        self.assertEqual(connection.headers["x-goog-api-key"], "gemini-key")
        setup = connection.setup
        self.assertEqual(setup["model"], "models/model")
        self.assertEqual(
            setup["generationConfig"]["speechConfig"],
            {"voice_config": {"prebuilt_voice_config": {"voice_name": "Kore"}}},
        )
        self.assertEqual(setup["realtimeInputConfig"], {"automatic_activity_detection": {"silence_duration_ms": 350}})
        (declaration,) = setup["tools"][0]["functionDeclarations"]
        self.assertEqual((declaration["name"], declaration["behavior"]), ("route_voice_turn", "BLOCKING"))
        self.assertEqual(audio["mime_type"], "audio/pcm;rate=16000")
        self.assertNotIn("gemini-key", str(run.emit.call_args_list))

    async def test_routes_a_spoken_request_and_plays_the_answer(self) -> None:
        async with gemini_session() as run:
            connection = run.connections[0]
            connection.push(serverContent={"inputTranscription": {"text": "Run the tests"}})
            connection.push(
                toolCall={
                    "functionCalls": [
                        {
                            "id": "call-1",
                            "name": "route_voice_turn",
                            "args": {"intent": "delegate", "request": "Run the tests"},
                        }
                    ]
                }
            )
            request = await run.wait_event("supervisor_request")
            self.assertEqual((request["action"], request["instruction"]), ("send_instruction", "Run the tests"))
            await run.controls.put(
                {
                    "type": "supervisor_result",
                    "request_id": request["request_id"],
                    "ok": True,
                    "result": {"state": "started"},
                }
            )
            (response,) = (await connection.wait_sent("tool_response"))["functionResponses"]
            self.assertEqual((response["id"], response["name"]), ("call-1", "route_voice_turn"))
            self.assertIn("started", json.dumps(response["response"]))

            connection.push(serverContent=spoken(outputTranscription={"text": "Started."}))
            connection.push(serverContent={"turnComplete": True})
            await run.wait_event("speech_output_complete")
            await run.wait_event("transcript", role="user", current_transcript="Run the tests", is_final=True)
            await run.wait_event("transcript", role="assistant", current_transcript="Started.", is_final=True)
            (audio,) = run.sink.events
            self.assertEqual((audio.sample_rate, audio.format, audio.channels), (24000, "pcm", 1))

            await run.controls.put({"type": "narrate", "text": "All tests passed."})
            narration = await connection.wait_sent("client_content")
            self.assertTrue(narration["turnComplete"])
            self.assertIn("All tests passed.", narration["turns"][0]["parts"][0]["text"])

    async def test_speaks_harness_updates_after_a_turn_gemini_leaves_unanswered(self) -> None:
        call = {"id": "call-1", "name": "route_voice_turn", "args": {"intent": "conversation", "request": "Hi"}}
        interrupted = [
            {"serverContent": spoken()},
            {"serverContent": {"interrupted": True}},
            {"serverContent": {"turnComplete": True}},
            {"serverContent": {"inputTranscription": {"text": "Not you"}}},
            {"serverContent": {"turnComplete": True}},
        ]
        tool_only = [{"serverContent": spoken()}, {"toolCall": {"functionCalls": [call]}}]
        for messages, silent_after_tool in ((interrupted, False), (tool_only, True)):
            with (
                self.subTest(silent_after_tool=silent_after_tool),
                patch.object(sidecar, "GOOGLE_SILENT_TURN_TIMEOUT_S", 0.3),
            ):
                async with gemini_session() as run:
                    connection = run.connections[0]
                    for message in messages:
                        connection.push(**message)
                    if silent_after_tool:
                        await connection.wait_sent("tool_response")
                        connection.push(serverContent={"turnComplete": True})
                        await run.wait_event("speech_output_complete")
                    else:
                        await run.wait_event("speech_output_interrupted")
                    await run.controls.put({"type": "narrate", "text": "All tests passed."})
                    await asyncio.sleep(0.1)
                    self.assertFalse(any("client_content" in message for message in connection.sent))
                    await connection.wait_sent("client_content")


class RecordingOutput:
    def __init__(self) -> None:
        self.events: list[Any] = []

    async def start(self, agent: Any) -> None:
        pass

    async def stop(self) -> None:
        pass

    async def __call__(self, event: Any) -> None:
        self.events.append(event)


def audio_event() -> Any:
    return sidecar.BidiAudioDeltaEvent(
        audio=base64.b64encode(bytes(320)).decode(),
        format="pcm",
        sample_rate=16000,
        channels=1,
        content_id="audio",
    )


def tool_event() -> Any:
    return sidecar.BidiToolUseBlocksEvent(
        [{"toolUseId": "route-1", "name": "route_voice_turn", "input": {"intent": "conversation", "request": "Hi"}}]
    )


async def narration_ready(output: Any) -> bool:
    waiter = asyncio.create_task(output.wait_until_idle())
    try:
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        return waiter.done()
    finally:
        waiter.cancel()
        await asyncio.gather(waiter, return_exceptions=True)


class VoicePlaybackTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        emitter = patch.object(sidecar, "emit")
        self.emit = emitter.start()
        self.addCleanup(emitter.stop)
        self.sink = RecordingOutput()
        self.output = sidecar.ControlledAudioOutput(self.sink)
        await self.output(sidecar.BidiConnectionStartEvent("connection", "model"))

    async def test_plays_routed_response_and_releases_future_narration(self) -> None:
        await self.output(sidecar.BidiResponseStartEvent("response"))
        await self.output(tool_event())
        await self.output(audio_event())
        await self.output(sidecar.BidiResponseStopEvent("response"))

        self.assertTrue(await narration_ready(self.output))
        self.assertEqual(len(self.sink.events), 1)
        self.assertIsInstance(self.sink.events[0], sidecar.BidiAudioDeltaEvent)

    async def test_stopping_playback_preserves_the_active_model_turn(self) -> None:
        await self.output(sidecar.BidiResponseStartEvent("response"))
        await self.output(tool_event())
        await self.output(audio_event())
        await self.output.stop_speaking()
        await self.output(audio_event())

        self.assertFalse(await narration_ready(self.output))
        self.assertEqual(sum(isinstance(event, sidecar.BidiAudioDeltaEvent) for event in self.sink.events), 1)
        await self.output(sidecar.BidiResponseStopEvent("response"))
        self.assertTrue(await narration_ready(self.output))
        self.emit.assert_any_call("speech_output_stopped")

    async def test_barge_in_preserves_the_users_turn_and_suppresses_old_audio(self) -> None:
        await self.output(sidecar.BidiResponseStartEvent("interrupted"))
        await self.output(audio_event())
        await self.output(sidecar.BidiBargeInEvent())
        await self.output(audio_event())
        await self.output(sidecar.BidiResponseStopEvent("interrupted"))
        self.assertFalse(await narration_ready(self.output))

        await self.output(sidecar.BidiResponseStartEvent("answer"))
        await self.output(audio_event())
        await self.output(sidecar.BidiResponseStopEvent("answer"))
        self.assertTrue(await narration_ready(self.output))
        self.assertEqual(sum(isinstance(event, sidecar.BidiAudioDeltaEvent) for event in self.sink.events), 2)
        self.emit.assert_any_call("speech_output_interrupted")
        await asyncio.sleep(0.05)
        self.emit.assert_any_call("speech_output_complete")

    async def test_openai_speech_stops_when_the_user_talks_over_the_rest_of_it(self) -> None:
        output = sidecar.ControlledAudioOutput(self.sink, speech_ends_playback=True)
        await output(sidecar.BidiConnectionStartEvent("connection", "model"))
        await output(sidecar.BidiResponseStartEvent("response"))
        await output(audio_event())
        await output(sidecar.BidiResponseStopEvent("response"))
        await output(sidecar.BidiTranscriptStartEvent("user", "speech"))
        self.assertIsInstance(self.sink.events[-1], sidecar.BidiBargeInEvent)
        await output.stop()

    async def test_tool_only_response_waits_for_its_spoken_followup(self) -> None:
        await self.output(sidecar.BidiResponseStartEvent("routing"))
        await self.output(tool_event())
        await self.output(sidecar.BidiResponseStopEvent("routing"))
        self.assertFalse(await narration_ready(self.output))

        await self.output(sidecar.BidiResponseStartEvent("answer"))
        await self.output(audio_event())
        await self.output(sidecar.BidiResponseStopEvent("answer"))
        self.assertTrue(await narration_ready(self.output))

    async def test_connection_changes_clear_playback_and_wait_for_reconnection(self) -> None:
        for event in (
            sidecar.BidiConnectionRestartEvent("scheduled"),
            sidecar.BidiConnectionStopEvent("connection", "user_request"),
        ):
            with self.subTest(event=event["type"]):
                await self.output(sidecar.BidiResponseStartEvent("response"))
                await self.output(audio_event())
                await self.output(event)
                self.assertFalse(await narration_ready(self.output))
                self.assertIsInstance(self.sink.events[-1], sidecar.BidiBargeInEvent)
                await self.output(sidecar.BidiConnectionStartEvent("new-connection", "model"))
                self.assertTrue(await narration_ready(self.output))


@asynccontextmanager
async def sidecar_runtime(*arguments: str):
    controls: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
    allow_connection = asyncio.Event()
    input_received = asyncio.Event()
    narration_sent = asyncio.Event()
    captured_inputs: list[Any] = []
    narrations: list[str] = []
    sink = RecordingOutput()
    source = AsyncMock(return_value=sidecar.AudioDelta(format="pcm", source={"bytes": b"\x01\x02" * 160}))
    source.start = AsyncMock()
    source.stop = AsyncMock()

    class Agent:
        def __init__(self, **kwargs: Any) -> None:
            pass

        async def run(self, inputs: list[Any], outputs: list[Any]) -> None:
            await inputs[0].start(self)
            captured_inputs.append(await inputs[0]())
            input_received.set()
            await allow_connection.wait()
            for output in outputs:
                await output.start(self)
                await output(sidecar.BidiConnectionStartEvent("connection", "model"))
            await asyncio.Event().wait()

        async def send(self, text: str) -> None:
            narrations.append(text)
            narration_sent.set()

    with (
        patch.object(sys, "argv", ["sidecar.py", "--provider", "bedrock", *ARGUMENTS, *arguments]),
        patch.object(sidecar, "RoutedNovaSonicModel"),
        patch.object(sidecar, "BidiAgent", Agent),
        patch.object(sidecar, "Microphone", return_value=source),
        patch.object(sidecar, "Speaker", return_value=sink),
        patch.object(
            sidecar,
            "SidecarControl",
            return_value=SimpleNamespace(start=AsyncMock(), next=controls.get),
        ),
        patch.object(sidecar, "emit"),
    ):
        args = sidecar.parse_args()
        args.region = "us-east-1"
        task = asyncio.create_task(sidecar.run_voice(args))
        try:
            yield SimpleNamespace(
                controls=controls,
                allow_connection=allow_connection,
                input_received=input_received,
                narration_sent=narration_sent,
                captured_inputs=captured_inputs,
                narrations=narrations,
            )
        finally:
            controls.put_nowait({"type": "stop"})
            await asyncio.wait_for(task, timeout=1)


class VoiceRuntimeTests(unittest.IsolatedAsyncioTestCase):
    async def test_muted_capture_reports_periodic_zero_levels(self) -> None:
        source = AsyncMock(return_value=sidecar.AudioDelta(format="pcm", source={"bytes": b"\x01\x02" * 160}))
        audio_input = sidecar.MutableAudioInput(source)
        with patch.object(sidecar, "emit") as emit:
            audio_input.set_muted(True)
            emit.reset_mock()
            with patch.object(sidecar.time, "monotonic", side_effect=[1.0, 1.01, 1.09]):
                for _ in range(3):
                    event = await audio_input()
                    self.assertEqual(event.source["bytes"], bytes(320))

            self.assertEqual(emit.call_count, 2)
            for event in emit.call_args_list:
                self.assertEqual(event.args, ("input_level",))
                self.assertEqual(event.kwargs, {"level": 0.0})

    async def test_unmuting_restores_captured_audio(self) -> None:
        captured = b"\x01\x02" * 160
        source = AsyncMock(return_value=sidecar.AudioDelta(format="pcm", source={"bytes": captured}))
        audio_input = sidecar.MutableAudioInput(source)
        with patch.object(sidecar, "emit"):
            audio_input.set_muted(True)
            self.assertEqual((await audio_input()).source["bytes"], bytes(320))
            audio_input.set_muted(False)
            self.assertEqual((await audio_input()).source["bytes"], captured)

    async def test_starting_muted_silences_the_first_microphone_chunk(self) -> None:
        async with sidecar_runtime("--muted") as runtime:
            await asyncio.wait_for(runtime.input_received.wait(), timeout=1)
            self.assertEqual(runtime.captured_inputs[0].source["bytes"], bytes(320))

    async def test_narration_accepted_during_startup_waits_for_connection(self) -> None:
        async with sidecar_runtime() as runtime:
            await asyncio.wait_for(runtime.input_received.wait(), timeout=1)
            await runtime.controls.put({"type": "narrate", "text": "The task finished."})
            for _ in range(3):
                await asyncio.sleep(0)
            self.assertEqual(runtime.narrations, [])

            runtime.allow_connection.set()
            await asyncio.wait_for(runtime.narration_sent.wait(), timeout=1)
            self.assertEqual(len(runtime.narrations), 1)
            self.assertIn("The task finished.", runtime.narrations[0])


class VoiceStartupTests(unittest.TestCase):
    def test_preflight_reports_missing_credentials_and_devices(self) -> None:
        for credentials, devices, message in (
            (None, [], "AWS credentials were not found"),
            (object(), [{"max_input_channels": 0, "max_output_channels": 1}], "No microphone input device"),
            (object(), [{"max_input_channels": 1, "max_output_channels": 0}], "No speaker output device"),
        ):
            with (
                self.subTest(message=message),
                patch.object(sys, "argv", ["sidecar.py", "--provider", "bedrock", *ARGUMENTS]),
                patch.object(sidecar.boto3, "Session") as session,
                patch.object(sidecar, "audio_devices", return_value=devices),
                patch.object(sidecar, "emit") as emit,
            ):
                session.return_value.get_credentials.return_value = credentials
                session.return_value.region_name = "us-east-1"
                self.assertEqual(sidecar.main(), 1)
                self.assertEqual(emit.call_args.args, ("fatal_error",))
                self.assertEqual(emit.call_args.kwargs["code"], "VoiceProblem")
                self.assertIn(message, emit.call_args.kwargs["message"])

    def test_uses_the_region_of_the_cli_before_that_of_the_profile(self) -> None:
        args = SimpleNamespace(provider="bedrock")
        with (
            patch.dict(os.environ, {"AWS_REGION": "us-west-2"}),
            patch.object(sidecar.boto3, "Session", return_value=MagicMock(region_name="eu-west-3")),
            patch.object(sidecar, "audio_devices", return_value=[{"max_input_channels": 1, "max_output_channels": 1}]),
        ):
            sidecar.preflight(args)
        self.assertEqual(args.region, "us-west-2")

    def test_preflight_never_prints_a_malformed_key(self) -> None:
        with (
            patch.object(sys, "argv", ["sidecar.py", "--provider", "openai", *ARGUMENTS]),
            patch.dict(os.environ, {"OPENAI_API_KEY": "secret\u2026tail"}),
            patch.object(sidecar, "audio_devices", return_value=[{"max_input_channels": 1, "max_output_channels": 1}]),
            patch.object(sidecar, "run_voice") as run,
            patch.object(sidecar, "emit") as emit,
        ):
            self.assertEqual(sidecar.main(), 1)
        run.assert_not_called()
        self.assertIn("OPENAI_API_KEY contains invalid characters", emit.call_args.kwargs["message"])
        self.assertNotIn("secret", str(emit.call_args_list))

    def test_selected_device_open_failures_reach_the_parent(self) -> None:
        async def receive(_model: Any):
            yield sidecar.BidiConnectionStartEvent("connection", "model")
            await asyncio.Event().wait()

        for direction, message in (
            ("input", sidecar.MICROPHONE_UNAVAILABLE),
            ("output", sidecar.SPEAKER_UNAVAILABLE),
        ):
            detail = f"PortAudioError: {direction} device is unavailable"
            Stream = failing_stream(direction)
            with (
                self.subTest(direction=direction),
                patch.object(
                    sys,
                    "argv",
                    ["sidecar.py", "--provider", "bedrock", *ARGUMENTS],
                ),
                patch.object(sidecar, "preflight", side_effect=lambda args: setattr(args, "region", "us-east-1")),
                patch.object(sidecar.RoutedNovaSonicModel, "start", new=AsyncMock()),
                patch.object(sidecar.RoutedNovaSonicModel, "receive", new=receive),
                patch.object(sidecar.RoutedNovaSonicModel, "stop", new=AsyncMock()),
                patch.object(sidecar.sounddevice, "RawInputStream", Stream if direction == "input" else DeviceStream),
                patch.object(sidecar.sounddevice, "RawOutputStream", Stream if direction == "output" else DeviceStream),
                patch.object(sidecar.sounddevice, "_initialize") as initialize,
                patch.object(sidecar.sounddevice, "_terminate") as terminate,
                patch.object(
                    sidecar,
                    "SidecarControl",
                    return_value=SimpleNamespace(start=AsyncMock(), next=asyncio.Event().wait),
                ),
                patch.object(sidecar, "emit") as emit,
            ):
                self.assertEqual(sidecar.main(), 1)
                emit.assert_any_call("fatal_error", code="PortAudioError", message=message, detail=detail)
                self.assertEqual(initialize.call_count, terminate.call_count)


class DeviceStream:
    """A sounddevice stream whose device is this test."""

    opened: ClassVar[list["DeviceStream"]] = []

    def __init__(self, **options: Any) -> None:
        self.options = options
        self.state = "opened"
        self.opened.append(self)

    def start(self) -> None:
        self.state = "started"

    def close(self) -> None:
        self.state = "closed"


def failing_stream(direction: str) -> Any:
    def fail(**_: Any) -> None:
        raise sidecar.sounddevice.PortAudioError(f"{direction} device is unavailable")

    return fail


def audio_agent() -> Any:
    config = {"channels": 1, "format": "pcm"}
    audio = {"input": {**config, "sample_rate": 16000}, "output": {**config, "sample_rate": 24000}}
    return SimpleNamespace(model=SimpleNamespace(get_audio_config=lambda: audio))


def reply(audio: bytes) -> Any:
    return sidecar.BidiAudioDeltaEvent(
        content_id="reply",
        audio=base64.b64encode(audio).decode(),
        format="pcm",
        sample_rate=24000,
        channels=1,
    )


class VoiceDeviceTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        DeviceStream.opened = []
        self.processor = MagicMock()
        for name in ("RawInputStream", "RawOutputStream"):
            self.replace(name, DeviceStream)
        for name in ("_initialize", "_terminate"):
            self.replace(name)

    def replace(self, name: str, *value: Any) -> None:
        patcher = patch.object(sidecar.sounddevice, name, *value)
        self.addCleanup(patcher.stop)
        patcher.start()

    def play(self, size: int = 480) -> bytes:
        output = bytearray(b"\xff" * size)
        DeviceStream.opened[-1].options["callback"](memoryview(output), size // 2, None, None)
        return bytes(output)

    async def test_plays_replies_in_order_and_stops_at_an_interruption(self) -> None:
        speaker = sidecar.Speaker(self.processor)
        await speaker.start(audio_agent())
        await speaker(reply(b"\1\0" * 200))
        await speaker(reply(b"\2\0" * 100))
        self.assertEqual(self.play(), b"\1\0" * 200 + b"\2\0" * 40)
        self.assertEqual(self.play(), b"\2\0" * 60 + b"\0" * 360)

        await speaker(reply(b"\3\0" * 2400))
        await speaker(sidecar.BidiBargeInEvent())
        self.assertEqual(self.play(), b"\0" * 480)

    async def test_removes_what_the_speaker_played_from_the_microphone(self) -> None:
        self.processor.process.side_effect = lambda heard: heard[::-1]
        microphone = sidecar.Microphone(self.processor)
        await microphone.start(audio_agent())
        self.processor.start.assert_called_once_with(input_rate=16000, output_rate=24000, num_channels=1)
        DeviceStream.opened[-1].options["callback"](memoryview(b"\5\0" * 160), 160, None, None)
        self.assertEqual((await microphone()).source["bytes"], b"\0\5" * 160)

    async def test_reports_a_microphone_that_macos_refuses(self) -> None:
        # Its processing turns digital silence into sound.
        self.processor.process.return_value = b"\1\0" * 160
        microphone = sidecar.Microphone(self.processor)
        await microphone.start(audio_agent())
        with (
            patch.object(sidecar, "SILENT_MICROPHONE_SECONDS", 0),
            patch.object(sidecar, "microphone_denied", side_effect=[False, True]),
            patch.object(sidecar, "emit"),
        ):
            for _ in range(2):
                DeviceStream.opened[-1].options["callback"](bytes(320))
            await microphone()
            with self.assertRaisesRegex(sidecar.VoiceProblem, "not allowed to use the microphone"):
                await microphone()


class VoiceFailureTests(unittest.IsolatedAsyncioTestCase):
    async def test_nova_is_connected_only_once_it_answers(self) -> None:
        connected = sidecar.BidiConnectionStartEvent("connection", "model")
        answer = sidecar.BidiResponseStartEvent("response")

        async def receive(_model: Any):
            yield connected
            if answers:
                yield answer
                return
            await asyncio.Event().wait()

        with (
            patch.object(sidecar.BedrockNovaSonicModel, "receive", new=receive),
            patch.object(sidecar, "NOVA_ANSWER_TIMEOUT_S", 0.05),
        ):
            model = sidecar.RoutedNovaSonicModel(model_id="model", region="eu-west-3")
            for answers, error, expected in (
                (False, sidecar.VoiceProblem, []),
                (True, ConnectionError, [connected, answer]),
            ):
                with self.subTest(answers=answers):
                    events = []
                    with self.assertRaises(error):
                        async for event in model.receive():
                            events.append(event)
                    self.assertEqual(events, expected)

    async def test_reports_a_connection_that_stops_taking_audio(self) -> None:
        async def blocked(*_: Any) -> None:
            await asyncio.Event().wait()

        audio = sidecar.AudioDelta(format="pcm", source={"bytes": bytes(320)})
        with patch.object(sidecar, "SEND_TIMEOUT_S", 0.01):
            with patch.object(sidecar.OpenAIRealtimeModel, "send", new=blocked):
                model, _ = model_and_socket()
                with self.assertRaisesRegex(ConnectionError, "stopped taking"):
                    await asyncio.wait_for(model.send(audio), timeout=1)

    async def test_closes_a_nova_connection_whose_network_is_gone(self) -> None:
        async def blocked(*_: Any) -> None:
            await asyncio.Event().wait()

        model = sidecar.RoutedNovaSonicModel(model_id="model", region="us-east-1")
        with (
            patch.object(sidecar.BedrockNovaSonicModel, "stop", new=blocked),
            patch.object(sidecar, "NOVA_STOP_TIMEOUT_S", 0.01),
        ):
            await asyncio.wait_for(model.stop(), timeout=1)

    def test_goes_on_after_openai_cannot_transcribe_the_user(self) -> None:
        model, _ = model_and_socket()
        event = {"type": "conversation.item.input_audio_transcription.failed", "error": {"message": "unclear"}}
        self.assertIsNone(model._convert_openai_event(event, model._session_state))

    async def test_reads_the_text_of_the_cli_in_any_locale(self) -> None:
        command = {"type": "narrate", "text": "Fixed the \u201cparser\u201d."}
        line = json.dumps(command, ensure_ascii=False).encode()
        control = sidecar.SidecarControl()
        with patch.object(sys, "stdin", io.TextIOWrapper(io.BytesIO(line), encoding="cp1252")):
            await control.start()
            self.assertEqual(await asyncio.wait_for(control.next(), timeout=1), command)
            self.assertEqual(await asyncio.wait_for(control.next(), timeout=1), {"type": "stop"})

    def test_reports_responses_that_openai_refuses(self) -> None:
        model, _ = model_and_socket()
        refused = {"status": "failed", "status_details": {"error": {"code": "insufficient_quota"}}}
        with self.assertRaisesRegex(RuntimeError, "insufficient_quota"):
            model._convert_openai_event({"type": "response.done", "response": refused})

    async def test_reconnects_with_the_conversation_after_a_dropped_connection(self) -> None:
        # The first attempt to connect again fails too.
        with patch.object(sidecar, "RECONNECT_DELAYS_S", (0.01, 0.01)), self.assertLogs(level="WARNING"):
            async with gemini_session(fail_second=True) as run:
                first = run.connections[0]
                first.push(serverContent={"inputTranscription": {"text": "My name is Ada"}})
                first.push(serverContent=spoken(outputTranscription={"text": "Hello Ada."}))
                first.push(serverContent={"turnComplete": True})
                await run.wait_event("speech_output_complete")
                first.incoming.put_nowait(ConnectionError("network changed"))
                await run.wait_event("connection_restart", reason="dropped")
                await run.controls.put({"type": "narrate", "text": "All tests passed."})
                async with asyncio.timeout(2):
                    while len(run.connections) < 3 or not run.connections[2].sent:
                        await asyncio.sleep(0.005)
                restored = run.connections[2]
                self.assertIn("Hello Ada.", restored.setup["systemInstruction"]["parts"][0]["text"])
                await restored.wait_sent("realtime_input")
                self.assertIn("All tests passed.", str(await restored.wait_sent("client_content")))

    async def test_repeats_an_update_whose_connection_was_lost_while_it_was_sent(self) -> None:
        agent = MagicMock(send=AsyncMock(side_effect=[ConnectionError("network changed"), None]))
        output = MagicMock(wait_until_idle=AsyncMock())
        conversation = sidecar.VoiceConversation(lambda _: agent, "openai", MagicMock(), output, MagicMock())
        await conversation.narrate("All tests passed.")
        self.assertEqual(agent.send.await_count, 2)

    async def test_gives_up_when_every_connection_drops_at_once(self) -> None:
        with (
            patch.object(sidecar, "RECONNECT_DELAYS_S", (0.01, 0.01)),
            self.assertLogs(level="WARNING"),
            self.assertRaisesRegex(ConnectionError, "dropped again"),
        ):
            async with gemini_session() as run:
                for connection_count in range(1, 10):
                    async with asyncio.timeout(2):
                        while len(run.connections) < connection_count:
                            await run.wait_event("connection_start")
                            await asyncio.sleep(0.005)
                    self.assertLess(connection_count, 4)
                    run.connections[-1].incoming.put_nowait(ConnectionError("dropped again"))


class VoiceProcessTests(unittest.TestCase):
    def test_reports_a_missing_portaudio_library(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, "sounddevice.py").write_text(
                "import sys\nsys.platform = 'linux'\nraise OSError('PortAudio library not found')"
            )
            result = subprocess.run(
                [sys.executable, str(SIDECAR_PATH), "--provider", "openai", *ARGUMENTS],
                env={**os.environ, "PYTHONPATH": directory},
                capture_output=True,
                text=True,
                timeout=60,
            )
        starting, failure = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual((result.returncode, starting), (1, {"type": "starting"}))
        self.assertEqual(failure["code"], "PortAudioMissing")


if __name__ == "__main__":
    unittest.main()
