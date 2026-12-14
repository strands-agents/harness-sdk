"""Tests for OpenAI Realtime configuration, transport, response scheduling, and event conversion."""

import asyncio
import copy
import itertools
import json
import logging
import time
import unittest.mock
from unittest.mock import AsyncMock, MagicMock, call

import pytest
import pytest_asyncio
from websockets.asyncio.server import serve

from strands.bidi import BidiAgent
from strands.bidi.models.model import AudioCapable, ConnectionTimeoutError, Restartable
from strands.bidi.models.openai import realtime
from strands.bidi.types import (
    AudioDelta,
    BidiAudioDeltaEvent,
    BidiAudioStartEvent,
    BidiAudioStopEvent,
    BidiBargeInEvent,
    BidiConnectionStartEvent,
    BidiMessage,
    BidiResponseStartEvent,
    BidiResponseStopEvent,
    BidiTextBlockEvent,
    BidiTextDeltaEvent,
    BidiTextStartEvent,
    BidiTextStopEvent,
    BidiToolUseBlocksEvent,
    BidiTranscriptBlockEvent,
    BidiTranscriptDeltaEvent,
    BidiTranscriptStartEvent,
    BidiTranscriptStopEvent,
    BidiUsageEvent,
)
from strands.types.content import TextBlock
from strands.types.media import AudioBlock, ImageBlock
from strands.types.tools import ToolResultBlock

DEFAULT_SESSION = {
    "type": "realtime",
    "instructions": realtime.DEFAULT_SESSION_CONFIG["instructions"],
    "output_modalities": ["audio"],
    "audio": {
        "input": {
            "format": {"type": "audio/pcm", "rate": 24000},
            "transcription": {"model": "gpt-transcribe"},
            "turn_detection": {"type": "server_vad"},
        },
        "output": {"format": {"type": "audio/pcm", "rate": 24000}, "voice": "alloy"},
    },
}

# Marks the end of pushed events: its transcript closes once everything before it was handled.
MARKER = {"type": "conversation.item.input_audio_transcription.completed", "item_id": "marker", "transcript": ""}


class _Id(str):
    """A fake UUID whose string and hex forms are the same readable ID."""

    @property
    def hex(self):
        return str(self)


def created(response_id):
    return {"type": "response.created", "response": {"id": response_id}}


def done(response_id, **response):
    return {"type": "response.done", "response": {"id": response_id, **response}}


def output_delta(output_type, response_id, delta, item_id="item", content_index=0):
    return {
        "type": f"response.output_{output_type}.delta",
        "response_id": response_id,
        "item_id": item_id,
        "content_index": content_index,
        "delta": delta,
    }


def function_call(call_id, status="completed", arguments="{}"):
    return {
        "type": "function_call",
        "status": status,
        "call_id": call_id,
        "name": f"tool_{call_id}",
        "arguments": arguments,
    }


def tool_result(call_id, content=None):
    return ToolResultBlock(call_id, "success", content if content is not None else [{"text": call_id}])


def push(connection, *events):
    for event in events:
        connection.inbox.put_nowait(realtime.AsyncRealtimeConnection.parse_event(None, json.dumps(event)))


def sent(connection):
    return [entry for entry in connection.mock_calls if entry[0] not in ("recv", "close")]


def sent_types(connection):
    return [entry[0] for entry in sent(connection)]


def item_create(item):
    return call.conversation.item.create(item=item)


async def drain(receiver, connection, *events):
    """Push events and return what the receiver emits after handling all of them."""
    push(connection, *events, MARKER)
    tru_events = []
    while (event := await asyncio.wait_for(anext(receiver), timeout=1)) != BidiTranscriptStartEvent("user", "marker"):
        tru_events.append(event)

    assert await anext(receiver) == BidiTranscriptStopEvent("user", "marker")
    return tru_events


@pytest.fixture(autouse=True)
def ids(monkeypatch):
    identifiers = itertools.count(1)
    monkeypatch.setattr(realtime, "uuid4", lambda: _Id(f"id-{next(identifiers)}"))


@pytest.fixture(autouse=True)
def environment(monkeypatch):
    for name in (
        "OPENAI_API_KEY",
        "OPENAI_BASE_URL",
        "OPENAI_ORGANIZATION",
        "OPENAI_ORG_ID",
        "OPENAI_PROJECT",
        "OPENAI_PROJECT_ID",
    ):
        monkeypatch.delenv(name, raising=False)


def new_connection():
    """A connection that greets like the server and applies each session update."""
    connection = AsyncMock()
    connection.inbox = asyncio.Queue()
    connection.recv.side_effect = connection.inbox.get
    connection.session.update.side_effect = lambda **_: push(connection, {"type": "session.updated", "session": {}})
    push(connection, {"type": "session.created", "session": {}})
    return connection


@pytest.fixture
def connection():
    return new_connection()


@pytest.fixture
def client(monkeypatch, connection):
    client = MagicMock(organization=None, project=None)
    client.realtime.connect.return_value.enter = AsyncMock(return_value=connection)
    monkeypatch.setattr(realtime, "AsyncOpenAI", MagicMock(return_value=client))
    return client


@pytest.fixture
def model(client):
    return realtime.OpenAIRealtimeModel(model_id="gpt-realtime", transcription_model_id="gpt-transcribe", api_key="key")


@pytest_asyncio.fixture
async def started_model(model, connection):
    await model.start()
    connection.reset_mock()
    yield model
    await model.stop()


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
        "inputSchema": {"json": {"type": "object", "properties": {"expression": {"type": "string"}}}},
    }


def test__init__(model, client):
    assert isinstance(model, AudioCapable)
    assert isinstance(model, Restartable)
    assert (model.api_key, model.organization, model.project, model.timeout_s) == ("key", None, None, 3000)
    assert realtime.AsyncOpenAI.call_args.kwargs["websocket_base_url"] == "wss://api.openai.com/v1"
    client.realtime.connect.assert_not_called()

    tru_config = model.get_config()
    exp_config = {"model_id": "gpt-realtime", "params": {}, "connection": {"restart_after_s": 2700}}
    assert tru_config == exp_config
    assert model.get_config() is tru_config

    tru_audio_config = model.get_audio_config()
    exp_audio_config = {
        "input": {"format": "pcm", "sample_rate": 24000, "channels": 1},
        "output": {"format": "pcm", "sample_rate": 24000, "channels": 1},
    }
    assert tru_audio_config == exp_audio_config


def test__init__credentials(monkeypatch, client):
    monkeypatch.setenv("OPENAI_API_KEY", "env-key")
    monkeypatch.setenv("OPENAI_ORGANIZATION", "env-org")
    monkeypatch.setenv("OPENAI_PROJECT", "env-project")
    env_model = realtime.OpenAIRealtimeModel(model_id="gpt-realtime", transcription_model_id=None)
    explicit_model = realtime.OpenAIRealtimeModel(
        model_id="gpt-realtime", transcription_model_id=None, api_key="key", organization="org", project="project"
    )

    assert (env_model.api_key, env_model.organization, env_model.project) == ("env-key", "env-org", "env-project")
    assert (explicit_model.api_key, explicit_model.organization, explicit_model.project) == ("key", "org", "project")

    monkeypatch.delenv("OPENAI_ORGANIZATION")
    monkeypatch.delenv("OPENAI_PROJECT")
    monkeypatch.setenv("OPENAI_ORG_ID", "env-org-id")
    monkeypatch.setenv("OPENAI_PROJECT_ID", "env-project-id")
    fallback_model = realtime.OpenAIRealtimeModel(model_id="gpt-realtime", transcription_model_id=None)
    assert (fallback_model.organization, fallback_model.project) == ("env-org-id", "env-project-id")


def test__init__requires_api_key():
    with pytest.raises(ValueError, match="OpenAI API key is required"):
        realtime.OpenAIRealtimeModel(model_id="gpt-realtime", transcription_model_id=None)


def test__init__rejects_url_without_realtime_path():
    with pytest.raises(ValueError, match="url must end in /realtime"):
        realtime.OpenAIRealtimeModel(
            model_id="gpt-realtime", transcription_model_id=None, api_key="key", url="wss://api.example.com/v1"
        )


@pytest.mark.parametrize("credential", ["api_key", "organization", "project"])
def test__init__rejects_auth_headers_with_openai_credentials(credential):
    with pytest.raises(ValueError, match="auth_headers replaces api_key, organization, and project"):
        realtime.OpenAIRealtimeModel(
            model_id="gpt-realtime",
            transcription_model_id=None,
            auth_headers={"xi-api-key": "key"},
            **{credential: "value"},
        )


@pytest.mark.parametrize(
    ("options", "exp_connection"),
    [
        ({}, {"restart_after_s": 2700}),
        ({"timeout_s": 1000}, {"restart_after_s": 700}),
        ({"connection": {"restart_after_s": 25}}, {"restart_after_s": 25}),
        ({"connection": {"auto_restart": False}}, {"restart_after_s": 2700, "auto_restart": False}),
    ],
)
def test__init__connection(options, exp_connection):
    model = realtime.OpenAIRealtimeModel(model_id="gpt-realtime", transcription_model_id=None, api_key="key", **options)

    tru_connection = model.get_connection_config()
    assert tru_connection == exp_connection


def test__init__rejects_timeout_above_max():
    with pytest.raises(ValueError, match="timeout exceeds max limit"):
        realtime.OpenAIRealtimeModel(
            model_id="gpt-realtime", transcription_model_id=None, api_key="key", timeout_s=3001
        )


@pytest.mark.parametrize("model_config", [{}, {"model_id": None}, {"model_id": ""}, {"model_id": 123}])
def test__init__rejects_invalid_model_id(model_config):
    with pytest.raises(ValueError, match="model_id"):
        realtime.OpenAIRealtimeModel(transcription_model_id=None, api_key="key", **model_config)


@pytest.mark.parametrize("direction", ["input", "output"])
@pytest.mark.parametrize("audio_format", [{"rate": 16000}, {"rate": None}, {"type": "audio/pcmu"}])
def test__init__rejects_unsupported_audio_format(direction, audio_format):
    with pytest.raises(ValueError, match="Unsupported"):
        realtime.OpenAIRealtimeModel(
            model_id="gpt-realtime",
            transcription_model_id=None,
            api_key="key",
            params={"audio": {direction: {"format": audio_format}}},
        )


def test__init__copies_params():
    params = {"max_output_tokens": 512}
    model = realtime.OpenAIRealtimeModel(
        model_id="gpt-realtime", transcription_model_id=None, api_key="key", params=params
    )
    params["max_output_tokens"] = 1024

    tru_params = model.get_config()["params"]
    exp_params = {"max_output_tokens": 512}
    assert tru_params == exp_params


def test_update_config_replaces_top_level_settings(model):
    config = model.get_config()
    model.update_config(params={"max_output_tokens": 512})
    model.update_config(
        model_id="updated-model",
        params={"audio": {"output": {"voice": "shimmer"}}},
        connection={"auto_restart": False},
    )

    tru_config = model.get_config()
    exp_config = {
        "model_id": "updated-model",
        "params": {"audio": {"output": {"voice": "shimmer"}}},
        "connection": {"auto_restart": False},
    }
    assert tru_config == exp_config
    assert tru_config is config


@pytest.mark.parametrize(
    ("model_config", "message"),
    [
        ({"model_id": ""}, "model_id must be a non-empty string"),
        ({"params": {"audio": {"input": {"format": {"type": "audio/pcmu"}}}}}, "Unsupported audio format"),
        ({"params": {"audio": {"output": {"format": {"rate": 16000}}}}}, "Unsupported sample rate"),
    ],
)
def test_update_config_validation_preserves_config(model, model_config, message):
    model.update_config(params={"max_output_tokens": 512})

    with pytest.raises(ValueError, match=message):
        model.update_config(**model_config, connection={})

    tru_config = model.get_config()
    exp_config = {
        "model_id": "gpt-realtime",
        "params": {"max_output_tokens": 512},
        "connection": {"restart_after_s": 2700},
    }
    assert tru_config == exp_config


@pytest.mark.parametrize(
    ("model_config", "invalid_key"),
    [({"model": "gpt-realtime"}, "model"), ({"connection": {"restart_after": 30}}, "restart_after")],
)
def test_update_config_warns_on_unknown_keys(model, model_config, invalid_key):
    with pytest.warns(UserWarning, match=invalid_key):
        model.update_config(**model_config)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("options", "env", "exp_headers"),
    [
        (
            {"api_key": "key", "organization": "org", "project": "project"},
            {"OPENAI_ORG_ID": "id", "OPENAI_PROJECT_ID": "id"},
            ("Bearer key", "org", "project", None),
        ),
        (
            {"api_key": "key"},
            {"OPENAI_ORGANIZATION": "org", "OPENAI_PROJECT": "project", "OPENAI_ORG_ID": "id"},
            ("Bearer key", "org", "project", None),
        ),
        (
            {"api_key": "key"},
            {"OPENAI_ORG_ID": "org", "OPENAI_PROJECT_ID": "project"},
            ("Bearer key", "org", "project", None),
        ),
        ({"api_key": "key", "organization": "", "project": ""}, {}, ("Bearer key", None, None, None)),
        (
            {"auth_headers": {"xi-api-key": "key"}},
            {"OPENAI_ORG_ID": "org", "OPENAI_PROJECT_ID": "project"},
            (None, None, None, "key"),
        ),
    ],
    ids=["arguments", "strands-env", "openai-env", "empty", "auth-headers"],
)
async def test_start_uses_openai_client_transport(monkeypatch, options, env, exp_headers):
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    requests = []
    received = []

    async def handle(websocket):
        requests.append(websocket.request)
        async for message in websocket:
            received.append(json.loads(message))
            if received[-1]["type"] == "session.update":
                await websocket.send(json.dumps({"type": "session.updated", "session": {}}))
                await websocket.send(json.dumps(created("r1")))

    async with serve(handle, "127.0.0.1", 0) as server:
        model = realtime.OpenAIRealtimeModel(
            model_id="gpt-realtime",
            transcription_model_id="gpt-transcribe",
            url=f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}/v1/realtime",
            params={"tracing": None},
            **options,
        )
        await model.start(messages=[{"role": "user", "content": [{"text": "Earlier"}]}])
        receiver = model.receive()
        tru_events = [await anext(receiver) for _ in range(2)]
        await model.send(AudioDelta("pcm", {"bytes": b"\x00\x01"}))
        await receiver.aclose()
        await model.stop()

    exp_events = [BidiConnectionStartEvent("id-1", "gpt-realtime"), BidiResponseStartEvent("r1")]
    assert tru_events == exp_events

    headers = requests[0].headers
    tru_request = (
        requests[0].path,
        *(headers.get(name) for name in ("Authorization", "OpenAI-Organization", "OpenAI-Project", "xi-api-key")),
        headers["Sec-WebSocket-Extensions"].split(";")[0],
    )
    exp_request = ("/v1/realtime?model=gpt-realtime", *exp_headers, "permessage-deflate")
    assert tru_request == exp_request

    tru_messages = received
    exp_messages = [
        {"type": "session.update", "session": {**DEFAULT_SESSION, "tracing": None}},
        {
            "type": "conversation.item.create",
            "item": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Earlier"}]},
        },
        {"type": "input_audio_buffer.append", "audio": "AAE="},
    ]
    assert tru_messages == exp_messages


@pytest.mark.asyncio
@pytest.mark.parametrize("system_prompt", [None, ""])
async def test_start_keeps_default_instructions(model, connection, system_prompt):
    await model.start(system_prompt=system_prompt, tools=[])

    tru_events = sent(connection)
    exp_events = [call.session.update(session=DEFAULT_SESSION)]
    assert tru_events == exp_events


@pytest.mark.asyncio
@pytest.mark.parametrize("transcription_model_id", ["custom-transcribe", None])
async def test_start_applies_direct_options(client, connection, tool_spec, transcription_model_id):
    model = realtime.OpenAIRealtimeModel(
        model_id="gpt-realtime", transcription_model_id=transcription_model_id, api_key="key", voice="coral"
    )
    schema = tool_spec["inputSchema"]["json"]
    tools = [
        tool_spec,
        {**tool_spec, "name": "string_schema", "inputSchema": {"json": json.dumps(schema)}},
        {**tool_spec, "name": "bare_schema", "inputSchema": schema},
    ]
    await model.start(system_prompt="Be brief", tools=tools)

    exp_session = copy.deepcopy(DEFAULT_SESSION)
    exp_session["instructions"] = "Be brief"
    exp_session["tools"] = [
        {"type": "function", "name": name, "description": tool_spec["description"], "parameters": schema}
        for name in ("calculator", "string_schema", "bare_schema")
    ]
    exp_session["audio"]["input"]["transcription"] = (
        {"model": transcription_model_id} if transcription_model_id is not None else None
    )
    exp_session["audio"]["output"]["voice"] = "coral"
    tru_events = sent(connection)
    exp_events = [call.session.update(session=exp_session)]
    assert tru_events == exp_events


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("transcription_model_id", "transcription", "exp_transcription"),
    [
        ("direct-model", {"language": "en"}, {"model": "direct-model", "language": "en"}),
        ("direct-model", {"model": "params-model"}, {"model": "params-model"}),
        ("direct-model", None, None),
        (None, {"model": "params-model"}, {"model": "params-model"}),
    ],
)
async def test_start_applies_params_last(
    client, connection, tool_spec, transcription_model_id, transcription, exp_transcription
):
    model = realtime.OpenAIRealtimeModel(
        model_id="gpt-realtime",
        transcription_model_id=transcription_model_id,
        api_key="key",
        voice="echo",
        params={
            "instructions": "",
            "tools": [],
            "tracing": None,
            "max_output_tokens": 2048,
            "audio": {
                "input": {
                    "transcription": transcription,
                    "turn_detection": {"threshold": 0.3, "prefix_padding_ms": 0, "create_response": True},
                },
                "output": {"voice": "coral"},
            },
        },
    )
    await model.start(system_prompt="Be brief", tools=[tool_spec])

    exp_session = {
        "type": "realtime",
        "instructions": "",
        "output_modalities": ["audio"],
        "tools": [],
        "tracing": None,
        "max_output_tokens": 2048,
        "audio": {
            "input": {
                "format": {"type": "audio/pcm", "rate": 24000},
                "transcription": exp_transcription,
                "turn_detection": {
                    "type": "server_vad",
                    "threshold": 0.3,
                    "prefix_padding_ms": 0,
                    "create_response": True,
                },
            },
            "output": {"format": {"type": "audio/pcm", "rate": 24000}, "voice": "coral"},
        },
    }
    tru_events = sent(connection)
    exp_events = [call.session.update(session=exp_session)]
    assert tru_events == exp_events
    assert realtime.DEFAULT_SESSION_CONFIG["audio"]["input"]["turn_detection"] == {"type": "server_vad"}
    assert "transcription" not in realtime.DEFAULT_SESSION_CONFIG["audio"]["input"]


@pytest.mark.asyncio
async def test_start_switches_turn_detection_type(model, connection):
    turn_detection = {"type": "semantic_vad", "eagerness": "medium"}
    model.update_config(params={"audio": {"input": {"turn_detection": turn_detection}}})
    await model.start()

    tru_turn_detection = sent(connection)[0].kwargs["session"]["audio"]["input"]["turn_detection"]
    exp_turn_detection = turn_detection
    assert tru_turn_detection == exp_turn_detection


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "turn_detection",
    [None, {"create_response": False}, {"interrupt_response": False}],
    ids=["vad-disabled", "automatic-response-disabled", "interruption-disabled"],
)
async def test_start_requires_automatic_voice_responses(model, client, turn_detection):
    model.update_config(params={"audio": {"input": {"turn_detection": turn_detection}}})

    with pytest.raises(
        ValueError, match="requires turn detection with create_response=True and interrupt_response=True"
    ):
        await model.start()

    client.realtime.connect.assert_not_called()


@pytest.mark.asyncio
async def test_start_replays_history(model, connection):
    long_id = "call_" + "x" * 40
    await model.start(
        messages=[
            {"role": "user", "content": [{"text": "What's the weather?"}, {"text": "In Seattle."}]},
            {
                "role": "assistant",
                "content": [
                    {"text": "Checking."},
                    {"toolUse": {"toolUseId": long_id, "name": "weather", "input": {"city": "Seattle"}}},
                ],
            },
            {
                "role": "user",
                "content": [
                    {"toolResult": {"toolUseId": long_id, "status": "success", "content": [{"text": "Sunny"}]}},
                    {"toolResult": {"toolUseId": "orphan", "status": "success", "content": [{"text": "Lost"}]}},
                ],
            },
            {"role": "user", "content": [{"image": {"format": "png", "source": {"bytes": b"image"}}}]},
            {"role": "assistant", "content": [{"text": "It's sunny."}]},
        ]
    )

    tru_items = [entry.kwargs["item"] for entry in sent(connection)[1:]]
    exp_items = [
        {
            "type": "message",
            "role": "user",
            "content": [
                {"type": "input_text", "text": "What's the weather?"},
                {"type": "input_text", "text": "In Seattle."},
            ],
        },
        {"type": "function_call", "call_id": long_id[:32], "name": "weather", "arguments": '{"city": "Seattle"}'},
        {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Checking."}]},
        {"type": "function_call_output", "call_id": long_id[:32], "output": '[{"text": "Sunny"}]'},
        {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "It's sunny."}]},
    ]
    assert tru_items == exp_items
    assert sent_types(connection)[1:] == ["conversation.item.create"] * len(exp_items)


@pytest.mark.asyncio
async def test_start_rejects_unsupported_history_before_connecting(model, client):
    image = {"image": {"format": "png", "source": {"bytes": b"image"}}}
    messages = [
        {"role": "assistant", "content": [{"toolUse": {"toolUseId": "call", "name": "draw", "input": {}}}]},
        {"role": "user", "content": [{"toolResult": {"toolUseId": "call", "status": "success", "content": [image]}}]},
    ]

    with pytest.raises(ValueError, match=r"tool_use_id=<call>, content_types=<\['image'\]>"):
        await model.start(messages=messages)

    client.realtime.connect.assert_not_called()


@pytest.mark.asyncio
async def test_start_requires_stop_before_restarting(started_model, client):
    with pytest.raises(RuntimeError, match="call stop before starting again"):
        await started_model.start()

    await started_model.stop()
    await started_model.start()
    assert client.realtime.connect.call_count == 2


@pytest.mark.asyncio
async def test_start_retries_after_connection_failure(model, client, connection):
    client.realtime.connect.return_value.enter.side_effect = [ConnectionError("connect failed"), connection]

    with pytest.raises(ConnectionError, match="connect failed"):
        await model.start()
    with pytest.raises(RuntimeError, match="call start before sending"):
        await model.send(BidiMessage([TextBlock("Hello")]))

    await model.start()
    assert sent(connection) == [call.session.update(session=DEFAULT_SESSION)]


@pytest.mark.asyncio
async def test_start_raises_when_session_is_rejected(model, connection):
    message = "Invalid value for 'session.audio.input.turn_detection': server_vad is not supported"
    apply_session = connection.session.update.side_effect
    connection.session.update.side_effect = lambda **_: push(
        connection, {"type": "error", "error": {"type": "invalid_request_error", "message": message}}
    )

    with pytest.raises(RuntimeError, match=f"OpenAI Realtime rejected the session: {message}"):
        await model.start(messages=[{"role": "user", "content": [{"text": "Earlier"}]}])
    assert sent_types(connection) == ["session.update"]
    with pytest.raises(RuntimeError, match="call stop before starting again"):
        await model.start()

    connection.session.update.side_effect = apply_session
    await model.stop()
    connection.close.assert_awaited_once()
    await model.start()


@pytest.mark.asyncio
async def test_stop_is_idempotent(model, connection):
    await model.stop()
    await model.start()
    await model.stop()
    await model.stop()

    connection.close.assert_awaited_once()
    with pytest.raises(RuntimeError, match="call start before sending"):
        await model.send(AudioDelta("pcm", {"bytes": b"\x00\x00"}))


@pytest.mark.asyncio
async def test_stop_failure_clears_connection(started_model, connection):
    connection.close.side_effect = ConnectionError("close failed")

    with pytest.raises(RuntimeError, match="failed stop sequence"):
        await started_model.stop()

    with pytest.raises(RuntimeError, match="call start before receiving"):
        await anext(started_model.receive())
    connection.close.side_effect = None
    await started_model.start()


@pytest.mark.asyncio
async def test_restart_replays_session_with_updated_config(model, client, connection, tool_spec):
    new = new_connection()
    client.realtime.connect.return_value.enter.side_effect = [connection, new]
    await model.start(system_prompt="Initial instructions")
    model.update_config(model_id="updated-model", params={"max_output_tokens": 512})

    messages = [{"role": "user", "content": [{"text": "Hello"}]}]
    await model.restart(system_prompt="Direct instructions", tools=[tool_spec], messages=messages)

    connection.close.assert_awaited_once()
    assert client.realtime.connect.call_args_list[1].kwargs["model"] == "updated-model"
    tru_events = sent(new)
    exp_events = [
        call.session.update(
            session={
                **DEFAULT_SESSION,
                "instructions": "Direct instructions",
                "tools": [
                    {
                        "type": "function",
                        "name": "calculator",
                        "description": "Calculate an expression",
                        "parameters": tool_spec["inputSchema"]["json"],
                    }
                ],
                "max_output_tokens": 512,
            }
        ),
        item_create({"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Hello"}]}),
        item_create(
            {
                "type": "message",
                "role": "system",
                "content": [{"type": "input_text", "text": realtime._RESTART_INSTRUCTION}],
            }
        ),
    ]
    assert tru_events == exp_events

    new_receiver = model.receive()
    tru_event = await anext(new_receiver)
    exp_event = BidiConnectionStartEvent(connection_id="id-2", model="updated-model")
    assert tru_event == exp_event
    await new_receiver.aclose()
    await model.stop()


@pytest.mark.asyncio
@pytest.mark.parametrize("restart", [True, False], ids=["restart", "stop-start"])
async def test_restart_keeps_only_pending_tools(started_model, client, connection, receiver, restart):
    new = new_connection()
    client.realtime.connect.return_value.enter.return_value = new
    await drain(
        receiver,
        connection,
        created("active"),
        {"type": "response.output_item.done", "item": function_call("call")},
        {"type": "input_audio_buffer.speech_started", "item_id": "speech"},
    )

    if restart:
        await started_model.restart()
    else:
        await started_model.stop()
        await started_model.start()
    new.reset_mock()

    await started_model.send(BidiMessage([TextBlock("Hello")]))
    if restart:
        await started_model.send(BidiMessage([tool_result("call")]))

    tru_events = sent(new)
    exp_events = [
        item_create(
            {"id": "id-3", "type": "message", "role": "user", "content": [{"type": "input_text", "text": "Hello"}]}
        ),
        *(
            [
                item_create(
                    {"id": "id-4", "type": "function_call_output", "call_id": "call", "output": '[{"text": "call"}]'}
                )
            ]
            if restart
            else []
        ),
        call.response.create(),
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
async def test_restart_continues_after_restart_instruction_failure(started_model, client, caplog):
    new = new_connection()
    new.conversation.item.create.side_effect = [ConnectionError("instruction failed"), None]
    client.realtime.connect.return_value.enter.return_value = new

    with caplog.at_level(logging.WARNING, logger=realtime.__name__):
        await started_model.restart()
    await started_model.send(BidiMessage([TextBlock("Hello")]))

    assert "failed to send openai realtime restart instruction" in caplog.text
    tru_types = sent_types(new)
    exp_types = ["session.update", "conversation.item.create", "conversation.item.create", "response.create"]
    assert tru_types == exp_types


@pytest.mark.asyncio
async def test_receive_binds_connection_before_first_event(started_model, client, connection, receiver):
    new = new_connection()
    client.realtime.connect.return_value.enter.return_value = new
    await started_model.restart()
    new.reset_mock()
    push(new, created("new"))

    tru_events = await drain(receiver, connection, created("old"))
    exp_events = [BidiResponseStartEvent("old")]
    assert tru_events == exp_events
    new.recv.assert_not_awaited()


@pytest.mark.asyncio
async def test_receive_requests_no_response_after_stop(started_model, connection, receiver):
    await drain(receiver, connection, created("active"))
    await started_model.send(BidiMessage([TextBlock("Hello")]))
    await started_model.stop()

    tru_events = await drain(receiver, connection, done("active"))
    exp_events = [BidiResponseStopEvent("active")]
    assert tru_events == exp_events
    assert sent_types(connection) == ["conversation.item.create"]


@pytest.mark.asyncio
async def test_receive_stays_on_its_connection_after_restart(started_model, client, connection, receiver):
    new = new_connection()
    client.realtime.connect.return_value.enter.return_value = new
    await drain(receiver, connection, created("old"))
    await started_model.send(BidiMessage([TextBlock("Hello")]))

    await started_model.restart()
    new.reset_mock()
    push(new, created("new"))

    tru_events = await drain(receiver, connection, done("old"))
    exp_events = [BidiResponseStopEvent("old")]
    assert tru_events == exp_events
    new.recv.assert_not_awaited()
    assert sent(new) == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("blocks", "exp_content"),
    [
        (
            [TextBlock("Look"), ImageBlock("jpeg", {"bytes": b"image"}), TextBlock("Describe")],
            [
                {"type": "input_text", "text": "Look"},
                {"type": "input_image", "image_url": "data:image/jpeg;base64,aW1hZ2U="},
                {"type": "input_text", "text": "Describe"},
            ],
        ),
        (
            [ImageBlock("png", {"bytes": b"image"}, detail="low")],
            [{"type": "input_image", "image_url": "data:image/png;base64,aW1hZ2U=", "detail": "low"}],
        ),
    ],
    ids=["mixed", "image-detail"],
)
async def test_send_message_requests_response(started_model, connection, blocks, exp_content):
    await started_model.send(BidiMessage(blocks))

    tru_events = sent(connection)
    exp_events = [
        item_create({"id": "id-2", "type": "message", "role": "user", "content": exp_content}),
        call.response.create(),
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
async def test_send_audio_does_not_request_response(started_model, connection):
    await started_model.send(AudioDelta("pcm", {"bytes": b"\x00\x01"}))

    tru_events = sent(connection)
    exp_events = [call.input_audio_buffer.append(audio="AAE=")]
    assert tru_events == exp_events


@pytest.mark.asyncio
async def test_send_tool_results_requests_one_response(started_model, connection, receiver):
    await drain(
        receiver,
        connection,
        *({"type": "response.output_item.done", "item": function_call(call_id)} for call_id in ("a", "b")),
    )
    results = [tool_result("a", [{"text": "Weather:"}, {"json": {"temp": 72}}]), tool_result("b", [])]
    await started_model.send(BidiMessage(results))

    tru_events = sent(connection)
    exp_events = [
        item_create(
            {
                "id": "id-2",
                "type": "function_call_output",
                "call_id": "a",
                "output": '[{"text": "Weather:"}, {"json": {"temp": 72}}]',
            }
        ),
        item_create({"id": "id-3", "type": "function_call_output", "call_id": "b", "output": "[]"}),
        call.response.create(),
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
async def test_send_requests_response_after_every_item(started_model, connection, receiver):
    await drain(receiver, connection, {"type": "response.output_item.done", "item": function_call("call")})
    await started_model.send(BidiMessage([TextBlock("Done?"), tool_result("call")]))

    tru_events = sent(connection)
    exp_events = [
        item_create({"id": "id-2", "type": "function_call_output", "call_id": "call", "output": '[{"text": "call"}]'}),
        item_create(
            {"id": "id-3", "type": "message", "role": "user", "content": [{"type": "input_text", "text": "Done?"}]}
        ),
        call.response.create(),
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("content", "message"),
    [
        (BidiMessage([TextBlock("Look"), ImageBlock("jpeg", {})]), "image source must contain bytes"),
        (BidiMessage([TextBlock("Hello"), AudioBlock("mp3", {"bytes": b"audio"})]), "content not supported by OpenAI"),
        (
            BidiMessage(
                [tool_result("a"), tool_result("b", [{"image": {"format": "png", "source": {"bytes": b"x"}}}])]
            ),
            r"tool_use_id=<b>, content_types=<\['image'\]>",
        ),
        (
            BidiMessage([tool_result("a", [{"document": {"format": "pdf", "source": {"bytes": b"x"}}}])]),
            r"tool_use_id=<a>, content_types=<\['document'\]>",
        ),
        (AudioDelta("pcm", {}), "audio source must contain bytes"),
        ("Hello", "content not supported"),
    ],
    ids=["missing-image-bytes", "unsupported-block", "image-tool-result", "document-tool-result", "audio", "type"],
)
async def test_send_rejects_unsupported_content(started_model, connection, content, message):
    with pytest.raises(ValueError, match=message):
        await started_model.send(content)

    assert sent(connection) == []


@pytest.mark.asyncio
async def test_send_empty_message_sends_nothing(started_model, connection):
    await started_model.send(BidiMessage([]))

    assert sent(connection) == []


@pytest.mark.asyncio
async def test_send_retries_response_request_after_failure(started_model, connection, receiver):
    connection.response.create.side_effect = [ConnectionError("request failed"), None]

    with pytest.raises(ConnectionError, match="request failed"):
        await started_model.send(BidiMessage([TextBlock("Hello")]))
    await drain(receiver, connection, done("unknown"))

    tru_types = sent_types(connection)
    exp_types = ["conversation.item.create", "response.create", "response.create"]
    assert tru_types == exp_types


@pytest.mark.asyncio
async def test_receive_starts_with_connection_event(model):
    model.update_config(model_id="updated-model")
    await model.start()

    receiver = model.receive()
    tru_event = await anext(receiver)
    exp_event = BidiConnectionStartEvent(connection_id="id-1", model="updated-model")
    assert tru_event == exp_event
    await receiver.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("remaining_s", [0, 0.05], ids=["expired", "waiting"])
async def test_receive_times_out(started_model, connection, receiver, remaining_s):
    started_model._state.started_at = time.monotonic() - started_model.timeout_s + remaining_s

    with pytest.raises(ConnectionTimeoutError, match="timeout_s=<3000>"):
        await asyncio.wait_for(anext(receiver), timeout=1)


@pytest.mark.asyncio
async def test_receive_requests_response_after_tool_results(started_model, connection, receiver):
    tool_calls = [{"type": "response.output_item.done", "item": function_call(call_id)} for call_id in ("a", "b")]
    tru_events = await drain(receiver, connection, created("tools"), *tool_calls)
    exp_events = [
        BidiResponseStartEvent("tools"),
        BidiToolUseBlocksEvent([{"toolUseId": "a", "name": "tool_a", "input": {}}]),
        BidiToolUseBlocksEvent([{"toolUseId": "b", "name": "tool_b", "input": {}}]),
    ]
    assert tru_events == exp_events

    await started_model.send(BidiMessage([tool_result("b")]))
    await drain(receiver, connection, done("tools"))
    await started_model.send(BidiMessage([tool_result("a")]))

    tru_types = sent_types(connection)
    exp_types = ["conversation.item.create", "conversation.item.create", "response.create"]
    assert tru_types == exp_types


@pytest.mark.asyncio
async def test_receive_continues_after_requested_response(started_model, connection, receiver):
    await started_model.send(BidiMessage([TextBlock("Hello")]))
    await started_model.send(BidiMessage([TextBlock("Also this")]))
    assert sent_types(connection) == [
        "conversation.item.create",
        "response.create",
        "conversation.item.create",
    ]

    acknowledgments = [{"type": "conversation.item.added", "item": {"id": item_id}} for item_id in ("id-2", "id-3")]
    await drain(receiver, connection, created("r1"), *acknowledgments, done("r1"))

    tru_types = sent_types(connection)
    exp_types = ["conversation.item.create", "response.create", "conversation.item.create", "response.create"]
    assert tru_types == exp_types


@pytest.mark.asyncio
async def test_receive_requested_response_covers_earlier_input(started_model, connection, receiver):
    await started_model.send(BidiMessage([TextBlock("Hello")]))
    await drain(
        receiver, connection, created("r1"), {"type": "conversation.item.added", "item": {"id": "id-2"}}, done("r1")
    )

    tru_types = sent_types(connection)
    exp_types = ["conversation.item.create", "response.create"]
    assert tru_types == exp_types


@pytest.mark.asyncio
async def test_receive_requests_response_after_active_response(started_model, connection, receiver):
    await drain(receiver, connection, created("active"))
    await started_model.send(BidiMessage([TextBlock("Also this")]))
    assert sent_types(connection) == ["conversation.item.create"]

    await drain(receiver, connection, done("active"))

    tru_types = sent_types(connection)
    exp_types = ["conversation.item.create", "response.create"]
    assert tru_types == exp_types


@pytest.mark.asyncio
@pytest.mark.parametrize("block", [TextBlock("Also consider this."), tool_result("call")], ids=["text", "tool"])
@pytest.mark.parametrize("acknowledged_first", [True, False], ids=["early-ack", "late-ack"])
async def test_receive_defers_response_during_speech(started_model, connection, receiver, block, acknowledged_first):
    await drain(receiver, connection, {"type": "input_audio_buffer.speech_started", "item_id": "speech"})
    await started_model.send(BidiMessage([block]))
    item = sent(connection)[0].kwargs["item"]

    acknowledgment = {"type": "conversation.item.added", "item": item}
    response_events = [acknowledgment, created("answer")] if acknowledged_first else [created("answer"), acknowledgment]
    tru_events = await drain(
        receiver,
        connection,
        {"type": "input_audio_buffer.speech_stopped", "item_id": "speech"},
        {"type": "input_audio_buffer.committed", "item_id": "speech"},
        *response_events,
        done("answer"),
    )
    exp_events = [BidiResponseStartEvent("answer"), BidiResponseStopEvent("answer")]
    assert tru_events == exp_events

    tru_types = sent_types(connection)
    exp_types = ["conversation.item.create", *([] if acknowledged_first else ["response.create"])]
    assert tru_types == exp_types


@pytest.mark.asyncio
async def test_receive_waits_for_voice_response_after_commit(started_model, connection, receiver):
    await drain(receiver, connection, {"type": "input_audio_buffer.committed", "item_id": "speech"})
    await started_model.send(BidiMessage([TextBlock("Hello")]))

    tru_types = sent_types(connection)
    exp_types = ["conversation.item.create"]
    assert tru_types == exp_types


@pytest.mark.asyncio
@pytest.mark.parametrize("voice_created", [True, False], ids=["voice-response-seen", "voice-response-unseen"])
async def test_receive_retries_response_after_conflict(started_model, connection, receiver, caplog, voice_created):
    await started_model.send(BidiMessage([TextBlock("Hello")]))
    conflict = {"type": "error", "error": {"code": "conversation_already_has_active_response", "message": "Busy"}}

    with caplog.at_level(logging.ERROR, logger=realtime.__name__):
        await drain(receiver, connection, *([created("voice")] if voice_created else []), conflict)
        assert sent_types(connection) == ["conversation.item.create", "response.create"]
        await drain(receiver, connection, done("voice"))

    tru_types = sent_types(connection)
    exp_types = ["conversation.item.create", "response.create", "response.create"]
    assert tru_types == exp_types
    assert not caplog.records


@pytest.mark.asyncio
async def test_receive_history_acknowledgment_is_not_new_input(model, connection):
    await model.start(messages=[{"role": "user", "content": [{"text": "Earlier question"}]}])
    receiver = model.receive()
    await anext(receiver)
    history_item = {**sent(connection)[1].kwargs["item"], "id": "server-item"}

    await drain(
        receiver, connection, {"type": "conversation.item.added", "item": history_item}, created("r"), done("r")
    )

    tru_types = sent_types(connection)
    exp_types = ["session.update", "conversation.item.create"]
    assert tru_types == exp_types
    await receiver.aclose()


@pytest.mark.asyncio
async def test_receive_user_transcripts_outside_responses(connection, receiver):
    tru_events = await drain(
        receiver,
        connection,
        {"type": "input_audio_buffer.speech_started", "item_id": "first"},
        {"type": "input_audio_buffer.committed", "item_id": "first"},
        {
            "type": "conversation.item.added",
            "item": {"id": "first", "type": "message", "role": "user", "content": [{"type": "input_audio"}]},
        },
        created("r1"),
        created("r1"),
        done("r1", status="cancelled", status_details={"reason": "turn_detected"}),
        done("r1", status="cancelled", status_details={"reason": "turn_detected"}),
        {"type": "conversation.item.input_audio_transcription.delta", "item_id": "first", "delta": "Earlier"},
        {"type": "conversation.item.input_audio_transcription.delta", "item_id": "first", "delta": ""},
        {"type": "input_audio_buffer.committed", "item_id": "second"},
        {"type": "conversation.item.input_audio_transcription.completed", "item_id": "second", "transcript": "Hi"},
        {"type": "conversation.item.input_audio_transcription.completed", "item_id": "first", "transcript": "Earlier"},
        {
            "type": "conversation.item.added",
            "item": {"id": "typed", "type": "message", "role": "user", "content": [{"type": "input_text"}]},
        },
    )
    exp_events = [
        BidiTranscriptStartEvent("user", "first"),
        BidiResponseStartEvent("r1"),
        BidiBargeInEvent(),
        BidiResponseStopEvent("r1"),
        BidiTranscriptDeltaEvent("Earlier", "user", "first"),
        BidiTranscriptStartEvent("user", "second"),
        BidiTranscriptDeltaEvent("Hi", "user", "second"),
        BidiTranscriptStopEvent("user", "second"),
        BidiTranscriptStopEvent("user", "first"),
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("event", "exp_events"),
    [
        (
            {"type": "conversation.item.input_audio_transcription.delta", "item_id": "speech", "delta": " "},
            [BidiTranscriptStartEvent("user", "speech"), BidiTranscriptDeltaEvent(" ", "user", "speech")],
        ),
        (
            {"type": "conversation.item.input_audio_transcription.completed", "item_id": "speech", "transcript": ""},
            [BidiTranscriptStartEvent("user", "speech"), BidiTranscriptStopEvent("user", "speech")],
        ),
    ],
    ids=["whitespace-delta", "empty-transcript"],
)
async def test_receive_user_transcript_edges(connection, receiver, event, exp_events):
    tru_events = await drain(receiver, connection, event)
    assert tru_events == exp_events


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("transcription_model_id", "params", "enabled"),
    [
        (None, {}, False),
        ("gpt-transcribe", {"audio": {"input": {"transcription": None}}}, False),
        (None, {"audio": {"input": {"transcription": {"model": "gpt-transcribe"}}}}, True),
    ],
    ids=["direct-none", "params-none", "params-model"],
)
async def test_receive_user_transcripts_follow_session_transcription(
    client, connection, transcription_model_id, params, enabled
):
    model = realtime.OpenAIRealtimeModel(
        model_id="gpt-realtime", transcription_model_id=transcription_model_id, api_key="key", params=params
    )
    await model.start()
    receiver = model.receive()
    await anext(receiver)

    tru_events = await drain(
        receiver,
        connection,
        {"type": "input_audio_buffer.speech_started", "item_id": "first"},
        {"type": "input_audio_buffer.committed", "item_id": "second"},
        {
            "type": "conversation.item.added",
            "item": {"id": "third", "type": "message", "role": "user", "content": [{"type": "input_audio"}]},
        },
        created("r1"),
    )
    exp_events = [
        *(BidiTranscriptStartEvent("user", item_id) for item_id in (("first", "second", "third") if enabled else ())),
        BidiResponseStartEvent("r1"),
    ]
    assert tru_events == exp_events
    await receiver.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("error", "message"),
    [
        ({"message": "The audio could not be transcribed."}, "The audio could not be transcribed."),
        ({}, "Transcription failed."),
    ],
)
async def test_receive_transcription_failure(connection, receiver, error, message):
    push(
        connection, {"type": "conversation.item.input_audio_transcription.failed", "item_id": "speech", "error": error}
    )

    with pytest.raises(RuntimeError, match=message):
        await anext(receiver)


@pytest.mark.asyncio
@pytest.mark.parametrize("stream_deltas", [False, True])
@pytest.mark.parametrize("output_type", ["audio_transcript", "text"])
@pytest.mark.parametrize("second_part", [("item-2", 0), ("item-1", 1)], ids=["new-item", "new-content"])
@pytest.mark.parametrize("status", ["completed", "cancelled"])
async def test_receive_combines_assistant_parts(connection, receiver, stream_deltas, output_type, second_part, status):
    text_field = "transcript" if output_type == "audio_transcript" else "text"
    content_type = "output_audio" if output_type == "audio_transcript" else "output_text"
    parts = [("item-1", 0, "Let me explain."), (*second_part, "Here is the answer.")]
    events = [created("r1")]
    output = {}
    for item_id, content_index, text in parts:
        if stream_deltas:
            events.append(output_delta(output_type, "r1", text, item_id, content_index))
            events.append(output_delta(output_type, "r1", "", item_id, content_index))
        item = output.setdefault(item_id, {"id": item_id, "type": "message", "role": "assistant", "content": []})
        item["content"].append({"type": content_type, text_field: text})
    events.append(done("r1", status=status, output=list(output.values())))

    tru_events = await drain(receiver, connection, *events)
    deltas = (
        ["Let me explain.", "\n\nHere is the answer."] if stream_deltas else ["Let me explain.\n\nHere is the answer."]
    )
    exp_content_events = (
        [
            BidiTranscriptStartEvent("assistant", "r1"),
            *[BidiTranscriptDeltaEvent(delta, "assistant", "r1") for delta in deltas],
            BidiTranscriptStopEvent("assistant", "r1"),
        ]
        if output_type == "audio_transcript"
        else [
            BidiTextStartEvent("r1:text"),
            *[BidiTextDeltaEvent(delta, "r1:text") for delta in deltas],
            BidiTextStopEvent("r1:text"),
        ]
    )
    exp_events = [BidiResponseStartEvent("r1"), *exp_content_events, BidiResponseStopEvent("r1")]
    assert tru_events == exp_events


@pytest.mark.asyncio
@pytest.mark.parametrize("stream_deltas", [False, True])
async def test_receive_keeps_text_separate_from_transcript(connection, receiver, stream_deltas):
    deltas = [
        output_delta("text", "r1", "Written", content_index=0),
        output_delta("audio_transcript", "r1", "Spoken", content_index=1),
        output_delta("text", "r1", " answer.", content_index=0),
        output_delta("audio_transcript", "r1", " answer.", content_index=1),
    ]
    output = [
        {
            "type": "message",
            "role": "assistant",
            "content": [
                {"type": "output_text", "text": "Written answer."},
                {"type": "output_audio", "transcript": "Spoken answer."},
            ],
        },
        {"type": "message", "role": "user", "content": [{"type": "output_text", "text": "Ignored"}]},
        {"type": "function_call", "content": [{"type": "output_text", "text": "Ignored"}]},
    ]

    tru_events = await drain(
        receiver, connection, created("r1"), *(deltas if stream_deltas else []), done("r1", output=output)
    )
    exp_events = [
        BidiResponseStartEvent("r1"),
        *(
            [
                BidiTextStartEvent("r1:text"),
                BidiTextDeltaEvent("Written", "r1:text"),
                BidiTranscriptStartEvent("assistant", "r1"),
                BidiTranscriptDeltaEvent("Spoken", "assistant", "r1"),
                BidiTextDeltaEvent(" answer.", "r1:text"),
                BidiTranscriptDeltaEvent(" answer.", "assistant", "r1"),
                BidiTranscriptStopEvent("assistant", "r1"),
                BidiTextStopEvent("r1:text"),
            ]
            if stream_deltas
            else [
                BidiTranscriptStartEvent("assistant", "r1"),
                BidiTranscriptDeltaEvent("Spoken answer.", "assistant", "r1"),
                BidiTranscriptStopEvent("assistant", "r1"),
                BidiTextStartEvent("r1:text"),
                BidiTextDeltaEvent("Written answer.", "r1:text"),
                BidiTextStopEvent("r1:text"),
            ]
        ),
        BidiResponseStopEvent("r1"),
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("output", "exp_content_events"),
    [
        ([], []),
        (
            [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": ""}]}],
            [BidiTextStartEvent("r1:text"), BidiTextStopEvent("r1:text")],
        ),
        (
            [{"type": "message", "role": "assistant", "content": [{"type": "output_audio", "transcript": ""}]}],
            [BidiTranscriptStartEvent("assistant", "r1"), BidiTranscriptStopEvent("assistant", "r1")],
        ),
    ],
    ids=["no-output", "empty-text", "empty-transcript"],
)
async def test_receive_completed_content_without_deltas(connection, receiver, output, exp_content_events):
    tru_events = await drain(receiver, connection, created("r1"), done("r1", output=output))
    exp_events = [BidiResponseStartEvent("r1"), *exp_content_events, BidiResponseStopEvent("r1")]
    assert tru_events == exp_events


@pytest.mark.asyncio
@pytest.mark.parametrize("native_start", [False, True])
@pytest.mark.parametrize("native_stop", [False, True])
@pytest.mark.parametrize("status", ["completed", "cancelled"])
async def test_receive_audio_boundaries(connection, receiver, native_start, native_stop, status):
    events = [
        created("r1"),
        *(
            [{"type": "response.content_part.added", "response_id": "r1", "part": {"type": "audio"}}]
            if native_start
            else []
        ),
        {"type": "response.content_part.added", "response_id": "r1", "part": {"type": "text"}},
        {"type": "response.output_audio.delta", "response_id": "r1", "delta": "YQ=="},
        {"type": "response.output_audio.delta", "response_id": "r1", "delta": "Yg=="},
        *([{"type": "response.output_audio.done", "response_id": "r1"}] if native_stop else []),
        done("r1", status=status),
        {"type": "response.output_audio.done", "response_id": "r1"},
    ]

    tru_events = await drain(receiver, connection, *events)
    exp_events = [
        BidiResponseStartEvent("r1"),
        BidiAudioStartEvent("id-2"),
        BidiAudioDeltaEvent("YQ==", format="pcm", sample_rate=24000, channels=1, content_id="id-2"),
        BidiAudioDeltaEvent("Yg==", format="pcm", sample_rate=24000, channels=1, content_id="id-2"),
        BidiAudioStopEvent("id-2"),
        BidiResponseStopEvent("r1"),
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
async def test_receive_audio_ids_per_response(connection, receiver):
    def audio(response_id):
        return {"type": "response.output_audio.delta", "response_id": response_id, "delta": "YQ=="}

    tru_events = await drain(
        receiver,
        connection,
        created("r1"),
        created("r2"),
        audio("r1"),
        audio("r2"),
        audio("r1"),
        {"type": "response.output_audio.done", "response_id": "r1"},
        audio("r1"),
        done("r2"),
        done("r1"),
    )
    exp_events = [
        BidiResponseStartEvent("r1"),
        BidiResponseStartEvent("r2"),
        BidiAudioStartEvent("id-2"),
        BidiAudioDeltaEvent("YQ==", "pcm", 24000, 1, "id-2"),
        BidiAudioStartEvent("id-3"),
        BidiAudioDeltaEvent("YQ==", "pcm", 24000, 1, "id-3"),
        BidiAudioDeltaEvent("YQ==", "pcm", 24000, 1, "id-2"),
        BidiAudioStopEvent("id-2"),
        BidiAudioStartEvent("id-4"),
        BidiAudioDeltaEvent("YQ==", "pcm", 24000, 1, "id-4"),
        BidiAudioStopEvent("id-3"),
        BidiResponseStopEvent("r2"),
        BidiAudioStopEvent("id-4"),
        BidiResponseStopEvent("r1"),
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("response", "exp_barge_in"),
    [
        ({"status": "cancelled", "status_details": {"type": "cancelled", "reason": "turn_detected"}}, True),
        ({"status": "cancelled", "status_details": {"type": "cancelled", "reason": "client_cancelled"}}, False),
        ({"status": "cancelled"}, False),
        ({"status": "cancelled", "status_details": None}, False),
        ({"status": "incomplete", "status_details": {"reason": "turn_detected"}}, False),
        ({"status": "completed", "status_details": None}, False),
    ],
    ids=["turn-detected", "client-cancelled", "no-details", "null-details", "incomplete", "completed"],
)
async def test_receive_barge_in_requires_server_interruption(connection, receiver, response, exp_barge_in):
    tru_events = await drain(
        receiver,
        connection,
        created("r1"),
        {"type": "response.output_audio.delta", "response_id": "r1", "delta": "YQ=="},
        done("r1", **response),
    )
    exp_events = [
        BidiResponseStartEvent("r1"),
        BidiAudioStartEvent("id-2"),
        BidiAudioDeltaEvent("YQ==", "pcm", 24000, 1, "id-2"),
        *([BidiBargeInEvent()] if exp_barge_in else []),
        BidiAudioStopEvent("id-2"),
        BidiResponseStopEvent("r1"),
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("usage", "exp_usage"),
    [
        (None, []),
        ({"input_tokens": 100, "output_tokens": 20, "total_tokens": 120}, [BidiUsageEvent(100, 20, 120)]),
        (
            {
                "input_tokens": 100,
                "output_tokens": 20,
                "total_tokens": 120,
                "input_token_details": {"text_tokens": 70, "audio_tokens": 30, "image_tokens": 0, "cached_tokens": 50},
                "output_token_details": {"text_tokens": 8, "audio_tokens": 12, "reasoning_tokens": None},
            },
            [
                BidiUsageEvent(
                    100,
                    20,
                    120,
                    input_token_details={"text": 70, "audio": 30, "image": 0, "cache_read": 50},
                    output_token_details={"text": 8, "audio": 12},
                )
            ],
        ),
        (
            {"input_token_details": {"video_tokens": 4}, "output_token_details": {"reasoning_tokens": 5}},
            [BidiUsageEvent(0, 0, 0, input_token_details={"video": 4}, output_token_details={"reasoning": 5})],
        ),
    ],
    ids=["none", "totals", "details", "defaults"],
)
async def test_receive_usage_precedes_response_stop(connection, receiver, usage, exp_usage):
    tru_events = await drain(receiver, connection, created("r1"), done("r1", status="cancelled", usage=usage))
    exp_events = [BidiResponseStartEvent("r1"), *exp_usage, BidiResponseStopEvent("r1")]
    assert tru_events == exp_events


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("item", "exp_events"),
    [
        (
            function_call("call", arguments='{"expression": "2+2"}'),
            [BidiToolUseBlocksEvent([{"toolUseId": "call", "name": "tool_call", "input": {"expression": "2+2"}}])],
        ),
        (function_call("call", status="incomplete"), []),
        ({"type": "message", "status": "completed"}, []),
        ({"type": "function_call_output", "status": "completed", "call_id": "call"}, []),
    ],
    ids=["completed-call", "incomplete-call", "message", "call-output"],
)
async def test_receive_tool_use(started_model, connection, receiver, item, exp_events):
    tru_events = await drain(receiver, connection, {"type": "response.output_item.done", "item": item})
    assert tru_events == exp_events

    await started_model.send(BidiMessage([TextBlock("Hello")]))
    tru_types = sent_types(connection)
    exp_types = ["conversation.item.create", *([] if exp_events else ["response.create"])]
    assert tru_types == exp_types


@pytest.mark.asyncio
async def test_receive_invalid_tool_arguments(started_model, connection, receiver):
    push(connection, {"type": "response.output_item.done", "item": function_call("call", arguments="{")})

    with pytest.raises(ValueError):
        await anext(receiver)

    await started_model.send(BidiMessage([TextBlock("Hello")]))
    assert sent(connection)[-1] == call.response.create()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "event",
    [
        {"event_id": "event"},
        {"type": "future.event"},
        {"type": "session.created", "session": {}},
        {"type": "session.updated", "session": {}},
        {"type": "rate_limits.updated", "rate_limits": []},
        {"type": "input_audio_buffer.cleared"},
        {"type": "conversation.item.done", "item": {"id": "item"}},
        {"type": "response.output_item.added", "item": {"id": "item"}},
        {"type": "response.content_part.added", "response_id": "r1", "part": {"type": "text"}},
        {"type": "response.content_part.done", "part": {"type": "audio"}},
        {"type": "response.function_call_arguments.delta", "delta": "{"},
        {"type": "response.output_text.done", "response_id": "r1", "text": "Answer"},
        {"type": "response.output_audio_transcript.done", "response_id": "r1", "transcript": "Answer"},
        {
            "type": "conversation.item.input_audio_transcription.segment",
            "item_id": "speech",
            "text": "Hi",
            "speaker": "A",
        },
        done("unknown"),
        {"type": "response.created", "response": {}},
        {"type": "response.done", "response": {}},
        {
            "type": "conversation.item.added",
            "item": {"type": "message", "role": "user", "content": [{"type": "input_audio"}]},
        },
        {
            "type": "response.output_item.done",
            "item": {"type": "function_call", "status": "completed", "name": "tool", "arguments": "{}"},
        },
    ],
)
async def test_receive_ignores_other_events(connection, receiver, event):
    tru_events = await drain(receiver, connection, event)
    assert tru_events == []


@pytest.mark.asyncio
async def test_receive_logs_errors(connection, receiver, caplog):
    with caplog.at_level(logging.ERROR, logger=realtime.__name__):
        tru_events = await drain(
            receiver, connection, {"type": "error", "error": {"code": "invalid_value", "message": "Bad"}}
        )

    assert tru_events == []
    assert "openai realtime error" in caplog.text
    assert "invalid_value" in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("output_type", "content_id", "kind", "block_event"),
    [
        ("audio_transcript", "r1", "transcript", BidiTranscriptBlockEvent("Answer.", "assistant", "r1")),
        ("text", "r1:text", "text", BidiTextBlockEvent("Answer.", "r1:text")),
    ],
)
async def test_agent_records_assistant_message(model, connection, output_type, content_id, kind, block_event):
    content = (
        {"type": "output_audio", "transcript": "Answer."}
        if kind == "transcript"
        else {"type": "output_text", "text": "Answer."}
    )
    agent = BidiAgent(model=model)
    await agent.start()
    push(
        connection,
        created("r1"),
        output_delta(output_type, "r1", "Answer."),
        done("r1", output=[{"type": "message", "role": "assistant", "content": [content]}]),
    )
    try:
        receiver = agent.receive()
        content_events = (
            [
                BidiTranscriptStartEvent("assistant", content_id),
                BidiTranscriptDeltaEvent("Answer.", "assistant", content_id),
                BidiTranscriptStopEvent("assistant", content_id),
            ]
            if kind == "transcript"
            else [
                BidiTextStartEvent(content_id),
                BidiTextDeltaEvent("Answer.", content_id),
                BidiTextStopEvent(content_id),
            ]
        )
        exp_events = [
            BidiConnectionStartEvent("id-1", "gpt-realtime"),
            BidiResponseStartEvent("r1"),
            *content_events,
            block_event,
            BidiResponseStopEvent("r1"),
        ]
        tru_events = [await asyncio.wait_for(anext(receiver), timeout=2) for _ in exp_events]
        assert tru_events == exp_events

        tru_messages = agent.messages
        exp_messages = [
            {
                "role": "assistant",
                "content": [{"text": "Answer."}],
                "metadata": {"custom": {"bidi": {"kind": kind, "status": "complete"}}},
                "tracking_id": unittest.mock.ANY,
            }
        ]
        assert tru_messages == exp_messages
    finally:
        await agent.stop()
