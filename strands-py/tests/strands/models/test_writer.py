import asyncio
import json
import logging
import unittest.mock
from typing import Any

import httpx
import pydantic
import pytest
import writerai
from writerai.types.chat_completion_chunk import ChatCompletionChunk, Choice, ChoiceDelta
from writerai.types.shared.tool_call_streaming import Function, ToolCallStreaming

import strands
from strands.event_loop.streaming import process_stream
from strands.models import ModelInfo, ModelLimits
from strands.models.model import CacheConfig
from strands.models.writer import WriterModel
from strands.types._events import ModelStopReason
from strands.types.exceptions import ContextWindowOverflowException, ModelThrottledException


@pytest.fixture
def writer_client_cls():
    with unittest.mock.patch.object(strands.models.writer.writerai, "AsyncClient") as mock_client_cls:
        yield mock_client_cls


@pytest.fixture
def writer_client(writer_client_cls):
    mock_client = writer_client_cls.return_value
    mock_client.__aenter__.return_value = mock_client
    return mock_client


@pytest.fixture
def client_args():
    return {"api_key": "writer_api_key"}


@pytest.fixture
def model_id():
    return "palmyra-x5"


@pytest.fixture
def stream_options():
    return {"include_usage": True}


@pytest.fixture
def model(writer_client, model_id, stream_options, client_args):
    _ = writer_client

    return WriterModel(client_args, model_id=model_id, stream_options=stream_options)


@pytest.fixture
def system_prompt():
    return "System prompt"


@pytest.fixture
def test_output_model_cls():
    class TestOutputModel(pydantic.BaseModel):
        name: str

    return TestOutputModel


def test__init__(writer_client_cls, model_id, stream_options, client_args):
    model = WriterModel(client_args=client_args, model_id=model_id, stream_options=stream_options)

    config = model.get_config()
    exp_config = {"stream_options": stream_options, "model_id": model_id}

    assert config == exp_config

    writer_client_cls.assert_called_once_with(api_key=client_args.get("api_key", ""))


def test_update_config(model):
    model.update_config(model_id="palmyra-x4")

    model_id = model.get_config().get("model_id")

    assert model_id == "palmyra-x4"


def test_format_request_basic(model, messages, model_id, stream_options):
    request = model.format_request(messages)

    exp_request = {
        "stream": True,
        "messages": [{"role": "user", "content": [{"type": "text", "text": "test"}]}],
        "model": model_id,
        "stream_options": stream_options,
    }

    assert request == exp_request


def test_format_request_with_params(model, messages, model_id, stream_options):
    model.update_config(temperature=0.19)

    request = model.format_request(messages)
    exp_request = {
        "messages": [{"role": "user", "content": [{"type": "text", "text": "test"}]}],
        "model": model_id,
        "stream_options": stream_options,
        "temperature": 0.19,
        "stream": True,
    }

    assert request == exp_request


def test_format_request_with_system_prompt(model, messages, model_id, stream_options, system_prompt):
    request = model.format_request(messages, system_prompt=system_prompt)

    exp_request = {
        "messages": [
            {"content": "System prompt", "role": "system"},
            {"content": [{"text": "test", "type": "text"}], "role": "user"},
        ],
        "model": model_id,
        "stream_options": stream_options,
        "stream": True,
    }

    assert request == exp_request


def test_format_request_with_tool_use_preserves_non_ascii(model, model_id, stream_options):
    messages = [
        {
            "role": "assistant",
            "content": [{"toolUse": {"toolUseId": "c1", "name": "search", "input": {"query": "東京"}}}],
        },
    ]

    request = model.format_request(messages)
    exp_request = {
        "messages": [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "function": {"arguments": '{"query": "東京"}', "name": "search"},
                        "id": "c1",
                        "type": "function",
                    }
                ],
            },
        ],
        "model": model_id,
        "stream_options": stream_options,
        "stream": True,
    }

    assert request == exp_request


def test_format_request_with_tool_result_preserves_non_ascii(model, model_id, stream_options):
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

    request = model.format_request(messages)
    exp_request = {
        "messages": [
            {
                "role": "tool",
                "content": [{"text": '{"city": "東京"}', "type": "text"}],
                "tool_call_id": "c1",
            },
        ],
        "model": model_id,
        "stream_options": stream_options,
        "stream": True,
    }

    assert request == exp_request


def test_format_request_with_tool_use(model, model_id, stream_options):
    messages = [
        {
            "role": "assistant",
            "content": [
                {
                    "toolUse": {
                        "toolUseId": "c1",
                        "name": "calculator",
                        "input": {"expression": "2+2"},
                    },
                },
            ],
        },
    ]

    request = model.format_request(messages)
    exp_request = {
        "messages": [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "function": {"arguments": '{"expression": "2+2"}', "name": "calculator"},
                        "id": "c1",
                        "type": "function",
                    }
                ],
            },
        ],
        "model": model_id,
        "stream_options": stream_options,
        "stream": True,
    }

    assert request == exp_request


def test_format_request_with_tool_results(model, model_id, stream_options):
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "c1",
                        "status": "success",
                        "content": [
                            {"text": "answer is 4"},
                        ],
                    }
                }
            ],
        }
    ]

    request = model.format_request(messages)
    exp_request = {
        "messages": [
            {
                "role": "tool",
                "content": [{"text": "answer is 4", "type": "text"}],
                "tool_call_id": "c1",
            },
        ],
        "model": model_id,
        "stream_options": stream_options,
        "stream": True,
    }

    assert request == exp_request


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
        {"role": "user", "content": [{"text": "What is 2+2?", "type": "text"}]},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "function": {"arguments": '{"expression": "2+2"}', "name": "calculator"},
                    "id": "c1",
                    "type": "function",
                }
            ],
        },
        {"role": "tool", "content": [{"text": "4", "type": "text"}], "tool_call_id": "c1"},
    ]
    if text_position:
        exp_messages.append({"role": "user", "content": [{"text": "Injected context", "type": "text"}]})

    assert tru_messages == exp_messages


def test_format_request_with_image(model, model_id, stream_options):
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "image": {
                        "format": "png",
                        "source": {"bytes": b"lovely sunny day"},
                    },
                },
            ],
        },
    ]

    request = model.format_request(messages)
    exp_request = {
        "messages": [
            {
                "role": "user",
                "content": [
                    {
                        "image_url": {
                            "url": "data:image/png;base64,bG92ZWx5IHN1bm55IGRheQ==",
                        },
                        "type": "image_url",
                    },
                ],
            },
        ],
        "model": model_id,
        "stream": True,
        "stream_options": stream_options,
    }

    assert request == exp_request


def test_format_request_with_empty_content(model, model_id, stream_options):
    messages = [
        {
            "role": "user",
            "content": [],
        },
    ]

    tru_request = model.format_request(messages)
    exp_request = {
        "messages": [],
        "model": model_id,
        "stream_options": stream_options,
        "stream": True,
    }

    assert tru_request == exp_request


@pytest.mark.parametrize(
    ("content", "content_type"),
    [
        ({"video": {}}, "video"),
        ({"document": {}}, "document"),
        ({"other": {}}, "other"),
    ],
)
def test_format_request_with_unsupported_type(model, content, content_type):
    messages = [
        {
            "role": "user",
            "content": [content],
        },
    ]

    with pytest.raises(TypeError, match=f"content_type=<{content_type}> | unsupported type"):
        model.format_request(messages)


def test_format_request_skips_reasoning_content(model):
    """Test that reasoningContent blocks from other providers are silently skipped."""
    messages = [
        {
            "role": "user",
            "content": [
                {"text": "Hello"},
                {"reasoningContent": {"reasoningText": {"text": "Let me think...", "signature": "sig"}}},
            ],
        },
    ]

    # Should not raise — reasoningContent is silently dropped
    model.format_request(messages)


class AsyncStreamWrapper:
    def __init__(self, items: list[Any]):
        self.items = items

    def __aiter__(self):
        return self._generator()

    async def _generator(self):
        for item in self.items:
            yield item


async def mock_streaming_response(items: list[Any]):
    return AsyncStreamWrapper(items)


@pytest.mark.asyncio
async def test_stream(writer_client, model, model_id):
    mock_tool_call_1_part_1 = unittest.mock.Mock(index=0)
    mock_tool_call_2_part_1 = unittest.mock.Mock(index=1)
    mock_delta_1 = unittest.mock.Mock(
        content="I'll calculate", tool_calls=[mock_tool_call_1_part_1, mock_tool_call_2_part_1]
    )

    mock_tool_call_1_part_2 = unittest.mock.Mock(index=0)
    mock_tool_call_2_part_2 = unittest.mock.Mock(index=1)
    mock_delta_2 = unittest.mock.Mock(
        content="that for you", tool_calls=[mock_tool_call_1_part_2, mock_tool_call_2_part_2]
    )

    mock_delta_3 = unittest.mock.Mock(content="", tool_calls=None)

    mock_event_1 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason=None, delta=mock_delta_1)])
    mock_event_2 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason=None, delta=mock_delta_2)])
    mock_event_3 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason="tool_calls", delta=mock_delta_3)])
    mock_event_4 = unittest.mock.Mock()

    writer_client.chat.chat.return_value = mock_streaming_response(
        [mock_event_1, mock_event_2, mock_event_3, mock_event_4]
    )

    messages = [{"role": "user", "content": [{"type": "text", "text": "calculate 2+2"}]}]
    response = model.stream(messages, None, None)

    # Consume the response
    [event async for event in response]

    # The events should be formatted through format_chunk, so they should be StreamEvent objects
    expected_request = {
        "model": model_id,
        "messages": [{"role": "user", "content": [{"type": "text", "text": "calculate 2+2"}]}],
        "stream": True,
        "stream_options": {"include_usage": True},
    }

    writer_client.chat.chat.assert_called_once_with(**expected_request)


@pytest.mark.asyncio
async def test_stream_empty(writer_client, model, model_id):
    mock_delta = unittest.mock.Mock(content=None, tool_calls=None)
    mock_usage = unittest.mock.Mock(prompt_tokens=0, completion_tokens=0, total_tokens=0)

    mock_event_1 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason=None, delta=mock_delta)])
    mock_event_2 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason="stop", delta=mock_delta)])
    mock_event_3 = unittest.mock.Mock()
    mock_event_4 = unittest.mock.Mock(usage=mock_usage)

    writer_client.chat.chat.return_value = mock_streaming_response(
        [mock_event_1, mock_event_2, mock_event_3, mock_event_4]
    )

    messages = [{"role": "user", "content": []}]
    response = model.stream(messages, None, None)

    # Consume the response
    [event async for event in response]

    expected_request = {
        "model": model_id,
        "messages": [],
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    writer_client.chat.chat.assert_called_once_with(**expected_request)


@pytest.mark.parametrize(
    ("finish_reason", "stop_reason"),
    [
        ("stop", "end_turn"),
        ("tool_calls", "tool_use"),
        ("length", "max_tokens"),
        ("content_filter", "content_filtered"),
    ],
)
def test_format_chunk_message_stop(model, finish_reason, stop_reason):
    chunk = model.format_chunk({"chunk_type": "message_stop", "data": finish_reason})

    assert chunk == {"messageStop": {"stopReason": stop_reason}}


@pytest.mark.asyncio
async def test_stream_content_filter(writer_client, model, alist):
    mock_delta = unittest.mock.Mock(content="partial", tool_calls=None)
    mock_event_1 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason="content_filter", delta=mock_delta)])
    mock_event_2 = unittest.mock.Mock(usage=unittest.mock.Mock(prompt_tokens=1, completion_tokens=1, total_tokens=2))

    writer_client.chat.chat.return_value = mock_streaming_response([mock_event_1, mock_event_2])

    events = await alist(model.stream([{"role": "user", "content": [{"text": "hi"}]}], None, None))

    assert {"messageStop": {"stopReason": "content_filtered"}} in events


@pytest.mark.asyncio
async def test_stream_with_empty_choices(writer_client, model, model_id, captured_warnings):
    mock_delta = unittest.mock.Mock(content="content", tool_calls=None)
    mock_usage = unittest.mock.Mock(prompt_tokens=10, completion_tokens=20, total_tokens=30)

    mock_event_1 = unittest.mock.Mock(spec=[])
    mock_event_2 = unittest.mock.Mock(choices=[])
    mock_event_3 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason=None, delta=mock_delta)])
    mock_event_4 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason="stop", delta=mock_delta)])
    mock_event_5 = unittest.mock.Mock(usage=mock_usage)

    writer_client.chat.chat.return_value = mock_streaming_response(
        [mock_event_1, mock_event_2, mock_event_3, mock_event_4, mock_event_5]
    )

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    response = model.stream(messages, None, None)

    # Consume the response
    [event async for event in response]

    expected_request = {
        "model": model_id,
        "messages": [{"role": "user", "content": [{"text": "test", "type": "text"}]}],
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    writer_client.chat.chat.assert_called_once_with(**expected_request)

    # Ensure no warnings emitted
    assert len(captured_warnings) == 0


@pytest.mark.asyncio
async def test_tool_choice_not_supported_warns(writer_client, model, model_id, captured_warnings, alist):
    mock_delta = unittest.mock.Mock(content="content", tool_calls=None)
    mock_usage = unittest.mock.Mock(prompt_tokens=10, completion_tokens=20, total_tokens=30)

    mock_event_1 = unittest.mock.Mock(spec=[])
    mock_event_2 = unittest.mock.Mock(choices=[])
    mock_event_3 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason=None, delta=mock_delta)])
    mock_event_4 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason="stop", delta=mock_delta)])
    mock_event_5 = unittest.mock.Mock(usage=mock_usage)

    writer_client.chat.chat.return_value = mock_streaming_response(
        [mock_event_1, mock_event_2, mock_event_3, mock_event_4, mock_event_5]
    )

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    response = model.stream(messages, None, None, tool_choice={"auto": {}})

    # Consume the response
    await alist(response)

    expected_request = {
        "model": model_id,
        "messages": [{"role": "user", "content": [{"text": "test", "type": "text"}]}],
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    writer_client.chat.chat.assert_called_once_with(**expected_request)

    # Ensure expected warning is invoked
    assert len(captured_warnings) == 1
    assert "ToolChoice was provided to this provider but is not supported" in str(captured_warnings[0].message)


def test_config_validation_warns_on_unknown_keys(writer_client, captured_warnings):
    """Test that unknown config keys emit a warning."""
    WriterModel({"api_key": "test"}, model_id="test-model", invalid_param="test")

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
    caplog.set_level(logging.WARNING, logger="strands.models.writer")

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
    user_content = formatted_messages[0]["content"]
    assert len(user_content) == 1
    assert user_content[0]["type"] == "text"
    assert "Location sources are not supported by Writer" in caplog.text


def test_format_request_filters_location_source_document(model, caplog):
    """Test that documents with Location sources are filtered out with warning."""
    caplog.set_level(logging.WARNING, logger="strands.models.writer")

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
    user_content = formatted_messages[0]["content"]
    assert len(user_content) == 1
    assert user_content[0]["type"] == "text"
    assert "Location sources are not supported by Writer" in caplog.text


@pytest.mark.parametrize(
    "overflow_message",
    [
        "This model's maximum context length is 32768 tokens",
        "prompt is too long",
        "too many tokens in request",
    ],
)
@pytest.mark.asyncio
async def test_stream_context_overflow_error(overflow_message, writer_client, model, alist):
    error = writerai.BadRequestError(overflow_message, response=unittest.mock.Mock(), body=None)
    writer_client.chat.chat = unittest.mock.AsyncMock(side_effect=error)

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(ContextWindowOverflowException) as exc_info:
        await alist(model.stream(messages))

    assert overflow_message in str(exc_info.value)
    assert exc_info.value.__cause__ == error


@pytest.mark.asyncio
async def test_stream_non_overflow_bad_request_propagates(writer_client, model, alist):
    error = writerai.BadRequestError("invalid 'model' parameter", response=unittest.mock.Mock(), body=None)
    writer_client.chat.chat = unittest.mock.AsyncMock(side_effect=error)

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(writerai.BadRequestError, match="invalid 'model' parameter"):
        await alist(model.stream(messages))


@pytest.mark.asyncio
async def test_stream_rate_limit_as_throttle(writer_client, model, alist):
    error = writerai.RateLimitError("Rate limit exceeded", response=unittest.mock.Mock(), body=None)
    writer_client.chat.chat = unittest.mock.AsyncMock(side_effect=error)

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(ModelThrottledException, match="Rate limit exceeded") as exc_info:
        await alist(model.stream(messages))

    assert exc_info.value.__cause__ == error


@pytest.mark.asyncio
async def test_structured_output_rate_limit_as_throttle(writer_client, model, test_output_model_cls, alist):
    error = writerai.RateLimitError("Rate limit exceeded", response=unittest.mock.Mock(), body=None)
    writer_client.chat.chat = unittest.mock.AsyncMock(side_effect=error)

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(ModelThrottledException, match="Rate limit exceeded") as exc_info:
        await alist(model.structured_output(test_output_model_cls, messages))

    assert exc_info.value.__cause__ == error


@pytest.mark.asyncio
async def test_structured_output_context_overflow_error(writer_client, model, test_output_model_cls, alist):
    error = writerai.BadRequestError(
        "This model's maximum context length is 32768 tokens", response=unittest.mock.Mock(), body=None
    )
    writer_client.chat.chat = unittest.mock.AsyncMock(side_effect=error)

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(ContextWindowOverflowException) as exc_info:
        await alist(model.structured_output(test_output_model_cls, messages))

    assert "maximum context length" in str(exc_info.value)
    assert exc_info.value.__cause__ == error


@pytest.mark.asyncio
async def test_structured_output_non_overflow_bad_request_propagates(
    writer_client, model, test_output_model_cls, alist
):
    error = writerai.BadRequestError("invalid 'model' parameter", response=unittest.mock.Mock(), body=None)
    writer_client.chat.chat = unittest.mock.AsyncMock(side_effect=error)

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    with pytest.raises(writerai.BadRequestError, match="invalid 'model' parameter"):
        await alist(model.structured_output(test_output_model_cls, messages))


def test_cache_config_round_trips(writer_client, model_id, captured_warnings):
    """cache_config is a valid config field and survives get_config/update_config unchanged."""
    _ = writer_client
    cache_config = CacheConfig()
    model = WriterModel(model_id=model_id, cache_config=cache_config)

    assert model.get_config()["cache_config"] is cache_config

    updated = CacheConfig()
    model.update_config(cache_config=updated)
    assert model.get_config()["cache_config"] is updated

    assert not any("Invalid configuration parameters" in str(warning.message) for warning in captured_warnings)


def test_cache_config_default_is_silent_and_not_routed(writer_client, model_id, messages, captured_warnings):
    """A CacheConfig whose fields are all default warns about nothing and never reaches the request."""
    _ = writer_client
    model = WriterModel(model_id=model_id, cache_config=CacheConfig(strategy="auto"))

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
def test_cache_config_unsupported_field_warns_and_is_not_routed(writer_client, model_id, messages, cache_config, field):
    """Writer honors no cache field: a non-default field warns (naming the provider) and never reaches the request."""
    _ = writer_client
    model = WriterModel(model_id=model_id, cache_config=cache_config)

    with pytest.warns(UserWarning, match=rf"fields \['{field}'\] have no effect on Writer"):
        request = model.format_request(messages)

    assert "cache_config" not in request


def test_context_window_limit_stays_out_of_the_request(writer_client, model_id, messages):
    """The context window limit is SDK-side configuration and is not a Writer chat parameter."""
    _ = writer_client
    model = WriterModel(model_id=model_id, context_window_limit=128_000)

    request = model.format_request(messages)

    assert request == {
        "messages": [{"role": "user", "content": [{"type": "text", "text": "test"}]}],
        "model": model_id,
        "stream": True,
    }
    assert model.context_window_limit == 128_000


@pytest.mark.asyncio
async def test_stream_omits_context_window_limit(writer_client, model_id, messages):
    """A configured context window limit never reaches the vendor client as a chat keyword argument."""
    mock_delta = unittest.mock.Mock(content=None, tool_calls=None)
    mock_usage = unittest.mock.Mock(prompt_tokens=0, completion_tokens=0, total_tokens=0)

    mock_event_1 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason=None, delta=mock_delta)])
    mock_event_2 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason="stop", delta=mock_delta)])
    mock_event_3 = unittest.mock.Mock()
    mock_event_4 = unittest.mock.Mock(usage=mock_usage)

    writer_client.chat.chat.return_value = mock_streaming_response(
        [mock_event_1, mock_event_2, mock_event_3, mock_event_4]
    )

    model = WriterModel(model_id=model_id, context_window_limit=128_000)
    [chunk async for chunk in model.stream(messages, None, None)]

    writer_client.chat.chat.assert_called_once_with(
        model=model_id,
        messages=[{"role": "user", "content": [{"type": "text", "text": "test"}]}],
        stream=True,
    )


def test_model_info_stays_out_of_the_request(writer_client, model_id, messages):
    """The model info override is SDK-side configuration and is not a Writer chat parameter."""
    _ = writer_client
    model = WriterModel(
        model_id=model_id,
        model_info=ModelInfo(limits=ModelLimits(context_window=128_000)),
    )

    request = model.format_request(messages)

    assert request == {
        "messages": [{"role": "user", "content": [{"type": "text", "text": "test"}]}],
        "model": model_id,
        "stream": True,
    }
    assert model.model_info.limits.context_window == 128_000


@pytest.mark.asyncio
async def test_stream_omits_model_info(writer_client, model_id, messages):
    """A configured model info override never reaches the vendor client as a chat keyword argument."""
    mock_delta = unittest.mock.Mock(content=None, tool_calls=None)
    mock_usage = unittest.mock.Mock(prompt_tokens=0, completion_tokens=0, total_tokens=0)

    mock_event_1 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason=None, delta=mock_delta)])
    mock_event_2 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason="stop", delta=mock_delta)])
    mock_event_3 = unittest.mock.Mock()
    mock_event_4 = unittest.mock.Mock(usage=mock_usage)

    writer_client.chat.chat.return_value = mock_streaming_response(
        [mock_event_1, mock_event_2, mock_event_3, mock_event_4]
    )

    model = WriterModel(model_id=model_id, model_info=ModelInfo())
    [chunk async for chunk in model.stream(messages, None, None)]

    writer_client.chat.chat.assert_called_once_with(
        model=model_id,
        messages=[{"role": "user", "content": [{"type": "text", "text": "test"}]}],
        stream=True,
    )


def test_format_request_logs_skipped_blocks_once_per_request(model, caplog):
    caplog.set_level(logging.WARNING, logger="strands.models.writer")
    s3_image = {"image": {"format": "png", "source": {"location": {"type": "s3", "uri": "s3://bucket/key.png"}}}}
    messages = []
    for turn in range(3):
        messages.append({"role": "user", "content": [{"text": "look"}, s3_image]})
        messages.append({"role": "assistant", "content": [{"text": f"answer {turn}"}]})

    model.format_request(messages)

    messages_logged = [record.getMessage() for record in caplog.records]
    assert len(messages_logged) == 1
    assert "count=<3> | Location sources are not supported by Writer" in messages_logged[0]


class _LoopBoundTransport(httpx.AsyncBaseTransport):
    """Serves a completion over a connection bound to the event loop that first used it, like a pooled one."""

    def __init__(self):
        self.loop = None

    async def handle_async_request(self, request):
        self.loop = self.loop or asyncio.get_running_loop()
        self.loop.call_soon(lambda: None)  # raises "Event loop is closed" once that loop has exited
        message = {"role": "assistant", "content": '{"name": "Ada", "age": 36}'}
        return httpx.Response(200, json={"id": "c1", "choices": [{"index": 0, "message": message}]})


def test_structured_output_succeeds_on_each_new_event_loop(model_id, messages):
    """Each synchronous Agent call runs structured_output on a new event loop, and every call succeeds."""

    class Person(pydantic.BaseModel):
        name: str
        age: int

    real_client_cls = writerai.AsyncClient

    def create_client(**client_args):
        return real_client_cls(http_client=httpx.AsyncClient(transport=_LoopBoundTransport()), **client_args)

    with unittest.mock.patch.object(strands.models.writer.writerai, "AsyncClient", side_effect=create_client):
        model = WriterModel({"api_key": "test", "max_retries": 0}, model_id=model_id)

        async def structured_output():
            return [event async for event in model.structured_output(Person, messages)][-1]["output"]

        tru_outputs = [asyncio.run(structured_output()), asyncio.run(structured_output())]

    exp_outputs = [Person(name="Ada", age=36), Person(name="Ada", age=36)]
    assert tru_outputs == exp_outputs


@pytest.mark.asyncio
async def test_structured_output_leaves_a_caller_http_client_open(model_id, messages, alist):
    class Person(pydantic.BaseModel):
        name: str

    def handler(request):
        message = {"role": "assistant", "content": '{"name": "Ada"}'}
        return httpx.Response(200, json={"id": "c1", "choices": [{"index": 0, "message": message}]})

    http_client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    model = WriterModel({"api_key": "test", "http_client": http_client}, model_id=model_id)

    await alist(model.structured_output(Person, messages))

    assert not http_client.is_closed
@pytest.mark.asyncio
@pytest.mark.parametrize("arguments", [['{"x":1}'], ['{"x":', "1}"], ["", '{"x":1}'], [None, '{"x":1}']])
async def test_stream_preserves_first_tool_argument_delta(writer_client, model, arguments, alist):
    chunks = []
    for argument in arguments:
        call = {
            "index": 0,
            "id": "call1",
            "type": "function",
            "function": {"name": "calculator", "arguments": argument},
        }
        if argument is None:
            tool_call = ToolCallStreaming.model_construct(
                index=call["index"],
                id=call["id"],
                type=call["type"],
                function=Function.model_construct(name=call["function"]["name"], arguments=None),
            )
            chunks.append(
                ChatCompletionChunk.model_construct(
                    id="1",
                    object="chat.completion.chunk",
                    created=1,
                    model="palmyra-x5",
                    choices=[
                        Choice.model_construct(
                            index=0,
                            delta=ChoiceDelta.model_construct(tool_calls=[tool_call]),
                            finish_reason=None,
                        )
                    ],
                )
            )
        else:
            chunks.append(
                ChatCompletionChunk.model_validate(
                    {
                        "id": "1",
                        "object": "chat.completion.chunk",
                        "created": 1,
                        "model": "palmyra-x5",
                        "choices": [{"index": 0, "delta": {"tool_calls": [call]}, "finish_reason": None}],
                    }
                )
            )
    chunks.extend(
        [
            ChatCompletionChunk.model_validate(
                {
                    "id": "1",
                    "object": "chat.completion.chunk",
                    "created": 1,
                    "model": "palmyra-x5",
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
                }
            ),
            ChatCompletionChunk.model_validate(
                {
                    "id": "1",
                    "object": "chat.completion.chunk",
                    "created": 1,
                    "model": "palmyra-x5",
                    "choices": [],
                    "usage": {"prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3},
                }
            ),
        ]
    )
    writer_client.chat.chat.return_value = mock_streaming_response(chunks)
    events = await alist(model.stream([{"role": "user", "content": [{"text": "calculate"}]}]))
    tru_inputs = [
        event["contentBlockDelta"]["delta"]["toolUse"]["input"]
        for event in events
        if "contentBlockDelta" in event and "toolUse" in event["contentBlockDelta"]["delta"]
    ]
    exp_input = {"x": 1}
    assert json.loads("".join(tru_inputs)) == exp_input


@pytest.mark.asyncio
async def test_stream_aggregates_parallel_first_tool_arguments(writer_client, model):
    def chunk(calls, finish=None, usage=None):
        return ChatCompletionChunk.model_validate(
            {
                "id": "1",
                "object": "chat.completion.chunk",
                "created": 1,
                "model": "palmyra-x5",
                "choices": [{"index": 0, "delta": {"tool_calls": calls}, "finish_reason": finish}]
                if usage is None
                else [],
                "usage": usage,
            }
        )

    def call(index, arguments):
        return {
            "index": index,
            "id": f"call{index}",
            "type": "function",
            "function": {"name": f"tool{index}", "arguments": arguments},
        }

    chunks = [
        chunk([call(0, '{"x":'), call(1, '{"y":2}')]),
        chunk([call(0, "1}")]),
        chunk([], finish="tool_calls"),
        chunk([], usage={"prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3}),
    ]
    writer_client.chat.chat.return_value = mock_streaming_response(chunks)
    events = [
        event async for event in process_stream(model.stream([{"role": "user", "content": [{"text": "calculate"}]}]))
    ]
    tru_stop = next(event for event in events if isinstance(event, ModelStopReason))
    tru_tools = [block["toolUse"] for block in tru_stop["stop"][1]["content"] if "toolUse" in block]
    exp_tools = [
        ("call0", "tool0", {"x": 1}),
        ("call1", "tool1", {"y": 2}),
    ]
    assert [(tool["toolUseId"], tool["name"], tool["input"]) for tool in tru_tools] == exp_tools
    assert tru_stop["stop"][0] == "tool_use"
