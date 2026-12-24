import json
import logging
import re
import unittest.mock

import ollama
import pydantic
import pytest

import strands
from strands.models.model import CacheConfig
from strands.models.ollama import OllamaModel
from strands.types.content import Messages
from strands.types.exceptions import ContextWindowOverflowException


@pytest.fixture
def ollama_client():
    with unittest.mock.patch.object(strands.models.ollama.ollama, "AsyncClient") as mock_client_cls:
        yield mock_client_cls.return_value


@pytest.fixture
def model_id():
    return "m1"


@pytest.fixture
def host():
    return "h1"


@pytest.fixture
def model(model_id, host):
    return OllamaModel(host, model_id=model_id)


@pytest.fixture
def system_prompt():
    return "s1"


@pytest.fixture
def test_output_model_cls():
    class TestOutputModel(pydantic.BaseModel):
        name: str
        age: int

    return TestOutputModel


def test__init__model_configs(ollama_client, model_id, host):
    _ = ollama_client

    model = OllamaModel(host, model_id=model_id, max_tokens=1)

    tru_max_tokens = model.get_config().get("max_tokens")
    exp_max_tokens = 1

    assert tru_max_tokens == exp_max_tokens


def test_update_config(model, model_id):
    model.update_config(model_id=model_id)

    tru_model_id = model.get_config().get("model_id")
    exp_model_id = model_id

    assert tru_model_id == exp_model_id


def test_context_window_limit_resolves_from_num_ctx(host, model_id):
    """The context window limit is the num_ctx Ollama allocates, not the 200k default (#4620)."""
    model = OllamaModel(host, model_id=model_id, options={"num_ctx": 32768})

    assert model.context_window_limit == 32768
    assert model.estimate_utilization(16384) == 0.5


def test_context_window_limit_explicit_value_takes_precedence(host, model_id):
    model = OllamaModel(host, model_id=model_id, options={"num_ctx": 32768}, context_window_limit=8192)

    assert model.context_window_limit == 8192


def test_context_window_limit_unset_without_num_ctx(host, model_id):
    model = OllamaModel(host, model_id=model_id, options={"top_k": 40})

    assert model.context_window_limit is None


@pytest.mark.parametrize("num_ctx", [0, -1, True, "4096", 4096.0, None])
def test_context_window_limit_ignores_invalid_num_ctx(host, model_id, num_ctx):
    model = OllamaModel(host, model_id=model_id, options={"num_ctx": num_ctx})

    assert model.context_window_limit is None


def test_context_window_limit_follows_num_ctx_updates(host, model_id):
    model = OllamaModel(host, model_id=model_id, options={"num_ctx": 4096})

    model.update_config(options={"num_ctx": 16384})

    assert model.context_window_limit == 16384


def test_context_window_limit_not_sent_to_ollama(host, model_id, messages):
    model = OllamaModel(host, model_id=model_id, options={"num_ctx": 4096})

    request = model.format_request(messages)

    assert "context_window_limit" not in request
    assert request["options"]["num_ctx"] == 4096


def test_format_request_default(model, messages, model_id):
    tru_request = model.format_request(messages)
    exp_request = {
        "messages": [{"role": "user", "content": "test"}],
        "model": model_id,
        "options": {},
        "stream": True,
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_request_with_override(model, messages, model_id):
    model.update_config(model_id=model_id)
    tru_request = model.format_request(messages, tool_specs=None)
    exp_request = {
        "messages": [{"role": "user", "content": "test"}],
        "model": model_id,
        "options": {},
        "stream": True,
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_request_with_system_prompt(model, messages, model_id, system_prompt):
    tru_request = model.format_request(messages, system_prompt=system_prompt)
    exp_request = {
        "messages": [{"role": "system", "content": system_prompt}, {"role": "user", "content": "test"}],
        "model": model_id,
        "options": {},
        "stream": True,
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_request_with_image(model, model_id):
    messages = [{"role": "user", "content": [{"image": {"source": {"bytes": "base64encodedimage"}}}]}]

    tru_request = model.format_request(messages)
    exp_request = {
        "messages": [{"role": "user", "images": ["base64encodedimage"]}],
        "model": model_id,
        "options": {},
        "stream": True,
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_request_with_tool_result_preserves_non_ascii(model, model_id):
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "c1",
                        "status": "success",
                        "content": [{"json": {"city": "東京"}}],
                    }
                }
            ],
        }
    ]

    tru_request = model.format_request(messages)
    exp_request = {
        "messages": [
            {
                "role": "tool",
                "content": '{"city": "東京"}',
            },
        ],
        "model": model_id,
        "options": {},
        "stream": True,
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_request_with_tool_use(model, model_id):
    messages = [
        {
            "role": "assistant",
            "content": [
                {"toolUse": {"toolUseId": "tool-use-id-123", "name": "calculator", "input": '{"expression": "2+2"}'}}
            ],
        }
    ]

    tru_request = model.format_request(messages)
    exp_request = {
        "messages": [
            {
                "role": "assistant",
                "tool_calls": [
                    {
                        "function": {
                            "name": "calculator",
                            "arguments": '{"expression": "2+2"}',
                        }
                    }
                ],
            }
        ],
        "model": model_id,
        "options": {},
        "stream": True,
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_request_with_tool_result(model, model_id):
    messages: Messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "calculator",
                        "status": "success",
                        "content": [
                            {"text": "4"},
                            {"image": {"source": {"bytes": b"image"}}},
                            {"json": ["4"]},
                        ],
                    },
                },
                {
                    "text": "see results",
                },
            ],
        },
    ]

    tru_request = model.format_request(messages)
    exp_request = {
        "messages": [
            {
                "role": "tool",
                "content": "4",
            },
            {
                "role": "tool",
                "images": [b"image"],
            },
            {
                "role": "tool",
                "content": '["4"]',
            },
            {
                "role": "user",
                "content": "see results",
            },
        ],
        "model": model_id,
        "options": {},
        "stream": True,
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_request_with_unsupported_type(model):
    messages = [
        {
            "role": "user",
            "content": [{"unsupported": {}}],
        },
    ]

    with pytest.raises(TypeError, match="content_type=<unsupported> | unsupported type"):
        model.format_request(messages)


def test_format_request_with_tool_specs(model, messages, model_id):
    tool_specs = [
        {
            "name": "calculator",
            "description": "Calculate mathematical expressions",
            "inputSchema": {
                "json": {"type": "object", "properties": {"expression": {"type": "string"}}, "required": ["expression"]}
            },
        }
    ]

    tru_request = model.format_request(messages, tool_specs)
    exp_request = {
        "messages": [{"role": "user", "content": "test"}],
        "model": model_id,
        "options": {},
        "stream": True,
        "tools": [
            {
                "type": "function",
                "function": {
                    "name": "calculator",
                    "description": "Calculate mathematical expressions",
                    "parameters": {
                        "type": "object",
                        "properties": {"expression": {"type": "string"}},
                        "required": ["expression"],
                    },
                },
            }
        ],
    }

    assert tru_request == exp_request


def test_format_request_with_inference_config(model, messages, model_id):
    inference_config = {
        "max_tokens": 1,
        "stop_sequences": ["stop"],
        "temperature": 1,
        "top_p": 1,
    }

    model.update_config(**inference_config)
    tru_request = model.format_request(messages)
    exp_request = {
        "messages": [{"role": "user", "content": "test"}],
        "model": model_id,
        "options": {
            "num_predict": inference_config["max_tokens"],
            "temperature": inference_config["temperature"],
            "top_p": inference_config["top_p"],
            "stop": inference_config["stop_sequences"],
        },
        "stream": True,
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_request_with_options(model, messages, model_id):
    options = {"o1": 1}

    model.update_config(options=options)
    tru_request = model.format_request(messages)
    exp_request = {
        "messages": [{"role": "user", "content": "test"}],
        "model": model_id,
        "options": {"o1": 1},
        "stream": True,
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_chunk_message_start(model):
    event = {"chunk_type": "message_start"}

    tru_chunk = model.format_chunk(event)
    exp_chunk = {"messageStart": {"role": "assistant"}}

    assert tru_chunk == exp_chunk


def test_format_chunk_content_start_text(model):
    event = {"chunk_type": "content_start", "data_type": "text"}

    tru_chunk = model.format_chunk(event)
    exp_chunk = {"contentBlockStart": {"start": {}}}

    assert tru_chunk == exp_chunk


def test_format_chunk_content_start_tool(model):
    mock_function = unittest.mock.Mock()
    mock_function.function.name = "calculator"

    event = {"chunk_type": "content_start", "data_type": "tool", "data": mock_function}

    tru_chunk = model.format_chunk(event)
    tool_use = tru_chunk["contentBlockStart"]["start"]["toolUse"]

    assert tool_use["name"] == "calculator"
    assert tool_use["toolUseId"] != "calculator"
    assert len(tool_use["toolUseId"]) > 0


def test_format_chunk_content_delta_text(model):
    event = {"chunk_type": "content_delta", "data_type": "text", "data": "Hello"}

    tru_chunk = model.format_chunk(event)
    exp_chunk = {"contentBlockDelta": {"delta": {"text": "Hello"}}}

    assert tru_chunk == exp_chunk


def test_format_chunk_content_delta_tool(model):
    event = {
        "chunk_type": "content_delta",
        "data_type": "tool",
        "data": unittest.mock.Mock(function=unittest.mock.Mock(arguments={"expression": "2+2"})),
    }

    tru_chunk = model.format_chunk(event)
    exp_chunk = {"contentBlockDelta": {"delta": {"toolUse": {"input": json.dumps({"expression": "2+2"})}}}}

    assert tru_chunk == exp_chunk


def test_format_chunk_content_stop(model):
    event = {"chunk_type": "content_stop"}

    tru_chunk = model.format_chunk(event)
    exp_chunk = {"contentBlockStop": {}}

    assert tru_chunk == exp_chunk


def test_format_chunk_message_stop_end_turn(model):
    event = {"chunk_type": "message_stop", "data": "stop"}

    tru_chunk = model.format_chunk(event)
    exp_chunk = {"messageStop": {"stopReason": "end_turn"}}

    assert tru_chunk == exp_chunk


def test_format_chunk_message_stop_tool_use(model):
    event = {"chunk_type": "message_stop", "data": "tool_use"}

    tru_chunk = model.format_chunk(event)
    exp_chunk = {"messageStop": {"stopReason": "tool_use"}}

    assert tru_chunk == exp_chunk


def test_format_chunk_message_stop_length(model):
    event = {"chunk_type": "message_stop", "data": "length"}

    tru_chunk = model.format_chunk(event)
    exp_chunk = {"messageStop": {"stopReason": "max_tokens"}}

    assert tru_chunk == exp_chunk


def test_format_chunk_metadata(model):
    event = {
        "chunk_type": "metadata",
        "data": unittest.mock.Mock(eval_count=100, prompt_eval_count=50, total_duration=1000000),
    }

    tru_chunk = model.format_chunk(event)
    exp_chunk = {
        "metadata": {
            "usage": {
                "inputTokens": 50,
                "outputTokens": 100,
                "totalTokens": 150,
            },
            "metrics": {
                "latencyMs": 1,
            },
        },
    }

    assert tru_chunk == exp_chunk


@pytest.mark.parametrize(
    ("eval_count", "prompt_eval_count", "total_duration", "input_tokens", "output_tokens", "latency_ms"),
    [
        (None, None, None, 0, 0, 0),
        (100, None, 1000000, 0, 100, 1),
        (None, 50, 1000000, 50, 0, 1),
        (100, 50, None, 50, 100, 0),
    ],
    ids=["all-missing", "prompt-count-missing", "eval-count-missing", "duration-missing"],
)
def test_format_chunk_metadata_missing_counts(
    model, eval_count, prompt_eval_count, total_duration, input_tokens, output_tokens, latency_ms
):
    event = {
        "chunk_type": "metadata",
        "data": unittest.mock.Mock(
            eval_count=eval_count, prompt_eval_count=prompt_eval_count, total_duration=total_duration
        ),
    }

    tru_chunk = model.format_chunk(event)
    exp_chunk = {
        "metadata": {
            "usage": {
                "inputTokens": input_tokens,
                "outputTokens": output_tokens,
                "totalTokens": input_tokens + output_tokens,
            },
            "metrics": {
                "latencyMs": latency_ms,
            },
        },
    }

    assert tru_chunk == exp_chunk


def test_format_chunk_other(model):
    event = {"chunk_type": "other"}

    with pytest.raises(RuntimeError, match="chunk_type=<other> | unknown type"):
        model.format_chunk(event)


@pytest.mark.asyncio
async def test_stream(ollama_client, model, agenerator, alist, captured_warnings):
    mock_event = unittest.mock.Mock()
    mock_event.message.tool_calls = None
    mock_event.message.content = "Hello"
    mock_event.message.thinking = None
    mock_event.done_reason = "stop"
    mock_event.eval_count = 10
    mock_event.prompt_eval_count = 5
    mock_event.total_duration = 1000000  # 1ms in nanoseconds

    ollama_client.chat = unittest.mock.AsyncMock(return_value=agenerator([mock_event]))

    messages = [{"role": "user", "content": [{"text": "Hello"}]}]
    response = model.stream(messages)

    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {}}},
        {"contentBlockDelta": {"delta": {"text": "Hello"}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "end_turn"}},
        {
            "metadata": {
                "usage": {"inputTokens": 5, "outputTokens": 10, "totalTokens": 15},
                "metrics": {"latencyMs": 1},
            }
        },
    ]

    assert tru_events == exp_events
    expected_request = {
        "model": "m1",
        "messages": [{"role": "user", "content": "Hello"}],
        "options": {},
        "stream": True,
        "tools": [],
    }
    ollama_client.chat.assert_called_once_with(**expected_request)

    # Ensure no warnings emitted
    assert len(captured_warnings) == 0


@pytest.mark.asyncio
async def test_stream_empty_response(ollama_client, model, agenerator, alist):
    ollama_client.chat = unittest.mock.AsyncMock(return_value=agenerator([]))

    messages = [{"role": "user", "content": [{"text": "Hello"}]}]
    response = model.stream(messages)

    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "end_turn"}},
    ]

    assert tru_events == exp_events


@pytest.mark.asyncio
async def test_stream_thinking(ollama_client, model, agenerator, alist, captured_warnings):
    think_event = unittest.mock.Mock()
    think_event.message.tool_calls = None
    think_event.message.content = None
    think_event.message.thinking = "t1"
    think_event.done_reason = "stop"
    think_event.eval_count = 10
    think_event.prompt_eval_count = 5
    think_event.total_duration = 1000000  # 1ms in nanoseconds

    text_event = unittest.mock.Mock()
    text_event.message.tool_calls = None
    text_event.message.content = "Hello"
    text_event.message.thinking = None
    text_event.done_reason = "stop"
    text_event.eval_count = 10
    text_event.prompt_eval_count = 5
    text_event.total_duration = 1000000  # 1ms in nanoseconds

    ollama_client.chat = unittest.mock.AsyncMock(return_value=agenerator([think_event, think_event, text_event]))

    messages = [{"role": "user", "content": [{"text": "Hello"}]}]
    response = model.stream(messages)

    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {}}},
        {"contentBlockStart": {"start": {}}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "t1"}}}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "t1"}}}},
        {"contentBlockStop": {}},
        {"contentBlockDelta": {"delta": {"text": "Hello"}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "end_turn"}},
        {
            "metadata": {
                "usage": {"inputTokens": 5, "outputTokens": 10, "totalTokens": 15},
                "metrics": {"latencyMs": 1},
            }
        },
    ]

    assert tru_events == exp_events
    expected_request = {
        "model": "m1",
        "messages": [{"role": "user", "content": "Hello"}],
        "options": {},
        "stream": True,
        "tools": [],
    }
    ollama_client.chat.assert_called_once_with(**expected_request)

    # Ensure no warnings emitted
    assert len(captured_warnings) == 0


@pytest.mark.asyncio
async def test_stream_thinking_and_text_in_one_chunk(ollama_client, model, agenerator, alist):
    mixed_event = unittest.mock.Mock()
    mixed_event.message.tool_calls = None
    mixed_event.message.content = "Hel"
    mixed_event.message.thinking = "t1"

    text_event = unittest.mock.Mock()
    text_event.message.tool_calls = None
    text_event.message.content = "lo"
    text_event.message.thinking = None
    text_event.done_reason = "stop"
    text_event.eval_count = 10
    text_event.prompt_eval_count = 5
    text_event.total_duration = 1000000  # 1ms in nanoseconds

    ollama_client.chat = unittest.mock.AsyncMock(return_value=agenerator([mixed_event, text_event]))

    tru_events = await alist(model.stream([{"role": "user", "content": [{"text": "Hello"}]}]))
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {}}},
        {"contentBlockStart": {"start": {}}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "t1"}}}},
        {"contentBlockStop": {}},
        {"contentBlockDelta": {"delta": {"text": "Hel"}}},
        {"contentBlockDelta": {"delta": {"text": "lo"}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "end_turn"}},
        {
            "metadata": {
                "usage": {"inputTokens": 5, "outputTokens": 10, "totalTokens": 15},
                "metrics": {"latencyMs": 1},
            }
        },
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
async def test_stream_ends_while_thinking(ollama_client, model, agenerator, alist):
    think_event = unittest.mock.Mock()
    think_event.message.tool_calls = None
    think_event.message.content = ""
    think_event.message.thinking = "t1"
    think_event.done_reason = "length"
    think_event.eval_count = 10
    think_event.prompt_eval_count = 5
    think_event.total_duration = 1000000  # 1ms in nanoseconds

    ollama_client.chat = unittest.mock.AsyncMock(return_value=agenerator([think_event]))

    tru_events = await alist(model.stream([{"role": "user", "content": [{"text": "Hello"}]}]))
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {}}},
        {"contentBlockStart": {"start": {}}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "t1"}}}},
        {"contentBlockStop": {}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "max_tokens"}},
        {
            "metadata": {
                "usage": {"inputTokens": 5, "outputTokens": 10, "totalTokens": 15},
                "metrics": {"latencyMs": 1},
            }
        },
    ]
    assert tru_events == exp_events


@pytest.mark.asyncio
async def test_tool_choice_not_supported_warns(ollama_client, model, agenerator, alist, captured_warnings):
    """Test that non-None toolChoice emits warning for unsupported providers."""
    tool_choice = {"auto": {}}

    mock_event = unittest.mock.Mock()
    mock_event.message.tool_calls = None
    mock_event.message.content = "Hello"
    mock_event.message.thinking = None
    mock_event.done_reason = "stop"
    mock_event.eval_count = 10
    mock_event.prompt_eval_count = 5
    mock_event.total_duration = 1000000  # 1ms in nanoseconds

    ollama_client.chat = unittest.mock.AsyncMock(return_value=agenerator([mock_event]))

    messages = [{"role": "user", "content": [{"text": "Hello"}]}]
    await alist(model.stream(messages, tool_choice=tool_choice))

    assert len(captured_warnings) == 1
    assert "ToolChoice was provided to this provider but is not supported" in str(captured_warnings[0].message)


@pytest.mark.asyncio
async def test_stream_with_tool_calls(ollama_client, model, agenerator, alist):
    mock_event = unittest.mock.Mock()
    mock_tool_call = unittest.mock.Mock()
    mock_tool_call.function.name = "calculator"
    mock_tool_call.function.arguments = {"expression": "2+2"}
    mock_event.message.tool_calls = [mock_tool_call]
    mock_event.message.content = "I'll calculate that for you"
    mock_event.message.thinking = None
    mock_event.done_reason = "stop"
    mock_event.eval_count = 15
    mock_event.prompt_eval_count = 8
    mock_event.total_duration = 2000000  # 2ms in nanoseconds

    ollama_client.chat = unittest.mock.AsyncMock(return_value=agenerator([mock_event]))

    messages = [{"role": "user", "content": [{"text": "Calculate 2+2"}]}]
    response = model.stream(messages)

    tru_events = await alist(response)

    # Verify the tool use event has a unique ID (not equal to the tool name)
    tool_start_event = tru_events[2]
    tool_use = tool_start_event["contentBlockStart"]["start"]["toolUse"]
    assert tool_use["name"] == "calculator"
    assert tool_use["toolUseId"] != "calculator"

    # Verify all other events
    assert tru_events[0] == {"messageStart": {"role": "assistant"}}
    assert tru_events[1] == {"contentBlockStart": {"start": {}}}
    assert tru_events[3] == {"contentBlockDelta": {"delta": {"toolUse": {"input": '{"expression": "2+2"}'}}}}
    assert tru_events[4] == {"contentBlockStop": {}}
    assert tru_events[5] == {"contentBlockDelta": {"delta": {"text": "I'll calculate that for you"}}}
    assert tru_events[6] == {"contentBlockStop": {}}
    assert tru_events[7] == {"messageStop": {"stopReason": "tool_use"}}
    assert tru_events[8] == {
        "metadata": {
            "usage": {"inputTokens": 8, "outputTokens": 15, "totalTokens": 23},
            "metrics": {"latencyMs": 2},
        }
    }
    expected_request = {
        "model": "m1",
        "messages": [{"role": "user", "content": "Calculate 2+2"}],
        "options": {},
        "stream": True,
        "tools": [],
    }
    ollama_client.chat.assert_called_once_with(**expected_request)


@pytest.mark.asyncio
async def test_structured_output(ollama_client, model, test_output_model_cls, alist):
    messages = [{"role": "user", "content": [{"text": "Generate a person"}]}]

    mock_response = unittest.mock.Mock()
    mock_response.message.content = '{"name": "John", "age": 30}'

    ollama_client.chat = unittest.mock.AsyncMock(return_value=mock_response)

    stream = model.structured_output(test_output_model_cls, messages)
    events = await alist(stream)

    tru_result = events[-1]
    exp_result = {"output": test_output_model_cls(name="John", age=30)}
    assert tru_result == exp_result


def _ollama_response(content):
    response = unittest.mock.Mock()
    response.message.content = content
    return response


class _PersonWithNestedPayload(pydantic.BaseModel):
    name: str = ""
    age: int = 0
    payload: dict | None = None

    @pydantic.model_validator(mode="before")
    @classmethod
    def _parse_payload(cls, data):
        if isinstance(data, dict) and isinstance(data.get("payload"), str):
            data = {**data, "payload": cls.model_validate_json(data["payload"]).model_dump()}
        return data


@pytest.mark.asyncio
async def test_structured_output_single_document_logs_nothing(
    ollama_client, model, test_output_model_cls, alist, caplog
):
    ollama_client.chat = unittest.mock.AsyncMock(return_value=_ollama_response('{"name":"John","age":30}'))
    messages = [{"role": "user", "content": [{"text": "Generate a person"}]}]

    with caplog.at_level("WARNING", logger="strands.models.ollama"):
        events = await alist(model.structured_output(test_output_model_cls, messages))

    assert events[-1] == {"output": test_output_model_cls(name="John", age=30)}
    assert caplog.records == []


@pytest.mark.asyncio
async def test_structured_output_nested_validator_error_raises(ollama_client, model, caplog):
    # the validator's ValidationError carries the nested string as its input, which is itself a repeated document
    content = json.dumps({"payload": '{"name":"Jane","age":31}{"name":"Jane","age":31}', "name": 5})
    ollama_client.chat = unittest.mock.AsyncMock(return_value=_ollama_response(content))
    messages = [{"role": "user", "content": [{"text": "Generate a person"}]}]

    with caplog.at_level("WARNING", logger="strands.models.ollama"):
        with pytest.raises(ValueError, match="Failed to parse or load content into model"):
            await anext(model.structured_output(_PersonWithNestedPayload, messages))

    assert caplog.records == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("content", "document_count"),
    [
        ('{"name":"John","age":30}\n{"name":"John","age":30}', 2),
        (' {"name": "John", "age": 30} {"age":30,"name":"John"}\n{"name":"John","age":30}\n', 3),
    ],
)
async def test_structured_output_repeated_document(
    ollama_client, model, test_output_model_cls, alist, caplog, content, document_count
):
    ollama_client.chat = unittest.mock.AsyncMock(return_value=_ollama_response(content))
    messages = [{"role": "user", "content": [{"text": "Generate a person"}]}]

    with caplog.at_level("WARNING", logger="strands.models.ollama"):
        events = await alist(model.structured_output(test_output_model_cls, messages))

    assert events[-1] == {"output": test_output_model_cls(name="John", age=30)}
    assert [record.getMessage() for record in caplog.records] == [
        f"document_count=<{document_count}> | Ollama returned the structured output repeated"
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("content", "error"),
    [
        ('{"name":"John","age":30}\n{"name":"Jane","age":31}', "Invalid JSON: trailing characters"),
        ('{"name":"John","age":30} trailing', "Invalid JSON: trailing characters"),
        ('{"name":"John","age":"thirty"}\n{"name":"John","age":"thirty"}', "Input should be a valid integer"),
        pytest.param(
            '{"name":"John","age":30}\n' + "[" * 100_000 + "]" * 100_000,
            "Invalid JSON: trailing characters",
            id="deeply-nested-repeat",
        ),
        pytest.param('{"a":' * 100_000 + "1" + "}" * 100_000, "recursion limit exceeded", id="deeply-nested"),
    ],
)
async def test_structured_output_invalid_content_raises(
    ollama_client, model, test_output_model_cls, caplog, content, error
):
    ollama_client.chat = unittest.mock.AsyncMock(return_value=_ollama_response(content))
    messages = [{"role": "user", "content": [{"text": "Generate a person"}]}]

    with caplog.at_level("WARNING", logger="strands.models.ollama"):
        with pytest.raises(ValueError, match=f"(?s)Failed to parse or load content into model: .*{error}") as raised:
            await anext(model.structured_output(test_output_model_cls, messages))

    assert isinstance(raised.value.__cause__, pydantic.ValidationError)
    assert caplog.records == []


@pytest.mark.asyncio
async def test_structured_output_shows_the_schema_to_the_model(ollama_client, model, alist):
    class Person(pydantic.BaseModel):
        name: str = pydantic.Field(description="NAME-MARKER")

    mock_response = unittest.mock.Mock()
    mock_response.message.content = '{"name": "John"}'
    ollama_client.chat = unittest.mock.AsyncMock(return_value=mock_response)

    await alist(model.structured_output(Person, [{"role": "user", "content": [{"text": "hi"}]}], system_prompt="SYS"))

    request = ollama_client.chat.call_args.kwargs
    exp_system = f"SYS\n\nRespond with JSON that matches this JSON schema:\n{json.dumps(Person.model_json_schema())}"
    assert (request["messages"][0], request["format"]) == (
        {"role": "system", "content": exp_system},
        Person.model_json_schema(),
    )


def test_config_validation_warns_on_unknown_keys(ollama_client, captured_warnings):
    """Test that unknown config keys emit a warning."""
    OllamaModel("http://localhost:11434", model_id="test-model", invalid_param="test")

    assert len(captured_warnings) == 1
    assert "Invalid configuration parameters" in str(captured_warnings[0].message)
    assert "invalid_param" in str(captured_warnings[0].message)


def test_update_config_validation_warns_on_unknown_keys(model, captured_warnings):
    """Test that update_config warns on unknown keys."""
    model.update_config(wrong_param="test")

    assert len(captured_warnings) == 1
    assert "Invalid configuration parameters" in str(captured_warnings[0].message)
    assert "wrong_param" in str(captured_warnings[0].message)


def test_format_request_filters_s3_source_image(model, caplog):
    """Test that images with Location sources are filtered out with warning."""
    caplog.set_level(logging.WARNING, logger="strands.models.ollama")

    messages = [
        {
            "role": "user",
            "content": [
                {"text": "look at this image"},
                {
                    "image": {
                        "format": "png",
                        "source": {"location": {"type": "s3", "uri": "s3://my-bucket/image.png"}},
                    },
                },
            ],
        },
    ]

    request = model.format_request(messages)

    # Image with S3 source should be filtered, text should remain
    formatted_messages = request["messages"]
    user_message = formatted_messages[0]
    assert user_message["content"] == "look at this image"
    assert "images" not in user_message or user_message.get("images") == []
    assert "Location sources are not supported by Ollama" in caplog.text


def test_format_request_filters_location_source_document(model, caplog):
    """Test that documents with Location sources are filtered out with warning."""
    caplog.set_level(logging.WARNING, logger="strands.models.ollama")

    messages = [
        {
            "role": "user",
            "content": [
                {"text": "analyze this document"},
                {
                    "document": {
                        "format": "pdf",
                        "name": "report.pdf",
                        "source": {"location": {"type": "s3", "uri": "s3://my-bucket/report.pdf"}},
                    },
                },
                {
                    "document": {
                        "format": "pdf",
                        "name": "report.pdf",
                        "source": {"location": {"type": "s3", "uri": "s3://my-bucket/report.pdf"}},
                    },
                },
            ],
        },
    ]

    request = model.format_request(messages)

    # Document with S3 source should be filtered, text should remain
    formatted_messages = request["messages"]
    user_message = formatted_messages[0]
    assert user_message["content"] == "analyze this document"
    assert "Location sources are not supported by Ollama" in caplog.text


def test_tool_use_id_is_unique_and_not_tool_name(model):
    """Test that toolUseId is a unique UUID, not the tool name."""
    mock_function = unittest.mock.Mock()
    mock_function.function.name = "calculator"

    event = {"chunk_type": "content_start", "data_type": "tool", "data": mock_function}

    chunk1 = model.format_chunk(event)
    chunk2 = model.format_chunk(event)

    tool_use1 = chunk1["contentBlockStart"]["start"]["toolUse"]
    tool_use2 = chunk2["contentBlockStart"]["start"]["toolUse"]

    # toolUseId should not equal the tool name
    assert tool_use1["toolUseId"] != "calculator"
    assert tool_use2["toolUseId"] != "calculator"

    # toolUseId should be unique across calls
    assert tool_use1["toolUseId"] != tool_use2["toolUseId"]

    # toolUseId should follow the tooluse_<24-hex> convention used by other providers
    assert re.fullmatch(r"tooluse_[0-9a-f]{24}", tool_use1["toolUseId"])
    assert re.fullmatch(r"tooluse_[0-9a-f]{24}", tool_use2["toolUseId"])

    # name should still be correct
    assert tool_use1["name"] == "calculator"
    assert tool_use2["name"] == "calculator"


def test_format_request_uses_tool_name_not_tool_use_id(model, model_id):
    """Test that format_request uses the 'name' field, not 'toolUseId', for the function name."""
    messages = [
        {
            "role": "assistant",
            "content": [
                {
                    "toolUse": {
                        "toolUseId": "unique-id-abc-123",
                        "name": "calculator",
                        "input": '{"expression": "1+1"}',
                    }
                }
            ],
        }
    ]

    request = model.format_request(messages)
    tool_call = request["messages"][0]["tool_calls"][0]

    # The function name in the request must come from "name", not "toolUseId"
    assert tool_call["function"]["name"] == "calculator"
    assert tool_call["function"]["name"] != "unique-id-abc-123"


@pytest.mark.asyncio
async def test_stream_context_overflow_error_on_request(ollama_client, model, alist):
    error = ollama.ResponseError("request exceeds the available context size (2048 tokens), try increasing it")
    ollama_client.chat = unittest.mock.AsyncMock(side_effect=error)

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(ContextWindowOverflowException) as exc_info:
        await alist(model.stream(messages))

    assert "exceeds the available context size" in str(exc_info.value)
    assert exc_info.value.__cause__ == error


@pytest.mark.asyncio
async def test_stream_context_overflow_error_during_iteration(ollama_client, model, alist):
    error = ollama.ResponseError("the prompt is longer than the context length currently available to the model")

    async def overflowing_stream():
        raise error
        yield  # pragma: no cover - generator never yields

    ollama_client.chat = unittest.mock.AsyncMock(return_value=overflowing_stream())

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(ContextWindowOverflowException) as exc_info:
        await alist(model.stream(messages))

    assert "the prompt is longer than the context length" in str(exc_info.value)
    assert exc_info.value.__cause__ == error


@pytest.mark.asyncio
async def test_stream_non_overflow_response_error_propagates(ollama_client, model, alist):
    error = ollama.ResponseError("model 'm1' not found")
    ollama_client.chat = unittest.mock.AsyncMock(side_effect=error)

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(ollama.ResponseError, match="not found"):
        await alist(model.stream(messages))


@pytest.mark.asyncio
async def test_structured_output_context_overflow_error(ollama_client, model, test_output_model_cls, alist):
    error = ollama.ResponseError("request exceeds the available context size (2048 tokens), try increasing it")
    ollama_client.chat = unittest.mock.AsyncMock(side_effect=error)

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(ContextWindowOverflowException) as exc_info:
        await alist(model.structured_output(test_output_model_cls, messages))

    assert "exceeds the available context size" in str(exc_info.value)
    assert exc_info.value.__cause__ == error


@pytest.mark.asyncio
async def test_structured_output_non_overflow_response_error_propagates(
    ollama_client, model, test_output_model_cls, alist
):
    error = ollama.ResponseError("model 'm1' not found")
    ollama_client.chat = unittest.mock.AsyncMock(side_effect=error)

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(ollama.ResponseError, match="not found"):
        await alist(model.structured_output(test_output_model_cls, messages))


def test_cache_config_round_trips(host, model_id, captured_warnings):
    """cache_config is a valid config field and survives get_config/update_config unchanged."""
    cache_config = CacheConfig()
    model = OllamaModel(host, model_id=model_id, cache_config=cache_config)

    assert model.get_config()["cache_config"] is cache_config

    updated = CacheConfig()
    model.update_config(cache_config=updated)
    assert model.get_config()["cache_config"] is updated

    assert not any("Invalid configuration parameters" in str(warning.message) for warning in captured_warnings)


def test_cache_config_default_is_silent_and_not_routed(host, model_id, messages, captured_warnings):
    """A CacheConfig whose fields are all default warns about nothing and never reaches the request."""
    model = OllamaModel(host, model_id=model_id, cache_config=CacheConfig(strategy="auto"))

    request = model.format_request(messages)

    assert "cache_config" not in request
    assert not any("have no effect" in str(warning.message) for warning in captured_warnings)


@pytest.mark.parametrize(
    ("cache_config", "field"),
    [
        (CacheConfig(strategy="anthropic"), "strategy"),
        (CacheConfig(ttl="1h"), "ttl"),
        (CacheConfig(system_prompt_ttl="1h"), "system_prompt_ttl"),
        (CacheConfig(cache_key="tenant-42"), "cache_key"),
        (CacheConfig(tools_ttl=True), "tools_ttl"),
    ],
)
def test_cache_config_unsupported_field_warns_and_is_not_routed(host, model_id, messages, cache_config, field):
    """Ollama honors no cache field: a non-default field warns (naming the provider) and never reaches the request."""
    model = OllamaModel(host, model_id=model_id, cache_config=cache_config)

    with pytest.warns(UserWarning, match=rf"fields \['{field}'\] have no effect on Ollama"):
        request = model.format_request(messages)

    assert "cache_config" not in request


@pytest.mark.parametrize("keep_alive", [0, 0.0, -1, "0", "5m"])
def test_format_request_preserves_explicit_keep_alive(keep_alive):
    model = OllamaModel("http://localhost:11434", model_id="test", keep_alive=keep_alive)
    request = model.format_request([{"role": "user", "content": [{"text": "hello"}]}])
    assert request["keep_alive"] == keep_alive


@pytest.mark.parametrize("config", [{}, {"keep_alive": None}])
def test_format_request_omits_unset_keep_alive(config):
    model = OllamaModel("http://localhost:11434", model_id="test", **config)
    request = model.format_request([{"role": "user", "content": [{"text": "hello"}]}])
    assert "keep_alive" not in request


def test_format_request_logs_skipped_blocks_once_per_request(model, caplog):
    caplog.set_level(logging.WARNING, logger="strands.models.ollama")
    s3_image = {"image": {"format": "png", "source": {"location": {"type": "s3", "uri": "s3://bucket/key.png"}}}}
    messages = []
    for turn in range(3):
        messages.append({"role": "user", "content": [{"text": "look"}, s3_image]})
        messages.append({"role": "assistant", "content": [{"text": f"answer {turn}"}]})

    model.format_request(messages)

    messages_logged = [record.getMessage() for record in caplog.records]
    assert len(messages_logged) == 1
    assert "count=<3> | Location sources are not supported by Ollama" in messages_logged[0]


def test_format_request_skips_reasoning_content(model, caplog):
    """Reasoning blocks in history are skipped with one log per request instead of raising TypeError (#5804)."""
    caplog.set_level(logging.WARNING, logger="strands.models.ollama")
    reasoning_turn = {
        "role": "assistant",
        "content": [{"reasoningContent": {"reasoningText": {"text": "7 x 13", "signature": "sig"}}}, {"text": "No"}],
    }
    messages = [{"role": "user", "content": [{"text": "Is 91 prime?"}]}, reasoning_turn, reasoning_turn]

    tru_messages = model.format_request(messages)["messages"]
    exp_messages = [
        {"role": "user", "content": "Is 91 prime?"},
        {"role": "assistant", "content": "No"},
        {"role": "assistant", "content": "No"},
    ]
    assert tru_messages == exp_messages

    messages_logged = [record.getMessage() for record in caplog.records]
    assert len(messages_logged) == 1
    assert "count=<2> | reasoningContent is not supported" in messages_logged[0]
