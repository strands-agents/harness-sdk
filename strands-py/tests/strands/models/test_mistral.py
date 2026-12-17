import base64
import copy
import logging
import unittest.mock

import httpx
import pydantic
import pytest
from mistralai.client.errors import SDKError
from mistralai.client.models import UserMessage

import strands
from strands.agent import AgentMetadata
from strands.models import CacheConfig
from strands.models.mistral import MistralModel
from strands.types.exceptions import ContextWindowOverflowException, ModelThrottledException

PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
IMAGE = {"image": {"format": "png", "source": {"bytes": base64.b64decode(PNG_BASE64)}}}
IMAGE_CHUNK = {"type": "image_url", "image_url": f"data:image/png;base64,{PNG_BASE64}"}


@pytest.fixture
def mistral_client():
    with unittest.mock.patch.object(strands.models.mistral, "Mistral") as mock_client_cls:
        mock_client = unittest.mock.AsyncMock()
        mock_client_cls.return_value.__aenter__.return_value = mock_client
        yield mock_client


@pytest.fixture
def model_id():
    return "mistral-large-latest"


@pytest.fixture
def max_tokens():
    return 100


@pytest.fixture
def model(model_id, max_tokens):
    return MistralModel(model_id=model_id, max_tokens=max_tokens)


@pytest.fixture
def tool_use_messages():
    return [
        {
            "role": "assistant",
            "content": [
                {
                    "toolUse": {
                        "toolUseId": "calc_123",
                        "name": "calculator",
                        "input": {"expression": "2+2"},
                    },
                },
            ],
        }
    ]


@pytest.fixture
def system_prompt():
    return "You are a helpful assistant"


@pytest.fixture
def test_output_model_cls():
    class TestOutputModel(pydantic.BaseModel):
        name: str
        age: int

    return TestOutputModel


def test__init__model_configs(mistral_client, model_id, max_tokens):
    _ = mistral_client

    model = MistralModel(model_id=model_id, max_tokens=max_tokens, temperature=0.7)

    actual_temperature = model.get_config().get("temperature")
    exp_temperature = 0.7

    assert actual_temperature == exp_temperature


def test__init__auto_populates_context_window_limit(mistral_client):
    _ = mistral_client

    model = MistralModel(model_id="mistral-large-latest", max_tokens=1)

    assert model.get_config().get("context_window_limit") == 1_048_576


def test__init__explicit_context_window_limit_not_overridden(mistral_client):
    _ = mistral_client

    model = MistralModel(model_id="mistral-large-latest", max_tokens=1, context_window_limit=100_000)

    assert model.get_config().get("context_window_limit") == 100_000


def test__init__unknown_model_no_context_window_limit(mistral_client):
    _ = mistral_client

    model = MistralModel(model_id="unknown-model", max_tokens=1)

    assert model.get_config().get("context_window_limit") is None


def test_update_config(model, model_id):
    model.update_config(model_id=model_id)

    actual_model_id = model.get_config().get("model_id")
    exp_model_id = model_id

    assert actual_model_id == exp_model_id


def test_format_request_default(model, messages, model_id):
    actual_request = model.format_request(messages)
    exp_request = {
        "model": model_id,
        "messages": [{"role": "user", "content": "test"}],
        "max_tokens": 100,
        "stream": True,
    }

    assert actual_request == exp_request


@pytest.mark.parametrize(
    "contents, exp_content",
    [
        ([IMAGE], [IMAGE_CHUNK]),
        (
            [{"text": "Describe this"}, IMAGE],
            [{"type": "text", "text": "Describe this"}, IMAGE_CHUNK],
        ),
        (
            [{"text": "Before"}, IMAGE, {"text": "After"}],
            [{"type": "text", "text": "Before"}, IMAGE_CHUNK, {"type": "text", "text": "After"}],
        ),
        ([IMAGE, {"text": "After"}], [IMAGE_CHUNK, {"type": "text", "text": "After"}]),
        ([IMAGE, IMAGE], [IMAGE_CHUNK, IMAGE_CHUNK]),
        (
            [{"text": "First"}, {"text": "Second"}, IMAGE],
            [{"type": "text", "text": "First"}, {"type": "text", "text": "Second"}, IMAGE_CHUNK],
        ),
        ([{"text": "First"}, {"text": "Second"}], "First Second"),
    ],
    ids=["image-only", "text-image", "text-image-text", "image-text", "two-images", "text-text-image", "text-only"],
)
def test_format_request_preserves_image_blocks(contents, exp_content):
    """Image blocks retain their position in the provider request (#4197)."""
    model = MistralModel(api_key="test-key", model_id="pixtral-12b-latest")
    messages = [{"role": "user", "content": copy.deepcopy(contents)}]
    original_messages = copy.deepcopy(messages)

    tru_request = model.format_request(messages)
    exp_request = {
        "model": "pixtral-12b-latest",
        "messages": [{"role": "user", "content": exp_content}],
        "stream": True,
    }

    assert tru_request == exp_request
    assert messages == original_messages
    UserMessage.model_validate(tru_request["messages"][0])


def test_cache_config_round_trips(model_id, max_tokens, captured_warnings):
    """cache_config is a valid config field and survives get_config/update_config unchanged."""
    cache_config = CacheConfig(cache_key="tenant-42")
    model = MistralModel(model_id=model_id, max_tokens=max_tokens, cache_config=cache_config)

    assert model.get_config()["cache_config"] is cache_config

    updated = CacheConfig(cache_key="tenant-99")
    model.update_config(cache_config=updated)
    assert model.get_config()["cache_config"] is updated

    assert not any("Invalid configuration parameters" in str(warning.message) for warning in captured_warnings)


def test_cache_key_maps_to_prompt_cache_key(model_id, max_tokens, messages):
    """Mistral is key-routed: cache_config.cache_key maps to the request's prompt_cache_key."""
    model = MistralModel(model_id=model_id, max_tokens=max_tokens, cache_config=CacheConfig(cache_key="tenant-42"))

    request = model.format_request(messages)

    assert request["prompt_cache_key"] == "tenant-42"


def test_prompt_cache_key_absent_when_unset(model_id, max_tokens, messages):
    """A cache_config without cache_key adds no prompt_cache_key to the request."""
    model = MistralModel(model_id=model_id, max_tokens=max_tokens, cache_config=CacheConfig())

    request = model.format_request(messages)

    assert "prompt_cache_key" not in request


def test_cache_key_derived_from_agent_session(model_id, max_tokens, messages):
    """With no configured cache_key, the routing key falls back to strands-<session_id>."""
    model = MistralModel(model_id=model_id, max_tokens=max_tokens, cache_config=CacheConfig())

    request = model.format_request(messages, agent_metadata=AgentMetadata(session_id="s1"))

    assert request["prompt_cache_key"] == "strands-s1"


def test_configured_cache_key_wins_over_agent_session(model_id, max_tokens, messages):
    """A configured cache_key takes precedence over the derived session key."""
    model = MistralModel(model_id=model_id, max_tokens=max_tokens, cache_config=CacheConfig(cache_key="tenant-42"))

    request = model.format_request(messages, agent_metadata=AgentMetadata(session_id="s1"))

    assert request["prompt_cache_key"] == "tenant-42"


def test_false_cache_key_opts_out_of_agent_session(model_id, max_tokens, messages):
    """cache_key=False is an explicit opt-out: no key is emitted even with a session to derive from."""
    model = MistralModel(model_id=model_id, max_tokens=max_tokens, cache_config=CacheConfig(cache_key=False))

    request = model.format_request(messages, agent_metadata=AgentMetadata(session_id="s1"))

    assert "prompt_cache_key" not in request


def test_agent_session_without_id_yields_no_cache_key(model_id, max_tokens, messages):
    """An agent without a session id (no session manager) derives no routing key."""
    model = MistralModel(model_id=model_id, max_tokens=max_tokens, cache_config=CacheConfig())

    request = model.format_request(messages, agent_metadata=AgentMetadata(session_id=None))

    assert "prompt_cache_key" not in request


def test_ttl_is_ignored_and_warned(model_id, max_tokens, messages):
    """Mistral has no retention control: ttl is dropped with a warning, never sent to the wire."""
    model = MistralModel(model_id=model_id, max_tokens=max_tokens, cache_config=CacheConfig(cache_key="k", ttl="1h"))

    with pytest.warns(UserWarning, match=r"fields \['ttl'\] have no effect"):
        request = model.format_request(messages)

    assert request["prompt_cache_key"] == "k"
    assert "prompt_cache_retention" not in request


def test_placement_fields_are_no_ops_warned(model_id, max_tokens, messages):
    """strategy / system_prompt_ttl are placement controls Mistral cannot honor; they warn."""
    model = MistralModel(
        model_id=model_id, max_tokens=max_tokens, cache_config=CacheConfig(strategy="anthropic", cache_key="k")
    )

    with pytest.warns(UserWarning, match=r"fields \['strategy'\] have no effect"):
        request = model.format_request(messages)

    assert request["prompt_cache_key"] == "k"


def test_format_request_with_temperature(model, messages, model_id):
    model.update_config(temperature=0.8)

    actual_request = model.format_request(messages)
    exp_request = {
        "model": model_id,
        "messages": [{"role": "user", "content": "test"}],
        "max_tokens": 100,
        "temperature": 0.8,
        "stream": True,
    }

    assert actual_request == exp_request


def test_format_request_with_system_prompt(model, messages, model_id, system_prompt):
    actual_request = model.format_request(messages, system_prompt=system_prompt)
    exp_request = {
        "model": model_id,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": "test"},
        ],
        "max_tokens": 100,
        "stream": True,
    }

    assert actual_request == exp_request


def test_format_request_with_tool_use_preserves_non_ascii(model, model_id):
    messages = [
        {
            "role": "assistant",
            "content": [{"toolUse": {"toolUseId": "c1", "name": "search", "input": {"query": "東京"}}}],
        },
    ]

    actual_request = model.format_request(messages)
    exp_request = {
        "model": model_id,
        "messages": [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "function": {
                            "name": "search",
                            "arguments": '{"query": "東京"}',
                        },
                        "id": "c1",
                        "type": "function",
                    }
                ],
            }
        ],
        "max_tokens": 100,
        "stream": True,
    }

    assert actual_request == exp_request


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

    actual_request = model.format_request(messages)
    exp_request = {
        "model": model_id,
        "messages": [
            {
                "role": "tool",
                "content": '{"city": "東京"}',
                "tool_call_id": "c1",
            }
        ],
        "max_tokens": 100,
        "stream": True,
    }

    assert actual_request == exp_request


def test_format_request_with_tool_use(model, model_id):
    messages = [
        {
            "role": "assistant",
            "content": [
                {
                    "toolUse": {
                        "toolUseId": "calc_123",
                        "name": "calculator",
                        "input": {"expression": "2+2"},
                    },
                },
            ],
        },
    ]

    actual_request = model.format_request(messages)
    exp_request = {
        "model": model_id,
        "messages": [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "function": {
                            "name": "calculator",
                            "arguments": '{"expression": "2+2"}',
                        },
                        "id": "calc_123",
                        "type": "function",
                    }
                ],
            }
        ],
        "max_tokens": 100,
        "stream": True,
    }

    assert actual_request == exp_request


def test_format_request_with_tool_result(model, model_id):
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "calc_123",
                        "status": "success",
                        "content": [{"text": "4"}, {"json": {"result": 4}}],
                    }
                }
            ],
        }
    ]

    actual_request = model.format_request(messages)
    exp_request = {
        "model": model_id,
        "messages": [
            {
                "role": "tool",
                "content": '4\n{"result": 4}',
                "tool_call_id": "calc_123",
            }
        ],
        "max_tokens": 100,
        "stream": True,
    }

    assert actual_request == exp_request


def test_format_request_messages_keeps_reasoning_before_text(model):
    messages = [
        {"role": "user", "content": [{"text": "What time is it?"}]},
        {
            "role": "assistant",
            "content": [
                {"reasoningContent": {"reasoningText": {"text": "Check the clock."}}},
                {"text": "It is noon."},
            ],
        },
    ]

    tru_messages = model._format_request_messages(messages)
    exp_messages = [
        {"role": "user", "content": "What time is it?"},
        {
            "role": "assistant",
            "content": [
                {"type": "thinking", "thinking": [{"type": "text", "text": "Check the clock."}]},
                {"type": "text", "text": "It is noon."},
            ],
        },
    ]

    assert tru_messages == exp_messages


def test_format_request_messages_keeps_reasoning_only_assistant_message(model):
    messages = [
        {"role": "user", "content": [{"text": "Think first."}]},
        {"role": "assistant", "content": [{"reasoningContent": {"reasoningText": {"text": "Thinking."}}}]},
    ]

    tru_messages = model._format_request_messages(messages)
    exp_messages = [
        {"role": "user", "content": "Think first."},
        {"role": "assistant", "content": [{"type": "thinking", "thinking": [{"type": "text", "text": "Thinking."}]}]},
    ]

    assert tru_messages == exp_messages


@pytest.mark.parametrize("text_position", [None, "before", "after"])
def test_format_request_messages_orders_tool_results_before_injected_text(model, text_position):
    messages = [
        {"role": "user", "content": [{"text": "What is 2+2?"}]},
        {
            "role": "assistant",
            "content": [{"toolUse": {"toolUseId": "c1", "name": "calculator", "input": {"expression": "2+2"}}}],
        },
        {
            "role": "user",
            "content": [
                *([{"text": "Injected context"}] if text_position == "before" else []),
                {"toolResult": {"toolUseId": "c1", "status": "success", "content": [{"text": "4"}]}},
                *([{"text": "Injected context"}] if text_position == "after" else []),
            ],
        },
    ]

    tru_messages = model._format_request_messages(messages)
    exp_messages = [
        {"role": "user", "content": "What is 2+2?"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "function": {"name": "calculator", "arguments": '{"expression": "2+2"}'},
                    "id": "c1",
                    "type": "function",
                }
            ],
        },
        {"role": "tool", "content": "4", "tool_call_id": "c1"},
    ]
    if text_position:
        exp_messages.append({"role": "user", "content": "Injected context"})

    assert tru_messages == exp_messages


def test_format_request_with_tool_specs(model, messages, model_id):
    tool_specs = [
        {
            "name": "calculator",
            "description": "Calculate mathematical expressions",
            "inputSchema": {
                "json": {
                    "type": "object",
                    "properties": {"expression": {"type": "string"}},
                    "required": ["expression"],
                }
            },
        }
    ]

    actual_request = model.format_request(messages, tool_specs)
    exp_request = {
        "model": model_id,
        "messages": [{"role": "user", "content": "test"}],
        "max_tokens": 100,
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

    assert actual_request == exp_request


def test_format_request_with_all_optional_params(model, messages, model_id):
    model.update_config(
        temperature=0.7,
        top_p=0.9,
    )

    tool_specs = [
        {
            "name": "test_tool",
            "description": "A test tool",
            "inputSchema": {"json": {"type": "object"}},
        }
    ]

    actual_request = model.format_request(messages, tool_specs)
    exp_request = {
        "model": model_id,
        "messages": [{"role": "user", "content": "test"}],
        "max_tokens": 100,
        "temperature": 0.7,
        "top_p": 0.9,
        "stream": True,
        "tools": [
            {
                "type": "function",
                "function": {
                    "name": "test_tool",
                    "description": "A test tool",
                    "parameters": {"type": "object"},
                },
            }
        ],
    }

    assert actual_request == exp_request


def test_format_chunk_message_start(model):
    event = {"chunk_type": "message_start"}

    actual_chunk = model.format_chunk(event)
    exp_chunk = {"messageStart": {"role": "assistant"}}

    assert actual_chunk == exp_chunk


def test_format_chunk_content_start_text(model):
    event = {"chunk_type": "content_start", "data_type": "text"}

    actual_chunk = model.format_chunk(event)
    exp_chunk = {"contentBlockStart": {"start": {}}}

    assert actual_chunk == exp_chunk


def test_format_chunk_content_start_tool(model):
    mock_tool_call = unittest.mock.Mock()
    mock_tool_call.function.name = "calculator"
    mock_tool_call.id = "calc_123"

    event = {"chunk_type": "content_start", "data_type": "tool", "data": mock_tool_call}

    actual_chunk = model.format_chunk(event)
    exp_chunk = {"contentBlockStart": {"start": {"toolUse": {"name": "calculator", "toolUseId": "calc_123"}}}}

    assert actual_chunk == exp_chunk


def test_format_chunk_content_delta_text(model):
    event = {"chunk_type": "content_delta", "data_type": "text", "data": "Hello"}

    actual_chunk = model.format_chunk(event)
    exp_chunk = {"contentBlockDelta": {"delta": {"text": "Hello"}}}

    assert actual_chunk == exp_chunk


def test_format_chunk_content_delta_tool(model):
    event = {
        "chunk_type": "content_delta",
        "data_type": "tool",
        "data": '{"expression": "2+2"}',
    }

    actual_chunk = model.format_chunk(event)
    exp_chunk = {"contentBlockDelta": {"delta": {"toolUse": {"input": '{"expression": "2+2"}'}}}}

    assert actual_chunk == exp_chunk


def test_format_chunk_content_stop(model):
    event = {"chunk_type": "content_stop"}

    actual_chunk = model.format_chunk(event)
    exp_chunk = {"contentBlockStop": {}}

    assert actual_chunk == exp_chunk


def test_format_chunk_message_stop_end_turn(model):
    event = {"chunk_type": "message_stop", "data": "stop"}

    actual_chunk = model.format_chunk(event)
    exp_chunk = {"messageStop": {"stopReason": "end_turn"}}

    assert actual_chunk == exp_chunk


def test_format_chunk_message_stop_tool_use(model):
    event = {"chunk_type": "message_stop", "data": "tool_calls"}

    actual_chunk = model.format_chunk(event)
    exp_chunk = {"messageStop": {"stopReason": "tool_use"}}

    assert actual_chunk == exp_chunk


@pytest.mark.parametrize("finish_reason", ["length", "model_length"])
def test_format_chunk_message_stop_max_tokens(model, finish_reason):
    event = {"chunk_type": "message_stop", "data": finish_reason}

    actual_chunk = model.format_chunk(event)
    exp_chunk = {"messageStop": {"stopReason": "max_tokens"}}

    assert actual_chunk == exp_chunk


def test_format_chunk_metadata(model):
    mock_usage = unittest.mock.Mock()
    mock_usage.prompt_tokens = 100
    mock_usage.completion_tokens = 50
    mock_usage.total_tokens = 150

    event = {
        "chunk_type": "metadata",
        "data": mock_usage,
        "latency_ms": 250,
    }

    actual_chunk = model.format_chunk(event)
    exp_chunk = {
        "metadata": {
            "usage": {
                "inputTokens": 100,
                "outputTokens": 50,
                "totalTokens": 150,
            },
            "metrics": {
                "latencyMs": 250,
            },
        },
    }

    assert actual_chunk == exp_chunk


def test_format_chunk_metadata_no_latency(model):
    mock_usage = unittest.mock.Mock()
    mock_usage.prompt_tokens = 100
    mock_usage.completion_tokens = 50
    mock_usage.total_tokens = 150

    event = {
        "chunk_type": "metadata",
        "data": mock_usage,
    }

    actual_chunk = model.format_chunk(event)
    exp_chunk = {
        "metadata": {
            "usage": {
                "inputTokens": 100,
                "outputTokens": 50,
                "totalTokens": 150,
            },
            "metrics": {
                "latencyMs": 0,
            },
        },
    }

    assert actual_chunk == exp_chunk


def test_format_chunk_unknown(model):
    event = {"chunk_type": "unknown"}

    with pytest.raises(RuntimeError, match="chunk_type=<unknown> | unknown type"):
        model.format_chunk(event)


@pytest.mark.asyncio
async def test_stream(mistral_client, model, agenerator, alist, captured_warnings):
    mock_usage = unittest.mock.Mock()
    mock_usage.prompt_tokens = 100
    mock_usage.completion_tokens = 50
    mock_usage.total_tokens = 150

    mock_event = unittest.mock.Mock(
        data=unittest.mock.Mock(
            choices=[
                unittest.mock.Mock(
                    delta=unittest.mock.Mock(content="test stream", tool_calls=None),
                    finish_reason="end_turn",
                )
            ],
            usage=mock_usage,
        ),
    )

    mistral_client.chat.stream_async = unittest.mock.AsyncMock(return_value=agenerator([mock_event]))

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    response = model.stream(messages, None, None)

    # Consume the response
    await alist(response)

    expected_request = {
        "model": "mistral-large-latest",
        "messages": [{"role": "user", "content": "test"}],
        "max_tokens": 100,
        "stream": True,
    }

    mistral_client.chat.stream_async.assert_called_once_with(**expected_request)

    assert len(captured_warnings) == 0


@pytest.mark.asyncio
async def test_stream_derives_prompt_cache_key_from_agent_session(
    mistral_client, model_id, max_tokens, agenerator, alist
):
    """stream threads agent_metadata so the outbound request carries the derived routing key."""
    model = MistralModel(model_id=model_id, max_tokens=max_tokens, cache_config=CacheConfig())
    mock_event = unittest.mock.Mock(
        data=unittest.mock.Mock(
            choices=[
                unittest.mock.Mock(delta=unittest.mock.Mock(content="ok", tool_calls=None), finish_reason="end_turn")
            ],
            usage=unittest.mock.Mock(prompt_tokens=1, completion_tokens=1, total_tokens=2),
        ),
    )
    mistral_client.chat.stream_async = unittest.mock.AsyncMock(return_value=agenerator([mock_event]))

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    await alist(model.stream(messages, agent_metadata=AgentMetadata(session_id="s1")))

    _, call_kwargs = mistral_client.chat.stream_async.call_args
    assert call_kwargs["prompt_cache_key"] == "strands-s1"


@pytest.mark.asyncio
async def test_stream_no_usage(mistral_client, model, agenerator, alist):
    mock_event = unittest.mock.Mock(
        data=unittest.mock.Mock(
            choices=[
                unittest.mock.Mock(
                    delta=unittest.mock.Mock(content="test stream", tool_calls=None),
                    finish_reason="end_turn",
                )
            ],
            usage=None,
        ),
    )

    mistral_client.chat.stream_async = unittest.mock.AsyncMock(return_value=agenerator([mock_event]))

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    response = model.stream(messages, None, None)

    # Should complete without error and not yield a metadata chunk
    chunks = await alist(response)
    assert not any("metadata" in c for c in chunks if isinstance(c, dict))


@pytest.mark.asyncio
async def test_stream_with_tool_calls(mistral_client, model, agenerator, alist):
    from mistralai.client.models import FunctionCall, ToolCall

    def event(tool_calls, finish_reason=None):
        return unittest.mock.Mock(
            data=unittest.mock.Mock(
                choices=[
                    unittest.mock.Mock(
                        delta=unittest.mock.Mock(content=None, tool_calls=tool_calls), finish_reason=finish_reason
                    )
                ],
                usage=None,
            ),
        )

    events = [
        event([ToolCall(index=0, id="calc_1", function=FunctionCall(name="calculator", arguments='{"expression": '))]),
        event(
            [
                ToolCall(index=0, id="calc_1", function=FunctionCall(name="calculator", arguments='"2+2"}')),
                ToolCall(index=1, id="time_1", function=FunctionCall(name="current_time", arguments="{}")),
            ],
            finish_reason="tool_calls",
        ),
    ]
    mistral_client.chat.stream_async = unittest.mock.AsyncMock(return_value=agenerator(events))

    tru_chunks = await alist(model.stream([{"role": "user", "content": [{"text": "Calculate 2+2"}]}]))

    exp_chunks = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {"toolUse": {"name": "calculator", "toolUseId": "calc_1"}}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": '{"expression": '}}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": '"2+2"}'}}}},
        {"contentBlockStop": {}},
        {"contentBlockStart": {"start": {"toolUse": {"name": "current_time", "toolUseId": "time_1"}}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": "{}"}}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "tool_use"}},
    ]
    assert tru_chunks == exp_chunks


@pytest.mark.asyncio
async def test_stream_fragmented_tool_call_arguments(mistral_client, model, agenerator, alist):
    """Tool call argument fragments reach the tool use block carrying their id and name.

    Mistral streams a tool call's id and name only on the first delta; continuation deltas carry
    only the index and an arguments fragment, so the SDK fills their id with its default "null".
    """
    mock_function_start = unittest.mock.Mock()
    mock_function_start.name = "get_weather"
    mock_function_start.arguments = ""
    mock_tool_call_start = unittest.mock.Mock(index=0, function=mock_function_start, id="tc-1")

    mock_function_fragment_1 = unittest.mock.Mock()
    mock_function_fragment_1.name = ""
    mock_function_fragment_1.arguments = '{"location"'
    mock_tool_call_fragment_1 = unittest.mock.Mock(index=0, function=mock_function_fragment_1, id="null")

    mock_function_fragment_2 = unittest.mock.Mock()
    mock_function_fragment_2.name = ""
    mock_function_fragment_2.arguments = ': "Paris"}'
    mock_tool_call_fragment_2 = unittest.mock.Mock(index=0, function=mock_function_fragment_2, id="null")

    mock_usage = unittest.mock.Mock()
    mock_usage.prompt_tokens = 10
    mock_usage.completion_tokens = 5
    mock_usage.total_tokens = 15

    mock_event_1 = unittest.mock.Mock(
        data=unittest.mock.Mock(
            choices=[
                unittest.mock.Mock(
                    delta=unittest.mock.Mock(content="", tool_calls=[mock_tool_call_start]),
                    finish_reason=None,
                )
            ],
        ),
    )
    mock_event_2 = unittest.mock.Mock(
        data=unittest.mock.Mock(
            choices=[
                unittest.mock.Mock(
                    delta=unittest.mock.Mock(content=None, tool_calls=[mock_tool_call_fragment_1]),
                    finish_reason=None,
                )
            ],
        ),
    )
    mock_event_3 = unittest.mock.Mock(
        data=unittest.mock.Mock(
            choices=[
                unittest.mock.Mock(
                    delta=unittest.mock.Mock(content=None, tool_calls=[mock_tool_call_fragment_2]),
                    finish_reason="tool_calls",
                )
            ],
            usage=mock_usage,
        ),
    )

    mistral_client.chat.stream_async = unittest.mock.AsyncMock(
        return_value=agenerator([mock_event_1, mock_event_2, mock_event_3])
    )

    messages = [{"role": "user", "content": [{"text": "weather in Paris?"}]}]
    response = model.stream(messages, None, None)
    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {"toolUse": {"name": "get_weather", "toolUseId": "tc-1"}}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": ""}}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": '{"location"'}}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": ': "Paris"}'}}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "tool_use"}},
        {
            "metadata": {
                "usage": {"inputTokens": 10, "outputTokens": 5, "totalTokens": 15},
                "metrics": {"latencyMs": 0},
            }
        },
    ]

    assert tru_events == exp_events


@pytest.mark.asyncio
async def test_stream_fragmented_tool_call_arguments_multiple_tools(mistral_client, model, agenerator, alist):
    """Fragments of parallel tool calls are aggregated per tool, not merged into one bucket."""
    mock_function_1_start = unittest.mock.Mock()
    mock_function_1_start.name = "get_weather"
    mock_function_1_start.arguments = ""
    mock_tool_call_1_start = unittest.mock.Mock(index=0, function=mock_function_1_start, id="tc-1")

    mock_function_2_start = unittest.mock.Mock()
    mock_function_2_start.name = "get_time"
    mock_function_2_start.arguments = ""
    mock_tool_call_2_start = unittest.mock.Mock(index=1, function=mock_function_2_start, id="tc-2")

    mock_function_1_fragment = unittest.mock.Mock()
    mock_function_1_fragment.name = ""
    mock_function_1_fragment.arguments = '{"location": "Paris"}'
    mock_tool_call_1_fragment = unittest.mock.Mock(index=0, function=mock_function_1_fragment, id="null")

    mock_function_2_fragment = unittest.mock.Mock()
    mock_function_2_fragment.name = ""
    mock_function_2_fragment.arguments = '{"timezone": "UTC"}'
    mock_tool_call_2_fragment = unittest.mock.Mock(index=1, function=mock_function_2_fragment, id="null")

    mock_event_1 = unittest.mock.Mock(
        data=unittest.mock.Mock(
            choices=[
                unittest.mock.Mock(
                    delta=unittest.mock.Mock(content=None, tool_calls=[mock_tool_call_1_start, mock_tool_call_2_start]),
                    finish_reason=None,
                )
            ],
            usage=None,
        ),
    )
    mock_event_2 = unittest.mock.Mock(
        data=unittest.mock.Mock(
            choices=[
                unittest.mock.Mock(
                    delta=unittest.mock.Mock(
                        content=None, tool_calls=[mock_tool_call_1_fragment, mock_tool_call_2_fragment]
                    ),
                    finish_reason=None,
                )
            ],
            usage=None,
        ),
    )
    mock_event_3 = unittest.mock.Mock(
        data=unittest.mock.Mock(
            choices=[
                unittest.mock.Mock(
                    delta=unittest.mock.Mock(content=None, tool_calls=None),
                    finish_reason="tool_calls",
                )
            ],
            usage=None,
        ),
    )

    mistral_client.chat.stream_async = unittest.mock.AsyncMock(
        return_value=agenerator([mock_event_1, mock_event_2, mock_event_3])
    )

    messages = [{"role": "user", "content": [{"text": "weather and time in Paris?"}]}]
    response = model.stream(messages, None, None)
    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {"toolUse": {"name": "get_weather", "toolUseId": "tc-1"}}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": ""}}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": '{"location": "Paris"}'}}}},
        {"contentBlockStop": {}},
        {"contentBlockStart": {"start": {"toolUse": {"name": "get_time", "toolUseId": "tc-2"}}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": ""}}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": '{"timezone": "UTC"}'}}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "tool_use"}},
    ]

    assert tru_events == exp_events


@pytest.mark.asyncio
async def test_tool_choice_not_supported_warns(mistral_client, model, agenerator, alist, captured_warnings):
    tool_choice = {"auto": {}}

    mock_usage = unittest.mock.Mock()
    mock_usage.prompt_tokens = 100
    mock_usage.completion_tokens = 50
    mock_usage.total_tokens = 150

    mock_event = unittest.mock.Mock(
        data=unittest.mock.Mock(
            choices=[
                unittest.mock.Mock(
                    delta=unittest.mock.Mock(content="test stream", tool_calls=None),
                    finish_reason="end_turn",
                )
            ],
            usage=mock_usage,
        ),
    )

    mistral_client.chat.stream_async = unittest.mock.AsyncMock(return_value=agenerator([mock_event]))

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    response = model.stream(messages, None, None, tool_choice=tool_choice)

    # Consume the response
    await alist(response)

    assert len(captured_warnings) == 1
    assert "ToolChoice was provided to this provider but is not supported" in str(captured_warnings[0].message)


@pytest.mark.asyncio
async def test_stream_rate_limit_error(mistral_client, model, alist):
    error = SDKError("API error occurred", httpx.Response(429, text="Requests rate limit exceeded"))
    mistral_client.chat.stream_async.side_effect = error

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(ModelThrottledException) as exc_info:
        await alist(model.stream(messages))

    assert exc_info.value.__cause__ == error


@pytest.mark.asyncio
async def test_stream_bad_request_error(mistral_client, model, alist):
    error = SDKError("API error occurred", httpx.Response(400, text="Unable to generate a response"))
    mistral_client.chat.stream_async.side_effect = error

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(SDKError) as exc_info:
        await alist(model.stream(messages))

    assert exc_info.value == error


@pytest.mark.asyncio
async def test_stream_other_error(mistral_client, model, alist):
    mistral_client.chat.stream_async.side_effect = Exception("some other error")

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(Exception, match="some other error"):
        await alist(model.stream(messages))


@pytest.mark.asyncio
async def test_stream_context_overflow_error(mistral_client, model, alist):
    overflow_message = (
        "Prompt contains 152960 tokens and 0 draft tokens, too large for model with 131072 maximum context length"
    )
    error = Exception(overflow_message)
    mistral_client.chat.stream_async.side_effect = error

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(ContextWindowOverflowException) as exc_info:
        await alist(model.stream(messages))

    assert overflow_message in str(exc_info.value)
    assert exc_info.value.__cause__ == error


@pytest.mark.asyncio
async def test_structured_output_rate_limit_error(mistral_client, model, test_output_model_cls, alist):
    error = SDKError("API error occurred", httpx.Response(429, text="Requests rate limit exceeded"))
    mistral_client.chat.complete_async = unittest.mock.AsyncMock(side_effect=error)

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(ModelThrottledException) as exc_info:
        await alist(model.structured_output(test_output_model_cls, messages))

    assert exc_info.value.__cause__ == error


@pytest.mark.asyncio
async def test_structured_output_context_overflow_error(mistral_client, model, test_output_model_cls, alist):
    overflow_message = (
        "Prompt contains 152960 tokens and 0 draft tokens, too large for model with 131072 maximum context length"
    )
    error = Exception(overflow_message)
    mistral_client.chat.complete_async = unittest.mock.AsyncMock(side_effect=error)

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(ContextWindowOverflowException) as exc_info:
        await alist(model.structured_output(test_output_model_cls, messages))

    assert overflow_message in str(exc_info.value)
    assert exc_info.value.__cause__ == error


@pytest.mark.asyncio
async def test_structured_output_other_error(mistral_client, model, test_output_model_cls, alist):
    mistral_client.chat.complete_async = unittest.mock.AsyncMock(side_effect=Exception("some other error"))

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(Exception, match="some other error"):
        await alist(model.structured_output(test_output_model_cls, messages))


@pytest.mark.asyncio
async def test_structured_output_success(mistral_client, model, test_output_model_cls, alist):
    messages = [{"role": "user", "content": [{"text": "Extract data"}]}]

    mock_response = unittest.mock.Mock()
    mock_response.choices = [unittest.mock.Mock()]
    mock_response.choices[0].message.tool_calls = [unittest.mock.Mock()]
    mock_response.choices[0].message.tool_calls[0].function.arguments = '{"name": "John", "age": 30}'

    mistral_client.chat.complete_async = unittest.mock.AsyncMock(return_value=mock_response)

    stream = model.structured_output(test_output_model_cls, messages)
    events = await alist(stream)

    tru_result = events[-1]
    exp_result = {"output": test_output_model_cls(name="John", age=30)}
    assert tru_result == exp_result

    _, call_kwargs = mistral_client.chat.complete_async.call_args
    assert call_kwargs["stream"] is False


@pytest.mark.asyncio
async def test_structured_output_no_tool_calls(mistral_client, model, test_output_model_cls):
    mock_response = unittest.mock.Mock()
    mock_response.choices = [unittest.mock.Mock()]
    mock_response.choices[0].message.tool_calls = None

    mistral_client.chat.complete_async = unittest.mock.AsyncMock(return_value=mock_response)

    prompt = [{"role": "user", "content": [{"text": "Extract data"}]}]

    with pytest.raises(ValueError, match="No tool calls found in response"):
        stream = model.structured_output(test_output_model_cls, prompt)
        await anext(stream)


@pytest.mark.asyncio
async def test_structured_output_invalid_json(mistral_client, model, test_output_model_cls):
    mock_response = unittest.mock.Mock()
    mock_response.choices = [unittest.mock.Mock()]
    mock_response.choices[0].message.tool_calls = [unittest.mock.Mock()]
    mock_response.choices[0].message.tool_calls[0].function.arguments = "invalid json"

    mistral_client.chat.complete_async = unittest.mock.AsyncMock(return_value=mock_response)

    prompt = [{"role": "user", "content": [{"text": "Extract data"}]}]

    with pytest.raises(ValueError, match="Failed to parse tool call arguments into model"):
        stream = model.structured_output(test_output_model_cls, prompt)
        await anext(stream)


def test_config_validation_warns_on_unknown_keys(mistral_client, captured_warnings):
    """Test that unknown config keys emit a warning."""
    MistralModel(model_id="test-model", max_tokens=100, invalid_param="test")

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
    caplog.set_level(logging.WARNING, logger="strands.models.mistral")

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

    formatted_messages = model._format_request_messages(messages)

    # Image with S3 source should be filtered, text should remain
    user_content = formatted_messages[0]["content"]
    assert user_content == "look at this image"
    assert "Location sources are not supported by Mistral" in caplog.text


def test_format_request_skips_message_cache_point(model, caplog):
    caplog.set_level(logging.WARNING, logger="strands.models.mistral")
    messages = [{"role": "user", "content": [{"text": "durable prefix"}, {"cachePoint": {"type": "default"}}]}]

    formatted_messages = model._format_request_messages(messages)

    assert formatted_messages[0]["content"] == "durable prefix"
    assert "cachePoint content block is not supported by Mistral" in caplog.text


def test_format_request_filters_location_source_document(model, caplog):
    """Test that documents with Location sources are filtered out with warning."""
    caplog.set_level(logging.WARNING, logger="strands.models.mistral")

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

    formatted_messages = model._format_request_messages(messages)

    # Document with S3 source should be filtered, text should remain
    user_content = formatted_messages[0]["content"]
    assert user_content == "analyze this document"
    assert "Location sources are not supported by Mistral" in caplog.text


def test_format_request_logs_skipped_blocks_once_per_request(model, caplog):
    caplog.set_level(logging.WARNING, logger="strands.models.mistral")
    s3_image = {"image": {"format": "png", "source": {"location": {"type": "s3", "uri": "s3://bucket/key.png"}}}}
    messages = []
    for turn in range(3):
        messages.append({"role": "user", "content": [{"text": "look"}, s3_image, {"cachePoint": {"type": "default"}}]})
        messages.append({"role": "assistant", "content": [{"text": f"answer {turn}"}]})

    model.format_request(messages)

    messages_logged = [record.getMessage() for record in caplog.records]
    assert len(messages_logged) == 2
    assert "count=<3> | Location sources are not supported by Mistral" in messages_logged[0]
    assert "count=<3> | cachePoint content block is not supported by Mistral" in messages_logged[1]


def test_format_chunk_content_delta_reasoning(model):
    event = {"chunk_type": "content_delta", "data_type": "reasoning_content", "data": "Thinking"}

    tru_chunk = model.format_chunk(event)
    exp_chunk = {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "Thinking"}}}}

    assert tru_chunk == exp_chunk


@pytest.mark.asyncio
async def test_stream_splits_list_content_into_reasoning_and_text(mistral_client, model, agenerator, alist):
    """Reasoning models stream content as a list of ThinkChunk/TextChunk (#5032)."""
    from mistralai.client.models import TextChunk, ThinkChunk

    def event(content, finish_reason=None):
        return unittest.mock.Mock(
            data=unittest.mock.Mock(
                choices=[
                    unittest.mock.Mock(
                        delta=unittest.mock.Mock(content=content, tool_calls=None), finish_reason=finish_reason
                    )
                ],
                usage=None,
            ),
        )

    events = [
        event([ThinkChunk(thinking=[TextChunk(text="Check the "), TextChunk(text="time.")])]),
        event([ThinkChunk(thinking=[TextChunk(text=" Then answer.")])]),
        event([TextChunk(text="It is ")]),
        event("12:00", finish_reason="stop"),
    ]
    mistral_client.chat.stream_async = unittest.mock.AsyncMock(return_value=agenerator(events))

    tru_chunks = await alist(model.stream([{"role": "user", "content": [{"text": "time?"}]}]))

    exp_chunks = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {}}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "Check the time."}}}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": " Then answer."}}}},
        {"contentBlockStop": {}},
        {"contentBlockStart": {"start": {}}},
        {"contentBlockDelta": {"delta": {"text": "It is "}}},
        {"contentBlockDelta": {"delta": {"text": "12:00"}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "end_turn"}},
    ]
    assert tru_chunks == exp_chunks


@pytest.mark.asyncio
async def test_stream_non_streaming_splits_list_content_into_reasoning_and_text(
    mistral_client, model_id, max_tokens, alist
):
    """The non-streaming path receives the same list content on message.content (#5032)."""
    from mistralai.client.models import ReferenceChunk, TextChunk, ThinkChunk

    model = MistralModel(model_id=model_id, max_tokens=max_tokens, stream=False)
    message = unittest.mock.Mock(
        content=[
            ThinkChunk(thinking=[TextChunk(text="Reasoning.")]),
            ReferenceChunk(reference_ids=[1]),
            TextChunk(text="Answer."),
        ],
        tool_calls=None,
    )
    response = unittest.mock.Mock(choices=[unittest.mock.Mock(message=message, finish_reason="stop")], usage=None)
    mistral_client.chat.complete_async = unittest.mock.AsyncMock(return_value=response)

    tru_chunks = await alist(model.stream([{"role": "user", "content": [{"text": "q"}]}]))

    exp_chunks = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {}}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "Reasoning."}}}},
        {"contentBlockStop": {}},
        {"contentBlockStart": {"start": {}}},
        {"contentBlockDelta": {"delta": {"text": "Answer."}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "end_turn"}},
    ]
    assert tru_chunks == exp_chunks


@pytest.mark.asyncio
async def test_stream_non_streaming_model_length_is_max_tokens(mistral_client, model_id, max_tokens, alist):
    """A response cut off by the model's context window is truncated, not a normal end of turn."""
    model = MistralModel(model_id=model_id, max_tokens=max_tokens, stream=False)
    message = unittest.mock.Mock(content="The answer is", tool_calls=None)
    response = unittest.mock.Mock(
        choices=[unittest.mock.Mock(message=message, finish_reason="model_length")], usage=None
    )
    mistral_client.chat.complete_async = unittest.mock.AsyncMock(return_value=response)

    tru_chunks = await alist(model.stream([{"role": "user", "content": [{"text": "q"}]}]))

    assert tru_chunks[-1] == {"messageStop": {"stopReason": "max_tokens"}}
