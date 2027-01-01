import asyncio
import base64
import itertools
import logging
from unittest.mock import AsyncMock, MagicMock, call

import pytest
import pytest_asyncio
from google.genai import types as genai_types

import strands.bidi.agent.loop as loop_module
import strands.bidi.models.google as google_live
from strands.bidi.agent import BidiAgent
from strands.bidi.models import AudioCapable, ConnectionTimeoutError, Restartable
from strands.bidi.types import (
    AudioDelta,
    BidiAudioDeltaEvent,
    BidiAudioStartEvent,
    BidiAudioStopEvent,
    BidiBargeInEvent,
    BidiConnectionStartEvent,
    BidiConnectionWarningEvent,
    BidiMessage,
    BidiReasoningDeltaEvent,
    BidiReasoningStartEvent,
    BidiReasoningStopEvent,
    BidiResponseStartEvent,
    BidiResponseStopEvent,
    BidiTextDeltaEvent,
    BidiTextStartEvent,
    BidiTextStopEvent,
    BidiToolUseBlocksEvent,
    BidiTranscriptDeltaEvent,
    BidiTranscriptStartEvent,
    BidiTranscriptStopEvent,
    BidiUsageEvent,
)
from strands.types.content import TextBlock
from strands.types.media import AudioBlock, ImageBlock
from strands.types.tools import ToolResultBlock

DEFAULT_SESSION = {
    "response_modalities": ["AUDIO"],
    "input_audio_transcription": {},
    "output_audio_transcription": {},
    "context_window_compression": {"sliding_window": {}},
    "session_resumption": {"handle": None},
}

MARKER = {"usage_metadata": {"total_token_count": -1}}
MARKER_EVENT = BidiUsageEvent(input_tokens=0, output_tokens=0, total_tokens=-1)

ACTIVITY_START = {"voice_activity": {"voice_activity_type": "ACTIVITY_START"}}
ACTIVITY_END = {"voice_activity": {"voice_activity_type": "ACTIVITY_END"}}
TURN_COMPLETE = {"server_content": {"turn_complete": True}}
HISTORY = [
    {"role": "user", "content": [{"text": "What is 2 + 2?"}]},
    {"role": "assistant", "content": [{"toolUse": {"toolUseId": "c1", "name": "calculator", "input": {}}}]},
    {"role": "user", "content": [{"toolResult": {"toolUseId": "c1", "status": "success", "content": []}}]},
    {"role": "assistant", "content": [{"text": "It is "}, {"text": "4."}]},
]
HISTORY_TURNS = [
    genai_types.Content(role="user", parts=[genai_types.Part(text="What is 2 + 2?")]),
    genai_types.Content(role="model", parts=[genai_types.Part(text="It is "), genai_types.Part(text="4.")]),
]


def content(**server_content):
    return {"server_content": server_content}


def model_turn(*parts):
    return content(model_turn={"parts": list(parts)})


def audio(data=b"\x01\x02"):
    return model_turn({"inline_data": {"data": data, "mime_type": "audio/pcm;rate=24000"}})


def tool_call(*call_ids, args=None):
    calls = [{"id": call_id, "name": f"tool_{call_id}", "args": args} for call_id in call_ids]
    return {"tool_call": {"function_calls": calls}}


def resumption(handle, resumable=True):
    return {"session_resumption_update": {"new_handle": handle, "resumable": resumable}}


def tool_result(call_id, result=None):
    return ToolResultBlock(call_id, "success", result if result is not None else [{"text": call_id}])


def push(session, *messages):
    for message in messages:
        session.inbox.put_nowait(genai_types.LiveServerMessage.model_validate(message))


async def drain(receiver, session, *messages):
    """Push messages and return what the receiver emits after handling all of them."""
    push(session, *messages, MARKER)
    tru_events = []
    while (event := await asyncio.wait_for(anext(receiver), timeout=1)) != MARKER_EVENT:
        tru_events.append(event)

    return tru_events


def new_session():
    """A session whose receive() ends at each turn boundary, like the SDK's."""
    session = AsyncMock()
    session.inbox = asyncio.Queue()

    async def receive():
        while True:
            message = await session.inbox.get()
            yield message
            if message.server_content and message.server_content.turn_complete:
                return

    session.receive = receive
    return session


@pytest.fixture(autouse=True)
def ids(monkeypatch):
    identifiers = itertools.count(1)
    monkeypatch.setattr(google_live, "uuid4", lambda: f"id-{next(identifiers)}")


@pytest.fixture
def client(monkeypatch):
    """A client whose connect() opens a new session each call, or fails with the next queued error."""
    client = MagicMock(vertexai=False)
    client.sessions = []
    client.contexts = []
    client.errors = []

    def connect(**_):
        session = new_session()
        context = MagicMock()
        context.__aenter__ = AsyncMock(side_effect=client.errors.pop(0) if client.errors else None)
        context.__aenter__.return_value = session
        context.__aexit__ = AsyncMock(return_value=None)
        client.sessions.append(session)
        client.contexts.append(context)
        return context

    client.aio.live.connect.side_effect = connect
    monkeypatch.setattr(google_live.genai, "Client", MagicMock(return_value=client))
    return client


@pytest.fixture
def model(client):
    return google_live.GoogleGeminiLiveModel(model_id="gemini-live", client_args={"api_key": "key"})


@pytest_asyncio.fixture
async def started_model(model):
    await model.start()
    yield model
    await model.stop()


@pytest.fixture
def session(client, started_model):
    return client.sessions[-1]


@pytest_asyncio.fixture
async def receiver(started_model):
    receiver = started_model.receive()
    await anext(receiver)
    yield receiver
    await receiver.aclose()


@pytest.fixture
def tool_spec():
    return {
        "name": "calculator",
        "description": "Calculate an expression",
        "inputSchema": {"json": {"type": "object", "properties": {"x": {"type": "number"}}, "required": ["x"]}},
    }


def test__init__(model, client):
    assert isinstance(model, AudioCapable)
    assert isinstance(model, Restartable)
    google_live.genai.Client.assert_called_once_with(api_key="key")
    assert model.client_args == {"api_key": "key"}
    client.aio.live.connect.assert_not_called()

    tru_config = model.get_config()
    exp_config = {"model_id": "gemini-live", "params": {}, "connection": {"restart_after_s": 540}}
    assert tru_config == exp_config
    assert model.get_config() is tru_config

    tru_audio_config = model.get_audio_config()
    exp_audio_config = {
        "input": {"format": "pcm", "sample_rate": 16000, "channels": 1},
        "output": {"format": "pcm", "sample_rate": 24000, "channels": 1},
    }
    assert tru_audio_config == exp_audio_config


def test__init__options(client):
    params = {"temperature": 0.5}
    model = google_live.GoogleGeminiLiveModel(
        model_id="gemini-live",
        audio={"input": {"sample_rate": 24000}},
        params=params,
        connection={"restart_after_s": 60},
    )
    params["temperature"] = 1.0

    tru_config = model.get_config()
    exp_config = {"model_id": "gemini-live", "params": {"temperature": 0.5}, "connection": {"restart_after_s": 60}}
    assert tru_config == exp_config
    assert model.get_audio_config()["input"] == {"format": "pcm", "sample_rate": 24000, "channels": 1}


@pytest.mark.parametrize(
    ("audio", "invalid_key"),
    [
        ({"inputs": {"sample_rate": 16000}}, "inputs"),
        ({"input": {"sample_rate": 16000, "channels": 2}}, "channels"),
    ],
)
def test__init__warns_on_unknown_audio_keys(client, audio, invalid_key):
    with pytest.warns(UserWarning, match=invalid_key):
        google_live.GoogleGeminiLiveModel(model_id="gemini-live", audio=audio)


@pytest.mark.parametrize(
    ("model_config", "exp_error", "exp_message"),
    [
        ({"model_id": ""}, ValueError, "model_id"),
        ({}, ValueError, "model_id"),
        ({"model_id": "gemini-live", "audio": {"input": {}}}, KeyError, "sample_rate"),
        ({"model_id": "gemini-live", "audio": {"input": {"sample_rate": 0}}}, ValueError, "positive"),
        ({"model_id": "gemini-live", "audio": {"input": {"sample_rate": -1}}}, ValueError, "positive"),
    ],
)
def test__init__rejects_invalid_config(client, model_config, exp_error, exp_message):
    with pytest.raises(exp_error, match=exp_message):
        google_live.GoogleGeminiLiveModel(**model_config)


def test_update_config(model):
    model.update_config(params={"temperature": 0.2}, connection={"auto_restart": False})
    with pytest.raises(ValueError, match="model_id"):
        model.update_config(model_id="")

    tru_config = model.get_config()
    exp_config = {"model_id": "gemini-live", "params": {"temperature": 0.2}, "connection": {"auto_restart": False}}
    assert tru_config == exp_config


@pytest.mark.asyncio
async def test_start(started_model, client, session):
    tru_connect = client.aio.live.connect.call_args
    exp_connect = call(model="gemini-live", config=DEFAULT_SESSION)
    assert tru_connect == exp_connect
    assert session.mock_calls == []


@pytest.mark.asyncio
async def test_start_applies_params_last(client, tool_spec):
    model = google_live.GoogleGeminiLiveModel(
        model_id="gemini-live",
        voice="Puck",
        params={
            "response_modalities": ["TEXT"],
            "system_instruction": "From params",
            "speech_config": {"language_code": "en-US"},
            "session_resumption": {"transparent": True},
        },
    )
    await model.start(system_prompt="Be brief", tools=[tool_spec])

    exp_tool = genai_types.Tool(
        function_declarations=[
            genai_types.FunctionDeclaration(
                name="calculator",
                description="Calculate an expression",
                parameters_json_schema=tool_spec["inputSchema"]["json"],
            )
        ]
    )
    exp_config = {
        **DEFAULT_SESSION,
        "response_modalities": ["TEXT"],
        "session_resumption": {"handle": None, "transparent": True},
        "system_instruction": "From params",
        "tools": [exp_tool],
        "speech_config": {"voice_config": {"prebuilt_voice_config": {"voice_name": "Puck"}}, "language_code": "en-US"},
    }
    assert client.aio.live.connect.call_args.kwargs["config"] == exp_config
    await model.stop()


# JSON Schema keywords reach Gemini Live unchanged. Regression test for #7657.
@pytest.mark.asyncio
async def test_start_keeps_json_schema_keywords(model, client, tool_spec):
    schema = {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "type": "object",
        "properties": {
            "address": {"$ref": "#/$defs/Address"},
            "mode": {"type": "string", "const": "fast"},
            "level": {"type": "integer", "enum": [1, 2]},
        },
        "$defs": {"Address": {"type": "object", "properties": {"city": {"type": "string"}}}},
    }
    await model.start(tools=[{**tool_spec, "inputSchema": {"json": schema}}])

    tru_declaration = client.aio.live.connect.call_args.kwargs["config"]["tools"][0].function_declarations[0]
    exp_declaration = genai_types.FunctionDeclaration(
        name="calculator", description="Calculate an expression", parameters_json_schema=schema
    )
    assert tru_declaration == exp_declaration
    await model.stop()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "model_id", ["gemini-2.5-flash-native-audio-preview-12-2025", "gemini-live-2.5-flash-native-audio"]
)
async def test_start_sends_structured_parameters_to_gemini_2_5(client, tool_spec, model_id):
    model = google_live.GoogleGeminiLiveModel(model_id=model_id)
    await model.start(tools=[tool_spec])

    tru_declaration = client.aio.live.connect.call_args.kwargs["config"]["tools"][0].function_declarations[0]
    exp_declaration = genai_types.FunctionDeclaration(
        name="calculator",
        description="Calculate an expression",
        parameters=genai_types.Schema(
            type="OBJECT", properties={"x": genai_types.Schema(type="NUMBER")}, required=["x"]
        ),
    )
    assert tru_declaration == exp_declaration
    await model.stop()


@pytest.mark.asyncio
@pytest.mark.parametrize("vertexai", [False, True])
async def test_start_replays_text_history(model, client, vertexai):
    client.vertexai = vertexai
    await model.start(messages=HISTORY)

    exp_history_config = {} if vertexai else {"history_config": {"initial_history_in_client_content": True}}
    assert client.aio.live.connect.call_args.kwargs["config"] == {**DEFAULT_SESSION, **exp_history_config}
    assert client.sessions[0].mock_calls == [call.send_client_content(turns=HISTORY_TURNS, turn_complete=True)]
    await model.stop()


@pytest.mark.asyncio
async def test_start_skips_history_without_text(model, client):
    await model.start(messages=HISTORY[1:3])

    assert client.aio.live.connect.call_args.kwargs["config"] == DEFAULT_SESSION
    assert client.sessions[0].mock_calls == []
    await model.stop()


@pytest.mark.asyncio
async def test_start_resumes_session_without_history(model, client):
    await model.start(messages=HISTORY, live_session_handle="handle")

    exp_config = {**DEFAULT_SESSION, "session_resumption": {"handle": "handle"}}
    assert client.aio.live.connect.call_args.kwargs["config"] == exp_config
    assert client.sessions[0].mock_calls == []
    await model.stop()


@pytest.mark.asyncio
async def test_start_raises_when_already_started(started_model):
    with pytest.raises(RuntimeError, match="already started"):
        await started_model.start()


@pytest.mark.asyncio
async def test_start_failure_leaves_model_stopped(model, client):
    client.errors.append(ConnectionError("refused"))
    with pytest.raises(ConnectionError, match="refused"):
        await model.start()

    with pytest.raises(RuntimeError, match="not started"):
        await model.send(BidiMessage([TextBlock("hello")]))

    await model.start()
    await model.stop()
    client.contexts[0].__aexit__.assert_not_called()
    client.contexts[1].__aexit__.assert_awaited_once()


@pytest.mark.asyncio
async def test_start_failure_closes_connection(model, client):
    connect = client.aio.live.connect.side_effect

    def connect_failing_history(**kwargs):
        context = connect(**kwargs)
        context.__aenter__.return_value.send_client_content.side_effect = ConnectionError("closed")
        return context

    client.aio.live.connect.side_effect = connect_failing_history
    with pytest.raises(ConnectionError, match="closed"):
        await model.start(messages=[{"role": "user", "content": [{"text": "Earlier"}]}])

    client.contexts[0].__aexit__.assert_awaited_once()
    client.aio.live.connect.side_effect = connect
    await model.start()
    await model.stop()


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["send", "receive"])
async def test_methods_require_start(model, method):
    with pytest.raises(RuntimeError, match="not started"):
        if method == "send":
            await model.send(BidiMessage([TextBlock("hello")]))
        else:
            await anext(model.receive())


@pytest.mark.asyncio
async def test_receive_starts_with_connection_event(started_model):
    receiver = started_model.receive()
    assert await anext(receiver) == BidiConnectionStartEvent(connection_id="id-1", model="gemini-live")
    await receiver.aclose()


@pytest.mark.asyncio
async def test_receive_continues_after_turn_complete(receiver, session):
    first = await drain(receiver, session, content(output_transcription={"text": "One"}), TURN_COMPLETE)
    second = await drain(receiver, session, content(output_transcription={"text": "Two"}), TURN_COMPLETE)

    assert first[-1] == BidiResponseStopEvent("id-2")
    assert second == [
        BidiResponseStartEvent("id-4"),
        BidiTranscriptStartEvent("assistant", "id-5"),
        BidiTranscriptDeltaEvent("Two", "assistant", "id-5"),
        BidiTranscriptStopEvent("assistant", "id-5"),
        BidiResponseStopEvent("id-4"),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("updates", "exp_handle"),
    [
        ([resumption("h1"), resumption("h2")], "h2"),
        ([resumption("h1"), resumption("h2", resumable=False)], "h1"),
        ([resumption("h1"), resumption(None)], "h1"),
        ([], None),
    ],
)
async def test_receive_raises_on_go_away(receiver, session, updates, exp_handle):
    push(session, *updates, {"go_away": {"time_left": "10s"}})
    with pytest.raises(ConnectionTimeoutError, match="10s") as error:
        await anext(receiver)

    assert error.value.restart_config == {"live_session_handle": exp_handle}


@pytest.mark.asyncio
async def test_receive_ignores_empty_content(receiver, session):
    tru_events = await drain(
        receiver,
        session,
        {},
        content(input_transcription={"text": ""}),
        content(input_transcription={"finished": True}),
        ACTIVITY_END,
    )
    assert tru_events == []


@pytest.mark.asyncio
@pytest.mark.parametrize("stop", ["generation_complete", "interrupted", "turn_complete"])
async def test_receive_audio(receiver, session, stop):
    tru_audio_events = await drain(receiver, session, audio(b"\x01"), audio(b"\x02"), content(**{stop: True}))
    tru_turn_events = await drain(receiver, session, TURN_COMPLETE)

    audio_format = {"format": "pcm", "sample_rate": 24000, "channels": 1}
    exp_audio_events = [
        BidiResponseStartEvent("id-2"),
        BidiAudioStartEvent("id-3"),
        BidiAudioDeltaEvent(audio=base64.b64encode(b"\x01").decode(), content_id="id-3", **audio_format),
        BidiAudioDeltaEvent(audio=base64.b64encode(b"\x02").decode(), content_id="id-3", **audio_format),
        *([BidiBargeInEvent()] if stop == "interrupted" else []),
        BidiAudioStopEvent("id-3"),
        *([BidiResponseStopEvent("id-2")] if stop == "turn_complete" else []),
    ]
    assert tru_audio_events == exp_audio_events
    assert tru_turn_events == ([] if stop == "turn_complete" else [BidiResponseStopEvent("id-2")])


@pytest.mark.asyncio
async def test_receive_text_and_reasoning(receiver, session):
    tru_events = await drain(
        receiver,
        session,
        model_turn({"text": "Think", "thought": True}, {"text": "ing", "thought": True}),
        model_turn({"text": ""}, {"text": "Answer"}),
        model_turn({"text": "Again", "thought": True}),
        TURN_COMPLETE,
        model_turn({"text": "Next", "thought": True}),
    )

    exp_events = [
        BidiResponseStartEvent("id-2"),
        BidiReasoningStartEvent("id-3"),
        BidiReasoningDeltaEvent("Think", "id-3"),
        BidiReasoningDeltaEvent("ing", "id-3"),
        BidiReasoningStopEvent("id-3"),
        BidiTextStartEvent("id-4"),
        BidiTextDeltaEvent("Answer", "id-4"),
        BidiTextStopEvent("id-4"),
        BidiReasoningStartEvent("id-5"),
        BidiReasoningDeltaEvent("Again", "id-5"),
        BidiReasoningStopEvent("id-5"),
        BidiResponseStopEvent("id-2"),
        BidiResponseStartEvent("id-6"),
        BidiReasoningStartEvent("id-7"),
        BidiReasoningDeltaEvent("Next", "id-7"),
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
async def test_receive_output_transcript(receiver, session):
    tru_events = await drain(
        receiver,
        session,
        content(output_transcription={"text": ""}),
        content(output_transcription={"text": "Hello"}),
        content(output_transcription={"text": " there"}),
        TURN_COMPLETE,
    )

    exp_events = [
        BidiResponseStartEvent("id-2"),
        BidiTranscriptStartEvent("assistant", "id-3"),
        BidiTranscriptDeltaEvent("Hello", "assistant", "id-3"),
        BidiTranscriptDeltaEvent(" there", "assistant", "id-3"),
        BidiTranscriptStopEvent("assistant", "id-3"),
        BidiResponseStopEvent("id-2"),
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
async def test_receive_user_transcript(receiver, session):
    tru_events = await drain(
        receiver,
        session,
        ACTIVITY_START,
        content(input_transcription={"text": "Hello"}),
        content(input_transcription={"text": " there"}),
        content(input_transcription={"finished": True}),
        content(input_transcription={"text": "Next", "finished": True}),
        TURN_COMPLETE,
    )

    exp_events = [
        BidiTranscriptStartEvent("user", "id-2"),
        BidiTranscriptDeltaEvent("Hello", "user", "id-2"),
        BidiTranscriptDeltaEvent(" there", "user", "id-2"),
        BidiTranscriptStopEvent("user", "id-2"),
        BidiTranscriptStartEvent("user", "id-3"),
        BidiTranscriptDeltaEvent("Next", "user", "id-3"),
        BidiTranscriptStopEvent("user", "id-3"),
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
async def test_receive_voice_activity_opens_one_transcript_per_utterance(receiver, session):
    tru_events = await drain(
        receiver,
        session,
        content(input_transcription={"text": "Text first"}),
        ACTIVITY_START,
        ACTIVITY_END,
        ACTIVITY_START,
        content(input_transcription={"finished": True}),
        ACTIVITY_START,
        TURN_COMPLETE,
    )

    exp_events = [
        BidiTranscriptStartEvent("user", "id-2"),
        BidiTranscriptDeltaEvent("Text first", "user", "id-2"),
        BidiTranscriptStartEvent("user", "id-3"),
        BidiTranscriptStopEvent("user", "id-3"),
        BidiTranscriptStartEvent("user", "id-4"),
        BidiTranscriptStopEvent("user", "id-4"),
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
async def test_receive_opens_user_transcript_before_response(receiver, session):
    tru_events = await drain(
        receiver,
        session,
        {**ACTIVITY_START, **content(input_transcription={"text": "Hi"}, output_transcription={"text": "Hey"})},
        TURN_COMPLETE,
    )

    exp_events = [
        BidiTranscriptStartEvent("user", "id-2"),
        BidiResponseStartEvent("id-3"),
        BidiTranscriptDeltaEvent("Hi", "user", "id-2"),
        BidiTranscriptStartEvent("assistant", "id-4"),
        BidiTranscriptDeltaEvent("Hey", "assistant", "id-4"),
        BidiTranscriptStopEvent("user", "id-2"),
        BidiTranscriptStopEvent("assistant", "id-4"),
        BidiResponseStopEvent("id-3"),
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
@pytest.mark.parametrize(("interrupted", "finished"), [(False, False), (False, True), (True, False)])
async def test_receive_late_user_text_closes_with_response(receiver, session, interrupted, finished):
    tru_events = await drain(
        receiver,
        session,
        content(output_transcription={"text": "Answer"}),
        content(input_transcription={"text": "Question", "finished": finished}, interrupted=interrupted),
        TURN_COMPLETE,
    )

    user_stop = BidiTranscriptStopEvent("user", "id-4")
    exp_events = [
        BidiResponseStartEvent("id-2"),
        BidiTranscriptStartEvent("assistant", "id-3"),
        BidiTranscriptDeltaEvent("Answer", "assistant", "id-3"),
        BidiTranscriptStartEvent("user", "id-4"),
        *([BidiBargeInEvent()] if interrupted else []),
        BidiTranscriptDeltaEvent("Question", "user", "id-4"),
        *([user_stop] if finished else []),
        *([] if interrupted or finished else [user_stop]),
        BidiTranscriptStopEvent("assistant", "id-3"),
        BidiResponseStopEvent("id-2"),
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("before", "exp_closed"),
    [
        ([content(output_transcription={"text": "A"}), content(interrupted=True)], False),
        ([content(output_transcription={"text": "A"}), content(interrupted=True), TURN_COMPLETE, audio()], True),
    ],
)
async def test_receive_late_user_text_after_interruption(receiver, session, before, exp_closed):
    await drain(receiver, session, *before)
    late_start = (await drain(receiver, session, content(input_transcription={"text": "Late"})))[0]
    tru_events = await drain(receiver, session, TURN_COMPLETE)

    assert late_start.role == "user"
    assert (BidiTranscriptStopEvent("user", late_start.content_id) in tru_events) is exp_closed


@pytest.mark.asyncio
async def test_receive_barge_in_keeps_new_utterance_open(receiver, session):
    tru_events = await drain(
        receiver,
        session,
        ACTIVITY_START,
        content(input_transcription={"text": "First"}),
        content(output_transcription={"text": "Answer"}),
        ACTIVITY_END,
        ACTIVITY_START,
        content(input_transcription={"text": "Second"}, interrupted=True),
        content(input_transcription={"text": " late"}),
        TURN_COMPLETE,
        content(output_transcription={"text": "Next"}),
        TURN_COMPLETE,
    )

    exp_events = [
        BidiTranscriptStartEvent("user", "id-2"),
        BidiTranscriptDeltaEvent("First", "user", "id-2"),
        BidiResponseStartEvent("id-3"),
        BidiTranscriptStartEvent("assistant", "id-4"),
        BidiTranscriptDeltaEvent("Answer", "assistant", "id-4"),
        BidiTranscriptStartEvent("user", "id-5"),
        BidiBargeInEvent(),
        BidiTranscriptDeltaEvent("Second", "user", "id-5"),
        BidiTranscriptDeltaEvent(" late", "user", "id-5"),
        BidiTranscriptStopEvent("user", "id-2"),
        BidiTranscriptStopEvent("assistant", "id-4"),
        BidiResponseStopEvent("id-3"),
        BidiResponseStartEvent("id-6"),
        BidiTranscriptStartEvent("assistant", "id-7"),
        BidiTranscriptDeltaEvent("Next", "assistant", "id-7"),
        BidiTranscriptStopEvent("user", "id-5"),
        BidiTranscriptStopEvent("assistant", "id-7"),
        BidiResponseStopEvent("id-6"),
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
async def test_receive_tool_calls(receiver, session):
    tru_events = await drain(
        receiver, session, {"tool_call": {"function_calls": []}}, tool_call("c1", "c2", args={"x": 1}), tool_call("c3")
    )

    exp_events = [
        BidiResponseStartEvent("id-2"),
        BidiToolUseBlocksEvent(
            [
                {"toolUseId": "c1", "name": "tool_c1", "input": {"x": 1}},
                {"toolUseId": "c2", "name": "tool_c2", "input": {"x": 1}},
            ]
        ),
        BidiToolUseBlocksEvent([{"toolUseId": "c3", "name": "tool_c3", "input": {}}]),
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("usage", "exp_event"),
    [
        (
            {
                "prompt_token_count": 10,
                "response_token_count": 20,
                "total_token_count": 35,
                "cached_content_token_count": 3,
                "thoughts_token_count": 5,
                "prompt_tokens_details": [
                    {"modality": "TEXT", "token_count": 4},
                    {"modality": "AUDIO", "token_count": 6},
                    {"modality": "DOCUMENT", "token_count": 1},
                    {"modality": "IMAGE"},
                ],
                "response_tokens_details": [{"modality": "VIDEO", "token_count": 20}],
            },
            BidiUsageEvent(
                input_tokens=10,
                output_tokens=20,
                total_tokens=35,
                input_token_details={"text": 4, "audio": 6, "cache_read": 3},
                output_token_details={"video": 20, "reasoning": 5},
            ),
        ),
        ({"total_token_count": 7}, BidiUsageEvent(input_tokens=0, output_tokens=0, total_tokens=7)),
    ],
)
async def test_receive_usage(receiver, session, usage, exp_event):
    tru_events = await drain(
        receiver, session, {**content(output_transcription={"text": "Hi"}), "usage_metadata": usage}
    )
    assert tru_events[-1] == exp_event


@pytest.mark.asyncio
async def test_receive_stays_on_its_connection(started_model, client):
    receiver = started_model.receive()
    await anext(receiver)
    old_session = client.sessions[0]
    await drain(receiver, old_session, audio())
    await started_model.restart()

    new_receiver = started_model.receive()
    await anext(new_receiver)
    tru_new_events = await drain(new_receiver, client.sessions[1], audio())
    tru_old_events = await drain(receiver, old_session, TURN_COMPLETE)

    assert tru_new_events[:2] == [BidiResponseStartEvent("id-5"), BidiAudioStartEvent("id-6")]
    assert tru_old_events == [BidiAudioStopEvent("id-3"), BidiResponseStopEvent("id-2")]
    await receiver.aclose()
    await new_receiver.aclose()


@pytest.mark.asyncio
async def test_send_text_and_image(started_model, session):
    await started_model.send(BidiMessage([TextBlock("Look"), ImageBlock("jpeg", {"bytes": b"jpg"})]))

    exp_parts = [genai_types.Part(text="Look"), genai_types.Part.from_bytes(data=b"jpg", mime_type="image/jpeg")]
    exp_calls = [call.send_client_content(turns=genai_types.Content(role="user", parts=exp_parts), turn_complete=True)]
    assert session.mock_calls == exp_calls


@pytest.mark.asyncio
async def test_send_tool_results(started_model, receiver, session):
    await drain(receiver, session, tool_call("c1", "c2", "c3"))
    await started_model.send(
        BidiMessage(
            [
                tool_result("c1", [{"text": "one"}]),
                tool_result("c2", [{"json": {"x": 2}}]),
                tool_result("c3", [{"text": "a"}, {"json": {"b": 1}}]),
                TextBlock("And now?"),
            ]
        )
    )

    exp_responses = [
        genai_types.FunctionResponse(id="c1", name="tool_c1", response={"text": "one"}),
        genai_types.FunctionResponse(id="c2", name="tool_c2", response={"json": {"x": 2}}),
        genai_types.FunctionResponse(id="c3", name="tool_c3", response={"result": [{"text": "a"}, {"json": {"b": 1}}]}),
    ]
    exp_turn = genai_types.Content(role="user", parts=[genai_types.Part(text="And now?")])
    exp_calls = [
        call.send_tool_response(function_responses=exp_responses),
        call.send_client_content(turns=exp_turn, turn_complete=True),
    ]
    assert session.mock_calls == exp_calls

    with pytest.raises(KeyError, match="c1"):
        await started_model.send(BidiMessage([tool_result("c1")]))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("block", "exp_message"),
    [
        (ImageBlock("png", {}), "image source must contain bytes"),
        (AudioBlock("mp3", {"bytes": b"audio"}), "content not supported"),
        (
            tool_result("c1", [{"image": {"format": "png", "source": {"bytes": b"png"}}}]),
            "content_types=<\\['image'\\]>",
        ),
    ],
)
async def test_send_rejects_unsupported_content_before_sending(started_model, receiver, session, block, exp_message):
    await drain(receiver, session, tool_call("c1"))
    with pytest.raises(ValueError, match=exp_message):
        await started_model.send(BidiMessage([tool_result("c1"), TextBlock("hello"), block]))

    assert session.mock_calls == []


@pytest.mark.asyncio
async def test_send_audio(client):
    model = google_live.GoogleGeminiLiveModel(model_id="gemini-live", audio={"input": {"sample_rate": 24000}})
    await model.start()
    await model.send(AudioDelta("pcm", {"bytes": b"pcm"}))
    with pytest.raises(ValueError, match="audio source must contain bytes"):
        await model.send(AudioDelta("pcm", {}))

    exp_audio = genai_types.Blob(data=b"pcm", mime_type="audio/pcm;rate=24000")
    assert client.sessions[0].mock_calls == [call.send_realtime_input(audio=exp_audio)]
    await model.stop()


@pytest.mark.asyncio
async def test_send_rejects_unknown_content(started_model):
    with pytest.raises(ValueError, match="content not supported"):
        await started_model.send(TextBlock("hello"))


@pytest.mark.asyncio
async def test_stop(model, client):
    await model.stop()
    await model.start()
    await model.stop()
    await model.stop()

    client.contexts[0].__aexit__.assert_awaited_once_with(None, None, None)
    with pytest.raises(RuntimeError, match="not started"):
        await model.send(BidiMessage([TextBlock("hello")]))


@pytest.mark.asyncio
async def test_stop_clears_connection_when_close_fails(started_model, client):
    client.contexts[0].__aexit__.side_effect = ConnectionError("already closed")
    with pytest.raises(RuntimeError, match="already closed"):
        await started_model.stop()

    await started_model.start()
    assert len(client.sessions) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("restart_kwargs", "exp_handle"),
    [({}, "tracked"), ({"live_session_handle": "explicit"}, "explicit")],
)
async def test_restart_resumes_session(started_model, receiver, client, session, caplog, restart_kwargs, exp_handle):
    await drain(receiver, session, resumption("tracked"), tool_call("c1"))
    with caplog.at_level(logging.WARNING):
        await started_model.restart("Be brief", None, HISTORY, **restart_kwargs)
    await started_model.send(BidiMessage([tool_result("c1")]))

    assert "resume failed" not in caplog.text

    exp_config = {**DEFAULT_SESSION, "session_resumption": {"handle": exp_handle}, "system_instruction": "Be brief"}
    assert client.aio.live.connect.call_args.kwargs["config"] == exp_config
    client.contexts[0].__aexit__.assert_awaited_once()

    exp_response = genai_types.FunctionResponse(id="c1", name="tool_c1", response={"text": "c1"})
    assert client.sessions[1].mock_calls == [call.send_tool_response(function_responses=[exp_response])]


@pytest.mark.asyncio
async def test_restart_without_handle_replays_history(started_model, client):
    await started_model.restart(messages=HISTORY)

    exp_config = {**DEFAULT_SESSION, "history_config": {"initial_history_in_client_content": True}}
    assert client.aio.live.connect.call_args.kwargs["config"] == exp_config
    assert client.sessions[1].mock_calls == [call.send_client_content(turns=HISTORY_TURNS, turn_complete=True)]


@pytest.mark.asyncio
async def test_restart_starts_new_session_when_resume_fails(started_model, receiver, client, session, caplog):
    await drain(receiver, session, resumption("expired"), tool_call("c1"))
    client.errors.append(ConnectionError("invalid handle"))
    with caplog.at_level(logging.WARNING):
        await started_model.restart(messages=HISTORY)
    await started_model.send(BidiMessage([tool_result("c1")]))
    await started_model.restart()

    tru_handles = [
        entry.kwargs["config"]["session_resumption"]["handle"] for entry in client.aio.live.connect.mock_calls
    ]
    assert tru_handles == [None, "expired", None, None]
    assert "invalid handle" in caplog.text
    assert client.sessions[2].mock_calls == [
        call.send_client_content(turns=HISTORY_TURNS, turn_complete=True),
        call.send_tool_response(
            function_responses=[genai_types.FunctionResponse(id="c1", name="tool_c1", response={"text": "c1"})]
        ),
    ]


@pytest.mark.asyncio
async def test_restart_through_agent(model, client, monkeypatch):
    monkeypatch.setattr(loop_module, "_MODEL_RESTART_STOP_TIMEOUT_S", 0.05)
    model.update_config(connection={"restart_after_s": 1})
    agent = BidiAgent(model=model)

    sleeps = itertools.count(1)

    async def sleep(_seconds):
        if next(sleeps) > 2:
            await asyncio.Event().wait()
        await asyncio.sleep(0)

    agent._loop._restart_timer._sleep = sleep
    await agent.start()
    model._session_handle = "tracked"

    events = agent.receive()
    tru_warning = None
    while len(client.sessions) < 2:
        event = await asyncio.wait_for(anext(events), timeout=1)
        tru_warning = tru_warning or isinstance(event, BidiConnectionWarningEvent)

    assert tru_warning
    assert client.aio.live.connect.call_args.kwargs["config"]["session_resumption"] == {"handle": "tracked"}
    await events.aclose()
    await agent.stop()
