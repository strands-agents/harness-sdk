"""Tests for the Amazon SageMaker model provider."""

import json
import logging
import threading
import unittest.mock
from collections.abc import Iterator
from typing import Any

import boto3
import pydantic
import pytest
from botocore.config import Config as BotocoreConfig
from botocore.stub import Stubber

from strands.models.model import CacheConfig
from strands.models.sagemaker import (
    FunctionCall,
    SageMakerAIModel,
    ToolCall,
    UsageMetadata,
    _parse_event_stream,
)
from strands.types.content import Messages
from strands.types.exceptions import ModelThrottledException
from strands.types.tools import ToolSpec


@pytest.fixture
def boto_session():
    """Mock boto3 session."""
    with unittest.mock.patch.object(boto3, "Session") as mock_session:
        yield mock_session.return_value


@pytest.fixture
def sagemaker_client(boto_session):
    """Mock SageMaker runtime client."""
    return boto_session.client.return_value


@pytest.fixture
def endpoint_config() -> dict[str, Any]:
    """Default endpoint configuration for tests."""
    return {
        "endpoint_name": "test-endpoint",
        "inference_component_name": "test-component",
        "region_name": "us-east-1",
    }


@pytest.fixture
def payload_config() -> dict[str, Any]:
    """Default payload configuration for tests."""
    return {
        "max_tokens": 1024,
        "temperature": 0.7,
        "stream": True,
    }


@pytest.fixture
def model(boto_session, endpoint_config, payload_config):
    """SageMaker model instance with mocked boto session."""
    return SageMakerAIModel(endpoint_config=endpoint_config, payload_config=payload_config, boto_session=boto_session)


@pytest.fixture
def messages() -> Messages:
    """Sample messages for testing."""
    return [{"role": "user", "content": [{"text": "What is the capital of France?"}]}]


@pytest.fixture
def tool_specs() -> list[ToolSpec]:
    """Sample tool specifications for testing."""
    return [
        {
            "name": "get_weather",
            "description": "Get the weather for a location",
            "inputSchema": {
                "json": {
                    "type": "object",
                    "properties": {"location": {"type": "string"}},
                    "required": ["location"],
                }
            },
        }
    ]


@pytest.fixture
def system_prompt() -> str:
    """Sample system prompt for testing."""
    return "You are a helpful assistant."


def test_format_request_tool_message_preserves_non_ascii():
    """Tool-result JSON content must keep non-ASCII text (no \\uXXXX escaping)."""
    tool_result = {
        "toolUseId": "c1",
        "status": "success",
        "content": [{"json": {"city": "東京"}}],
    }

    tru_result = SageMakerAIModel.format_request_tool_message(tool_result)
    exp_result = {
        "role": "tool",
        "tool_call_id": "c1",
        "content": '{"city": "東京"}',
    }
    assert tru_result == exp_result


def _assistant_payload(model: SageMakerAIModel, content: list[dict]) -> dict:
    """Format one assistant message and return it as the provider would receive it."""
    request = model.format_request([{"role": "assistant", "content": content}])
    return json.loads(request["Body"])["messages"][0]


def test_format_request_keeps_assistant_text_beside_tool_calls(model):
    """Text next to a tool call is the model's reasoning and must survive the turn.

    `format_request` dropped `content` from any assistant message that had
    `tool_calls`, so reasoning text was never carried into the next turn. An
    OpenAI-compatible endpoint accepts both fields together, and `OpenAIModel`
    sends both.
    """
    message = _assistant_payload(
        model,
        [
            {"text": "This text should be preserved."},
            {"toolUse": {"toolUseId": "call-1", "name": "lookup", "input": {"query": "example"}}},
        ],
    )

    assert message["content"] == [{"type": "text", "text": "This text should be preserved."}]
    assert [call["function"]["name"] for call in message["tool_calls"]] == ["lookup"]


def test_format_request_omits_empty_content_beside_tool_calls(model):
    """A tool call with no text must not go out as `"content": null`.

    This is what dropping the field was for, and it still holds -- the fix above
    narrows the drop to an empty content rather than removing it.
    """
    message = _assistant_payload(
        model,
        [{"toolUse": {"toolUseId": "call-2", "name": "lookup", "input": {}}}],
    )

    assert "content" not in message
    assert [call["function"]["name"] for call in message["tool_calls"]] == ["lookup"]


_IMAGE = {"image": {"format": "png", "source": {"bytes": b"image"}}}
_IMAGE_PART = {
    "type": "image_url",
    "image_url": {"detail": "auto", "format": "image/png", "url": "data:image/png;base64,aW1hZ2U="},
}
_DOCUMENT = {"document": {"name": "report", "format": "pdf", "source": {"bytes": b"document"}}}
_DOCUMENT_PART = {
    "type": "file",
    "file": {"file_data": "data:application/pdf;base64,ZG9jdW1lbnQ=", "filename": "report.pdf"},
}
_VIDEO = {"video": {"format": "mp4", "source": {"bytes": b"video"}}}
_VIDEO_PART = {"type": "video_url", "video_url": {"detail": "auto", "url": "data:video/mp4;base64,dmlkZW8="}}


@pytest.mark.parametrize(
    ("content", "exp_content"),
    [
        (
            [{"text": "Report."}, {"text": "Summarize it."}],
            [{"type": "text", "text": "Report."}, {"type": "text", "text": "Summarize it."}],
        ),
        ([{"text": "Describe it."}, _IMAGE], [{"type": "text", "text": "Describe it."}, _IMAGE_PART]),
        ([_IMAGE, {"text": "Describe it."}], [_IMAGE_PART, {"type": "text", "text": "Describe it."}]),
        ([{"text": "Describe it."}, _DOCUMENT], [{"type": "text", "text": "Describe it."}, _DOCUMENT_PART]),
        ([{"text": "Describe it."}, _VIDEO], [{"type": "text", "text": "Describe it."}, _VIDEO_PART]),
    ],
    ids=["text-text", "text-image", "image-text", "text-document", "text-video"],
)
def test_format_request_sends_every_content_block(model, content, exp_content):
    """Every content block of a user message reaches the endpoint, in order.

    Regression test for https://github.com/strands-agents/harness-sdk/issues/7463.
    """
    request = model.format_request([{"role": "user", "content": content}])

    tru_messages = json.loads(request["Body"])["messages"]
    exp_messages = [{"role": "user", "content": exp_content}]
    assert tru_messages == exp_messages


@pytest.mark.parametrize(
    ("video", "exp_url"),
    [
        ({"format": "mp4", "source": {"bytes": b"video"}}, "data:video/mp4;base64,dmlkZW8="),
        ({"format": "three_gp", "source": {"bytes": b"video"}}, "data:video/3gpp;base64,dmlkZW8="),
        ({"format": "mp4", "source": {"bytes": "https://example.com/v.mp4"}}, "https://example.com/v.mp4"),
    ],
    ids=["bytes", "bytes-three-gp", "url-string"],
)
def test_format_request_message_content_video(video, exp_url):
    """Video bytes become a base64 data URL and a URL string is sent unchanged."""
    tru_part = SageMakerAIModel.format_request_message_content({"video": video})
    exp_part = {"type": "video_url", "video_url": {"detail": "auto", "url": exp_url}}
    assert tru_part == exp_part


def test_format_request_omits_reasoning_beside_text(model):
    """Reasoning is left out of the request while the text blocks beside it are all sent.

    Regression test for https://github.com/strands-agents/harness-sdk/issues/7463.
    """
    tru_message = _assistant_payload(
        model,
        [
            {"reasoningContent": {"reasoningText": {"text": "Thinking.", "signature": "sig"}}},
            {"text": "First."},
            {"text": "Second."},
        ],
    )

    exp_message = {
        "role": "assistant",
        "content": [{"type": "text", "text": "First."}, {"type": "text", "text": "Second."}],
    }
    assert tru_message == exp_message


def _payload_parts(*chunks: str) -> list[dict[str, dict[str, bytes]]]:
    """Build the PayloadPart shape returned by SageMaker streaming responses."""
    return [{"PayloadPart": {"Bytes": chunk.encode("utf-8")}} for chunk in chunks]


class TestSageMakerEventStreamParser:
    """Tests for SageMaker PayloadPart and SSE framing edge cases."""

    def test_skips_malformed_sse_event_and_continues(self, caplog):
        """A malformed data field is warned about without dropping later events."""
        caplog.set_level(logging.WARNING, logger="strands.models.sagemaker")
        body = _payload_parts('data: {malformed\ndata: {"value": "valid"}\n')

        assert list(_parse_event_stream(body)) == [{"value": "valid"}]
        assert [record.message for record in caplog.records] == ["line=<data: {malformed> | skipping malformed event"]

    def test_buffers_multiline_bare_json_until_it_parses(self, caplog):
        """A bare JSON document containing newlines is decoded as a whole."""
        caplog.set_level(logging.WARNING, logger="strands.models.sagemaker")
        event = {"value": "pretty"}
        payload = json.dumps(event, indent=2)
        split = len(payload) // 2
        body = _payload_parts(payload[:split], payload[split:])

        assert list(_parse_event_stream(body)) == [event]
        assert not caplog.records

    def test_skips_sse_control_fields_and_done(self, caplog):
        """SSE control fields, comments, blank lines, and DONE carry no JSON event."""
        caplog.set_level(logging.WARNING, logger="strands.models.sagemaker")
        body = _payload_parts(
            'event: message\nid: 42\nretry: 1000\n: keep-alive\n\ndata: {"value": "valid"}\n\ndata: [DONE]\n\n'
        )

        assert list(_parse_event_stream(body)) == [{"value": "valid"}]
        assert not caplog.records

    def test_warns_when_stream_ends_with_partial_event(self, caplog):
        """An undecoded residual is reported rather than silently discarded."""
        caplog.set_level(logging.WARNING, logger="strands.models.sagemaker")
        body = _payload_parts('data: {"value":')

        assert list(_parse_event_stream(body)) == []
        assert [record.message for record in caplog.records] == [
            'buffer=<data: {"value":> | stream ended with an undecoded partial event'
        ]

    @pytest.mark.parametrize("framing", ["sse", "bare"])
    def test_preserves_utf8_at_every_byte_split(self, framing):
        """A multi-byte character split at any byte boundary decodes intact."""
        event = {"value": "café 你好 🙂"}
        text = json.dumps(event, ensure_ascii=False)
        payload = (("data: " + text + "\n\n") if framing == "sse" else text).encode("utf-8")
        for split in range(1, len(payload)):
            parts = [{"PayloadPart": {"Bytes": chunk}} for chunk in (payload[:split], payload[split:])]
            assert list(_parse_event_stream(parts)) == [event], split

    def test_preserves_utf8_in_single_byte_parts(self):
        """Events delivered one byte per part decode intact."""
        events = [{"value": "café"}, {"value": "你好🙂"}]
        payload = "".join("data: " + json.dumps(event, ensure_ascii=False) + "\n\n" for event in events).encode("utf-8")
        parts = [{"PayloadPart": {"Bytes": bytes([byte])}} for byte in payload]
        assert list(_parse_event_stream(parts)) == events

    @pytest.mark.parametrize("payload", [b'data: {"value": "\xff"}\n\n', b'data: {"value": "\xe4\xbd'])
    def test_rejects_invalid_or_truncated_utf8(self, payload):
        """Invalid bytes and a character cut off at the end of the stream raise."""
        with pytest.raises(UnicodeDecodeError):
            list(_parse_event_stream([{"PayloadPart": {"Bytes": payload}}]))


@pytest.mark.asyncio
async def test_stream_emits_usage_only_chunk_after_finish(sagemaker_client, model, messages, alist):
    """A trailing OpenAI-compatible usage chunk is emitted despite its empty choices list."""
    usage = {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30}
    events = [
        {"choices": [{"delta": {"content": "answer"}, "finish_reason": None}]},
        {"choices": [{"delta": {}, "finish_reason": "stop"}]},
        # Choice events after the finish reason remain ignored while the usage tail is consumed.
        {"choices": [{"delta": {"content": "ignored"}, "finish_reason": None}]},
        {"choices": []},
        {"choices": [], "usage": usage},
    ]
    payload = "".join(f"data: {json.dumps(event)}\n\n" for event in events) + "data: [DONE]\n\n"
    sagemaker_client.invoke_endpoint_with_response_stream.return_value = {"Body": _payload_parts(payload)}

    response = await alist(model.stream(messages))

    tru_text = "".join(
        event["contentBlockDelta"]["delta"]["text"]
        for event in response
        if "contentBlockDelta" in event and "text" in event["contentBlockDelta"]["delta"]
    )
    metadata = [event["metadata"]["usage"] for event in response if "metadata" in event]
    assert tru_text == "answer"
    assert metadata == [{"inputTokens": 10, "outputTokens": 20, "totalTokens": 30}]
    assert response[-1] == {"messageStop": {"stopReason": "end_turn"}}


@pytest.mark.asyncio
async def test_stream_preserves_choice_local_usage(sagemaker_client, model, messages, alist):
    """Usage nested in a choice remains supported for custom SageMaker containers."""
    usage = {"prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3}
    event = {"choices": [{"delta": {}, "finish_reason": "stop", "usage": usage}]}
    sagemaker_client.invoke_endpoint_with_response_stream.return_value = {"Body": _payload_parts(json.dumps(event))}

    response = await alist(model.stream(messages))

    metadata = next(item["metadata"]["usage"] for item in response if "metadata" in item)
    assert metadata == {"inputTokens": 1, "outputTokens": 2, "totalTokens": 3}


@pytest.mark.parametrize(
    ("finish_reason", "stop_reason"),
    [
        ("stop", "tool_use"),
        ("", "tool_use"),
        ("tool_calls", "tool_use"),
        ("length", "max_tokens"),
        ("content_filter", "content_filtered"),
    ],
)
@pytest.mark.asyncio
async def test_stream_reports_tool_use_for_tool_call_with_stop(
    sagemaker_client, model, messages, alist, finish_reason, stop_reason
):
    """A streamed tool call stops with tool_use even when the endpoint reports stop or nothing."""
    tool_call = {
        "index": 0,
        "id": "tool123",
        "type": "function",
        "function": {"name": "get_weather", "arguments": '{"location": "Paris"}'},
    }
    events = [
        {"choices": [{"delta": {"tool_calls": [tool_call]}, "finish_reason": None}]},
        {"choices": [{"delta": {}, "finish_reason": finish_reason}]},
    ]
    payload = "".join(f"data: {json.dumps(event)}\n\n" for event in events)
    sagemaker_client.invoke_endpoint_with_response_stream.return_value = {"Body": _payload_parts(payload)}

    response = await alist(model.stream(messages))

    assert response[-1] == {"messageStop": {"stopReason": stop_reason}}


@pytest.mark.asyncio
async def test_stream_usage_only_chunk_tolerates_undeclared_wire_field(sagemaker_client, model, messages, alist):
    """A trailing usage chunk carrying completion_tokens_details still reports usage."""
    usage = {
        "prompt_tokens": 10,
        "completion_tokens": 20,
        "total_tokens": 30,
        "completion_tokens_details": {"reasoning_tokens": 4},
    }
    events = [
        {"choices": [{"delta": {"content": "answer"}, "finish_reason": None}]},
        {"choices": [{"delta": {}, "finish_reason": "stop"}]},
        {"choices": [], "usage": usage},
    ]
    payload = "".join(f"data: {json.dumps(event)}\n\n" for event in events) + "data: [DONE]\n\n"
    sagemaker_client.invoke_endpoint_with_response_stream.return_value = {"Body": _payload_parts(payload)}

    response = await alist(model.stream(messages))

    metadata = [event["metadata"]["usage"] for event in response if "metadata" in event]
    assert metadata == [{"inputTokens": 10, "outputTokens": 20, "totalTokens": 30}]
    assert response[-1] == {"messageStop": {"stopReason": "end_turn"}}


@pytest.mark.asyncio
async def test_stream_choice_local_usage_tolerates_undeclared_wire_field(sagemaker_client, model, messages, alist):
    """Usage nested in a choice survives an undeclared field from the endpoint."""
    usage = {
        "prompt_tokens": 1,
        "completion_tokens": 2,
        "total_tokens": 3,
        "completion_tokens_details": {"reasoning_tokens": 0},
    }
    event = {"choices": [{"delta": {}, "finish_reason": "stop", "usage": usage}]}
    sagemaker_client.invoke_endpoint_with_response_stream.return_value = {"Body": _payload_parts(json.dumps(event))}

    response = await alist(model.stream(messages))

    metadata = next(item["metadata"]["usage"] for item in response if "metadata" in item)
    assert metadata == {"inputTokens": 1, "outputTokens": 2, "totalTokens": 3}


@pytest.mark.asyncio
async def test_stream_non_streaming_usage_tolerates_undeclared_wire_field(sagemaker_client, model, messages, alist):
    """The non-streaming branch reports usage that carries an undeclared field."""
    model.payload_config["stream"] = False
    body = unittest.mock.MagicMock()
    body.read.return_value = json.dumps(
        {
            "choices": [{"message": {"content": "answer", "tool_calls": None}, "finish_reason": "stop"}],
            "usage": {
                "prompt_tokens": 7,
                "completion_tokens": 8,
                "total_tokens": 15,
                "completion_tokens_details": {"reasoning_tokens": 2},
            },
        }
    ).encode("utf-8")
    sagemaker_client.invoke_endpoint.return_value = {"Body": body}

    response = await alist(model.stream(messages))

    metadata = next(item["metadata"]["usage"] for item in response if "metadata" in item)
    assert metadata == {"inputTokens": 7, "outputTokens": 8, "totalTokens": 15}


class TestSageMakerAIModel:
    """Test suite for SageMakerAIModel."""

    def test_init_default(self, boto_session):
        """Test initialization with default parameters."""
        endpoint_config = {"endpoint_name": "test-endpoint", "region_name": "us-east-1"}
        payload_config = {"max_tokens": 1024}
        model = SageMakerAIModel(
            endpoint_config=endpoint_config, payload_config=payload_config, boto_session=boto_session
        )

        assert model.endpoint_config["endpoint_name"] == "test-endpoint"
        assert model.payload_config.get("stream", True) is True

        boto_session.client.assert_called_once_with(
            service_name="sagemaker-runtime",
            config=unittest.mock.ANY,
        )

    def test_init_with_all_params(self, boto_session):
        """Test initialization with all parameters."""
        endpoint_config = {
            "endpoint_name": "test-endpoint",
            "inference_component_name": "test-component",
            "region_name": "us-west-2",
            "additional_args": {"test_req_arg_name": "test_req_arg_value"},
        }
        payload_config = {
            "stream": False,
            "max_tokens": 1024,
            "temperature": 0.7,
            "additional_args": {"test_payload_arg_name": "test_payload_arg_value"},
        }
        client_config = BotocoreConfig(user_agent_extra="test-agent")

        model = SageMakerAIModel(
            endpoint_config=endpoint_config,
            payload_config=payload_config,
            boto_session=boto_session,
            boto_client_config=client_config,
        )

        assert model.endpoint_config["endpoint_name"] == "test-endpoint"
        assert model.endpoint_config["inference_component_name"] == "test-component"
        assert model.endpoint_config["additional_args"]["test_req_arg_name"] == "test_req_arg_value"
        assert model.payload_config["stream"] is False
        assert model.payload_config["max_tokens"] == 1024
        assert model.payload_config["temperature"] == 0.7
        assert model.payload_config["additional_args"]["test_payload_arg_name"] == "test_payload_arg_value"

        boto_session.client.assert_called_once_with(
            service_name="sagemaker-runtime",
            config=unittest.mock.ANY,
        )

    def test_init_with_client_config(self, boto_session):
        """Test initialization with client configuration."""
        endpoint_config = {"endpoint_name": "test-endpoint", "region_name": "us-east-1"}
        payload_config = {"max_tokens": 1024}
        client_config = BotocoreConfig(user_agent_extra="test-agent")

        SageMakerAIModel(
            endpoint_config=endpoint_config,
            payload_config=payload_config,
            boto_session=boto_session,
            boto_client_config=client_config,
        )

        # Verify client was created with a config that includes our user agent
        boto_session.client.assert_called_once_with(
            service_name="sagemaker-runtime",
            config=unittest.mock.ANY,
        )

        # Get the actual config passed to client
        actual_config = boto_session.client.call_args[1]["config"]
        assert "strands-agents" in actual_config.user_agent_extra
        assert "test-agent" in actual_config.user_agent_extra

    def test_update_config(self, model):
        """Test updating model configuration."""
        new_config = {"target_model": "new-model", "target_variant": "new-variant"}
        model.update_config(**new_config)

        assert model.endpoint_config["target_model"] == "new-model"
        assert model.endpoint_config["target_variant"] == "new-variant"
        # Original values should be preserved
        assert model.endpoint_config["endpoint_name"] == "test-endpoint"
        assert model.endpoint_config["inference_component_name"] == "test-component"

    def test_get_config(self, model, endpoint_config):
        """Test getting model configuration."""
        config = model.get_config()
        assert config == model.endpoint_config
        assert isinstance(config, dict)

    # def test_format_request_messages_with_system_prompt(self, model):
    #     """Test formatting request messages with system prompt."""
    #     messages = [{"role": "user", "content": "Hello"}]
    #     system_prompt = "You are a helpful assistant."

    #     formatted_messages = model.format_request_messages(messages, system_prompt)

    #     assert len(formatted_messages) == 2
    #     assert formatted_messages[0]["role"] == "system"
    #     assert formatted_messages[0]["content"] == system_prompt
    #     assert formatted_messages[1]["role"] == "user"
    #     assert formatted_messages[1]["content"] == "Hello"

    # def test_format_request_messages_with_tool_calls(self, model):
    #     """Test formatting request messages with tool calls."""
    #     messages = [
    #         {"role": "user", "content": "Hello"},
    #         {
    #             "role": "assistant",
    #             "content": None,
    #             "tool_calls": [{"id": "123", "type": "function", "function": {"name": "test", "arguments": "{}"}}],
    #         },
    #     ]

    #     formatted_messages = model.format_request_messages(messages, None)

    #     assert len(formatted_messages) == 2
    #     assert formatted_messages[0]["role"] == "user"
    #     assert formatted_messages[1]["role"] == "assistant"
    #     assert "content" not in formatted_messages[1]
    #     assert "tool_calls" in formatted_messages[1]

    # def test_format_request(self, model, messages, tool_specs, system_prompt):
    #     """Test formatting a request with all parameters."""
    #     request = model.format_request(messages, tool_specs, system_prompt)

    #     assert request["EndpointName"] == "test-endpoint"
    #     assert request["InferenceComponentName"] == "test-component"
    #     assert request["ContentType"] == "application/json"
    #     assert request["Accept"] == "application/json"

    #     payload = json.loads(request["Body"])
    #     assert "messages" in payload
    #     assert len(payload["messages"]) > 0
    #     assert "tools" in payload
    #     assert len(payload["tools"]) == 1
    #     assert payload["tools"][0]["type"] == "function"
    #     assert payload["tools"][0]["function"]["name"] == "get_weather"
    #     assert payload["max_tokens"] == 1024
    #     assert payload["temperature"] == 0.7
    #     assert payload["stream"] is True

    # def test_format_request_without_tools(self, model, messages, system_prompt):
    #     """Test formatting a request without tools."""
    #     request = model.format_request(messages, None, system_prompt)

    #     payload = json.loads(request["Body"])
    #     assert "tools" in payload
    #     assert payload["tools"] == []

    @pytest.mark.parametrize(
        ("tool_results_as_user_messages", "expected_message"),
        [
            (
                True,
                {"role": "user", "content": "Tool call ID 'tool-call-1' returned: 72F"},
            ),
            (
                False,
                {"role": "tool", "tool_call_id": "tool-call-1", "content": "72F"},
            ),
        ],
    )
    def test_format_request_tool_results_as_user_messages(
        self,
        boto_session,
        endpoint_config,
        payload_config,
        tool_results_as_user_messages,
        expected_message,
    ):
        """Test optionally converting tool results to user messages."""
        model = SageMakerAIModel(
            endpoint_config=endpoint_config,
            payload_config={
                **payload_config,
                "tool_results_as_user_messages": tool_results_as_user_messages,
            },
            boto_session=boto_session,
        )
        messages = [
            {
                "role": "user",
                "content": [
                    {
                        "toolResult": {
                            "toolUseId": "tool-call-1",
                            "status": "success",
                            "content": [{"text": "72F"}],
                        }
                    }
                ],
            }
        ]

        payload = json.loads(model.format_request(messages)["Body"])

        assert payload["messages"] == [expected_message]
        assert "tool_results_as_user_messages" not in payload

    def test_format_request_with_additional_args(self, boto_session, endpoint_config, messages, payload_config):
        """Test formatting a request's `additional_args` where provided"""
        endpoint_config_ext = {
            **endpoint_config,
            "additional_args": {
                "extra_request_key": "extra_request_value",
            },
        }
        payload_config_ext = {
            **payload_config,
            "additional_args": {
                "extra_payload_key": "extra_payload_value",
            },
        }
        model = SageMakerAIModel(
            boto_session=boto_session,
            endpoint_config=endpoint_config_ext,
            payload_config=payload_config_ext,
        )
        request = model.format_request(messages)
        assert request.get("extra_request_key") == "extra_request_value"
        payload = json.loads(request["Body"])
        assert payload.get("extra_payload_key") == "extra_payload_value"

    @pytest.mark.asyncio
    async def test_stream_with_streaming_enabled(self, sagemaker_client, model, messages):
        """Test streaming response with streaming enabled."""
        # Mock the response from SageMaker
        mock_response = {
            "Body": [
                {
                    "PayloadPart": {
                        "Bytes": json.dumps(
                            {
                                "choices": [
                                    {
                                        "delta": {"content": "Paris is the capital of France."},
                                        "finish_reason": None,
                                    }
                                ]
                            }
                        ).encode("utf-8")
                    }
                },
                {
                    "PayloadPart": {
                        "Bytes": json.dumps(
                            {
                                "choices": [
                                    {
                                        "delta": {"content": " It is known for the Eiffel Tower."},
                                        "finish_reason": "stop",
                                    }
                                ]
                            }
                        ).encode("utf-8")
                    }
                },
            ]
        }
        sagemaker_client.invoke_endpoint_with_response_stream.return_value = mock_response

        response = [chunk async for chunk in model.stream(messages)]

        assert len(response) >= 5
        assert response[0] == {"messageStart": {"role": "assistant"}}

        # Find content events
        content_start = next((e for e in response if "contentBlockStart" in e), None)
        content_delta = next((e for e in response if "contentBlockDelta" in e), None)
        content_stop = next((e for e in response if "contentBlockStop" in e), None)
        message_stop = next((e for e in response if "messageStop" in e), None)

        assert content_start is not None
        assert content_delta is not None
        assert content_stop is not None
        assert message_stop is not None
        assert message_stop["messageStop"]["stopReason"] == "end_turn"

        # Every part must contribute to the reassembled text, not just the first one.
        tru_text = "".join(
            e["contentBlockDelta"]["delta"]["text"]
            for e in response
            if "contentBlockDelta" in e and "text" in e["contentBlockDelta"]["delta"]
        )
        exp_text = "Paris is the capital of France. It is known for the Eiffel Tower."
        assert tru_text == exp_text

        sagemaker_client.invoke_endpoint_with_response_stream.assert_called_once()

    @pytest.mark.asyncio
    async def test_stream_with_tool_calls(self, sagemaker_client, model, messages):
        """Test streaming response with tool calls."""
        # Mock the response from SageMaker with tool calls
        mock_response = {
            "Body": [
                {
                    "PayloadPart": {
                        "Bytes": json.dumps(
                            {
                                "choices": [
                                    {
                                        "delta": {
                                            "content": None,
                                            "tool_calls": {
                                                "index": 0,
                                                "id": "tool123",
                                                "type": "function",
                                                "function": {
                                                    "name": "get_weather",
                                                    "arguments": '{"location": "Paris"}',
                                                },
                                            },
                                        },
                                        "finish_reason": "tool_calls",
                                    }
                                ]
                            }
                        ).encode("utf-8")
                    }
                }
            ]
        }
        sagemaker_client.invoke_endpoint_with_response_stream.return_value = mock_response

        response = [chunk async for chunk in model.stream(messages)]

        # Verify the response contains tool call events
        assert len(response) >= 4
        assert response[0] == {"messageStart": {"role": "assistant"}}

        message_stop = next((e for e in response if "messageStop" in e), None)
        assert message_stop is not None
        assert message_stop["messageStop"]["stopReason"] == "tool_use"

        # Find tool call events
        tool_start = next(
            (
                e
                for e in response
                if "contentBlockStart" in e and e.get("contentBlockStart", {}).get("start", {}).get("toolUse")
            ),
            None,
        )
        tool_delta = next(
            (
                e
                for e in response
                if "contentBlockDelta" in e and e.get("contentBlockDelta", {}).get("delta", {}).get("toolUse")
            ),
            None,
        )
        tool_stop = next((e for e in response if "contentBlockStop" in e), None)

        assert tool_start is not None
        assert tool_delta is not None
        assert tool_stop is not None

        # Verify tool call data
        tool_use_data = tool_start["contentBlockStart"]["start"]["toolUse"]
        assert tool_use_data["toolUseId"] == "tool123"
        assert tool_use_data["name"] == "get_weather"

    @pytest.mark.asyncio
    async def test_stream_with_partial_json(self, sagemaker_client, model, messages, captured_warnings):
        """Test streaming response with partial JSON chunks."""
        # Mock the response from SageMaker with split JSON
        mock_response = {
            "Body": [
                {"PayloadPart": {"Bytes": b'{"choices": [{"delta": {"content": "Paris is'}},
                {"PayloadPart": {"Bytes": b' the capital of France."}, "finish_reason": "stop"}]}'}},
            ]
        }
        sagemaker_client.invoke_endpoint_with_response_stream.return_value = mock_response

        response = [chunk async for chunk in model.stream(messages)]

        assert len(response) == 5
        assert response[0] == {"messageStart": {"role": "assistant"}}

        # Find content events
        content_start = next((e for e in response if "contentBlockStart" in e), None)
        content_delta = next((e for e in response if "contentBlockDelta" in e), None)
        content_stop = next((e for e in response if "contentBlockStop" in e), None)
        message_stop = next((e for e in response if "messageStop" in e), None)

        assert content_start is not None
        assert content_delta is not None
        assert content_stop is not None
        assert message_stop is not None
        assert message_stop["messageStop"]["stopReason"] == "end_turn"

        # Verify content
        text_delta = content_delta["contentBlockDelta"]["delta"]["text"]
        assert text_delta == "Paris is the capital of France."

        # Ensure no warnings emitted
        assert len(captured_warnings) == 0

    @pytest.mark.asyncio
    async def test_stream_multiple_events_per_payload_part(self, sagemaker_client, model, messages, alist, caplog):
        """Every SSE event is surfaced when a PayloadPart carries more than one event or splits one.

        SageMaker does not align PayloadParts to SSE event boundaries: a container such as vLLM or
        TGI may flush several ``data:`` events into one part or split a single event mid-JSON across
        parts. All content up to and including the terminating event must be yielded in order.

        Regression test for #4035.
        """
        caplog.set_level(logging.WARNING, logger="strands.models.sagemaker")

        def sse(content: str, finish_reason: str | None = None) -> str:
            event = {"choices": [{"delta": {"content": content}, "finish_reason": finish_reason}]}
            return f"data: {json.dumps(event)}\n\n"

        final_event = sse("!", finish_reason="stop")
        split = len(final_event) // 2
        mock_response = {
            "Body": [
                # Three complete SSE events packed into a single PayloadPart.
                {"PayloadPart": {"Bytes": (sse("Paris ") + sse("is the ") + sse("capital of France")).encode("utf-8")}},
                # A fourth event split mid-JSON across two parts.
                {"PayloadPart": {"Bytes": final_event[:split].encode("utf-8")}},
                {"PayloadPart": {"Bytes": final_event[split:].encode("utf-8")}},
            ]
        }
        sagemaker_client.invoke_endpoint_with_response_stream.return_value = mock_response

        response = await alist(model.stream(messages))

        tru_text = "".join(
            event["contentBlockDelta"]["delta"]["text"]
            for event in response
            if "contentBlockDelta" in event and "text" in event["contentBlockDelta"]["delta"]
        )
        exp_text = "Paris is the capital of France!"
        message_stop = next((event for event in response if "messageStop" in event), None)

        assert tru_text == exp_text
        assert message_stop is not None
        assert message_stop["messageStop"]["stopReason"] == "end_turn"
        assert not caplog.records

    @pytest.mark.asyncio
    async def test_tool_choice_not_supported_warns(self, sagemaker_client, model, messages, captured_warnings, alist):
        """Test that non-None toolChoice emits warning for unsupported providers."""
        tool_choice = {"auto": {}}

        """Test streaming response with partial JSON chunks."""
        # Mock the response from SageMaker with split JSON
        mock_response = {
            "Body": [
                {"PayloadPart": {"Bytes": b'{"choices": [{"delta": {"content": "Paris is'}},
                {"PayloadPart": {"Bytes": b' the capital of France."}, "finish_reason": "stop"}]}'}},
            ]
        }
        sagemaker_client.invoke_endpoint_with_response_stream.return_value = mock_response

        await alist(model.stream(messages, tool_choice=tool_choice))

        # Ensure toolChoice parameter warning
        assert len(captured_warnings) == 1
        assert "ToolChoice was provided to this provider but is not supported" in str(captured_warnings[0].message)

    @pytest.mark.asyncio
    async def test_stream_non_streaming(self, sagemaker_client, model, messages):
        """Test non-streaming response."""
        # Configure model for non-streaming
        model.payload_config["stream"] = False

        # Mock the response from SageMaker
        mock_response = {"Body": unittest.mock.MagicMock()}
        mock_response["Body"].read.return_value = json.dumps(
            {
                "choices": [
                    {
                        "message": {"content": "Paris is the capital of France.", "tool_calls": None},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30, "prompt_tokens_details": 0},
            }
        ).encode("utf-8")

        sagemaker_client.invoke_endpoint.return_value = mock_response

        response = [chunk async for chunk in model.stream(messages)]

        assert len(response) >= 6
        assert response[0] == {"messageStart": {"role": "assistant"}}

        # Find content events
        content_start = next((e for e in response if "contentBlockStart" in e), None)
        content_delta = next((e for e in response if "contentBlockDelta" in e), None)
        content_stop = next((e for e in response if "contentBlockStop" in e), None)
        message_stop = next((e for e in response if "messageStop" in e), None)

        assert content_start is not None
        assert content_delta is not None
        assert content_stop is not None
        assert message_stop is not None

        # Verify content
        text_delta = content_delta["contentBlockDelta"]["delta"]["text"]
        assert text_delta == "Paris is the capital of France."

        sagemaker_client.invoke_endpoint.assert_called_once()

    @pytest.mark.asyncio
    async def test_stream_non_streaming_with_tool_calls(self, sagemaker_client, model, messages):
        """Test non-streaming response with tool calls."""
        # Configure model for non-streaming
        model.payload_config["stream"] = False

        # Mock the response from SageMaker with tool calls
        mock_response = {"Body": unittest.mock.MagicMock()}
        mock_response["Body"].read.return_value = json.dumps(
            {
                "choices": [
                    {
                        "message": {
                            "content": None,
                            "tool_calls": [
                                {
                                    "id": "tool123",
                                    "type": "function",
                                    "function": {"name": "get_weather", "arguments": '{"location": "Paris"}'},
                                }
                            ],
                        },
                        "finish_reason": "tool_calls",
                    }
                ],
                "usage": {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30, "prompt_tokens_details": 0},
            }
        ).encode("utf-8")

        sagemaker_client.invoke_endpoint.return_value = mock_response

        response = [chunk async for chunk in model.stream(messages)]

        # Verify basic structure
        assert len(response) >= 6
        assert response[0] == {"messageStart": {"role": "assistant"}}

        # Find tool call events
        tool_start = next(
            (
                e
                for e in response
                if "contentBlockStart" in e and e.get("contentBlockStart", {}).get("start", {}).get("toolUse")
            ),
            None,
        )
        tool_delta = next(
            (
                e
                for e in response
                if "contentBlockDelta" in e and e.get("contentBlockDelta", {}).get("delta", {}).get("toolUse")
            ),
            None,
        )
        tool_stop = next((e for e in response if "contentBlockStop" in e), None)
        message_stop = next((e for e in response if "messageStop" in e), None)

        assert tool_start is not None
        assert tool_delta is not None
        assert tool_stop is not None
        assert message_stop is not None

        # Verify tool call data
        tool_use_data = tool_start["contentBlockStart"]["start"]["toolUse"]
        assert tool_use_data["toolUseId"] == "tool123"
        assert tool_use_data["name"] == "get_weather"

        # Verify metadata
        metadata = next((e for e in response if "metadata" in e), None)
        assert metadata is not None
        usage_data = metadata["metadata"]["usage"]
        assert usage_data["totalTokens"] == 30

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("finish_reason", "expected"),
        [
            ("length", "max_tokens"),
            ("content_filter", "content_filtered"),
            ("tool_calls", "tool_use"),
            ("stop", "tool_use"),
        ],
    )
    async def test_stream_non_streaming_tool_call_stop_reason(
        self, sagemaker_client, model, messages, finish_reason, expected
    ):
        """A tool call cut off by the token limit reports max_tokens, as the streaming path does."""
        model.payload_config["stream"] = False

        mock_response = {"Body": unittest.mock.MagicMock()}
        mock_response["Body"].read.return_value = json.dumps(
            {
                "choices": [
                    {
                        "message": {
                            "content": None,
                            "tool_calls": [
                                {
                                    "id": "tool123",
                                    "type": "function",
                                    "function": {"name": "get_weather", "arguments": '{"location": "Pa'},
                                }
                            ],
                        },
                        "finish_reason": finish_reason,
                    }
                ],
            }
        ).encode("utf-8")
        sagemaker_client.invoke_endpoint.return_value = mock_response

        response = [chunk async for chunk in model.stream(messages)]

        assert [e["messageStop"]["stopReason"] for e in response if "messageStop" in e] == [expected]


class TestDataClasses:
    """Test suite for data classes."""

    def test_usage_metadata(self):
        """Test UsageMetadata dataclass."""
        usage = UsageMetadata(total_tokens=100, completion_tokens=30, prompt_tokens=70, prompt_tokens_details=5)

        assert usage.total_tokens == 100
        assert usage.completion_tokens == 30
        assert usage.prompt_tokens == 70
        assert usage.prompt_tokens_details == 5

    def test_usage_metadata_from_usage_ignores_undeclared_fields(self):
        """from_usage drops wire fields the dataclass does not declare."""
        usage = UsageMetadata.from_usage(
            {
                "total_tokens": 100,
                "completion_tokens": 30,
                "prompt_tokens": 70,
                "completion_tokens_details": {"reasoning_tokens": 12},
            }
        )

        assert usage == UsageMetadata(total_tokens=100, completion_tokens=30, prompt_tokens=70)

    def test_usage_metadata_from_usage_keeps_every_declared_field(self):
        """from_usage forwards a usage object that carries only declared fields unchanged."""
        usage = UsageMetadata.from_usage(
            {"total_tokens": 100, "completion_tokens": 30, "prompt_tokens": 70, "prompt_tokens_details": 5}
        )

        assert usage == UsageMetadata(total_tokens=100, completion_tokens=30, prompt_tokens=70, prompt_tokens_details=5)

    def test_function_call(self):
        """Test FunctionCall dataclass."""
        func = FunctionCall(name="get_weather", arguments='{"location": "Paris"}')

        assert func.name == "get_weather"
        assert func.arguments == '{"location": "Paris"}'

        # Test initialization with kwargs
        func2 = FunctionCall(**{"name": "get_time", "arguments": '{"timezone": "UTC"}'})

        assert func2.name == "get_time"
        assert func2.arguments == '{"timezone": "UTC"}'

    def test_tool_call(self):
        """Test ToolCall dataclass."""
        # Create a tool call using kwargs directly
        tool = ToolCall(
            id="tool123", type="function", function={"name": "get_weather", "arguments": '{"location": "Paris"}'}
        )

        assert tool.id == "tool123"
        assert tool.type == "function"
        assert tool.function.name == "get_weather"
        assert tool.function.arguments == '{"location": "Paris"}'

        # Test initialization with kwargs
        tool2 = ToolCall(
            **{
                "id": "tool456",
                "type": "function",
                "function": {"name": "get_time", "arguments": '{"timezone": "UTC"}'},
            }
        )

        assert tool2.id == "tool456"
        assert tool2.type == "function"
        assert tool2.function.name == "get_time"
        assert tool2.function.arguments == '{"timezone": "UTC"}'


def test_config_validation_warns_on_unknown_keys_in_endpoint(boto_session, captured_warnings):
    """Test that unknown config keys emit a warning."""
    endpoint_config = {"endpoint_name": "test-endpoint", "region_name": "us-east-1", "invalid_param": "test"}
    payload_config = {"max_tokens": 1024}

    SageMakerAIModel(
        endpoint_config=endpoint_config,
        payload_config=payload_config,
        boto_session=boto_session,
    )

    assert len(captured_warnings) == 1
    assert "Invalid configuration parameters" in str(captured_warnings[0].message)
    assert "invalid_param" in str(captured_warnings[0].message)


def test_config_validation_warns_on_unknown_keys_in_payload(boto_session, captured_warnings):
    """Test that unknown config keys emit a warning."""
    endpoint_config = {"endpoint_name": "test-endpoint", "region_name": "us-east-1"}
    payload_config = {"max_tokens": 1024, "invalid_param": "test"}

    SageMakerAIModel(
        endpoint_config=endpoint_config,
        payload_config=payload_config,
        boto_session=boto_session,
    )

    assert len(captured_warnings) == 1
    assert "Invalid configuration parameters" in str(captured_warnings[0].message)
    assert "invalid_param" in str(captured_warnings[0].message)


def test_update_config_validation_warns_on_unknown_keys(model, captured_warnings):
    """Test that update_config warns on unknown keys."""
    model.update_config(wrong_param="test")

    assert len(captured_warnings) == 1
    assert "Invalid configuration parameters" in str(captured_warnings[0].message)
    assert "wrong_param" in str(captured_warnings[0].message)


class TestSageMakerReasoningContent:
    """Tests for vLLM reasoning field support in streaming and non-streaming paths."""

    @pytest.mark.asyncio
    async def test_stream_reasoning_with_reasoning_field(self, sagemaker_client, model, messages):
        """vLLM v0.16.0+ sends reasoning in 'reasoning' field instead of 'reasoning_content'."""
        mock_response = {
            "Body": [
                {
                    "PayloadPart": {
                        "Bytes": json.dumps(
                            {"choices": [{"delta": {"reasoning": "Let me think..."}, "finish_reason": None}]}
                        ).encode("utf-8")
                    }
                },
                {
                    "PayloadPart": {
                        "Bytes": json.dumps(
                            {"choices": [{"delta": {"reasoning": " still thinking."}, "finish_reason": None}]}
                        ).encode("utf-8")
                    }
                },
                {
                    "PayloadPart": {
                        "Bytes": json.dumps(
                            {"choices": [{"delta": {"content": "Paris."}, "finish_reason": "stop"}]}
                        ).encode("utf-8")
                    }
                },
            ]
        }
        sagemaker_client.invoke_endpoint_with_response_stream.return_value = mock_response

        response = [chunk async for chunk in model.stream(messages)]

        reasoning_deltas = [
            e for e in response if "contentBlockDelta" in e and "reasoningContent" in e["contentBlockDelta"]["delta"]
        ]
        assert [event["contentBlockDelta"]["delta"]["reasoningContent"]["text"] for event in reasoning_deltas] == [
            "Let me think...",
            " still thinking.",
        ]

    @pytest.mark.asyncio
    async def test_stream_reasoning_with_reasoning_content_field(self, sagemaker_client, model, messages):
        """Old vLLM versions send reasoning in 'reasoning_content' field."""
        mock_response = {
            "Body": [
                {
                    "PayloadPart": {
                        "Bytes": json.dumps(
                            {"choices": [{"delta": {"reasoning_content": "Thinking..."}, "finish_reason": None}]}
                        ).encode("utf-8")
                    }
                },
                {
                    "PayloadPart": {
                        "Bytes": json.dumps(
                            {"choices": [{"delta": {"content": "Paris."}, "finish_reason": "stop"}]}
                        ).encode("utf-8")
                    }
                },
            ]
        }
        sagemaker_client.invoke_endpoint_with_response_stream.return_value = mock_response

        response = [chunk async for chunk in model.stream(messages)]

        reasoning_deltas = [
            e for e in response if "contentBlockDelta" in e and "reasoningContent" in e["contentBlockDelta"]["delta"]
        ]
        assert len(reasoning_deltas) == 1
        assert reasoning_deltas[0]["contentBlockDelta"]["delta"]["reasoningContent"]["text"] == "Thinking..."

    @pytest.mark.asyncio
    async def test_stream_reasoning_prefers_reasoning_content_over_reasoning(self, sagemaker_client, model, messages):
        """When both fields are present, reasoning_content takes precedence."""
        mock_response = {
            "Body": [
                {
                    "PayloadPart": {
                        "Bytes": json.dumps(
                            {
                                "choices": [
                                    {
                                        "delta": {"reasoning_content": "From old field", "reasoning": "From new field"},
                                        "finish_reason": "stop",
                                    }
                                ]
                            }
                        ).encode("utf-8")
                    }
                },
            ]
        }
        sagemaker_client.invoke_endpoint_with_response_stream.return_value = mock_response

        response = [chunk async for chunk in model.stream(messages)]

        reasoning_deltas = [
            e for e in response if "contentBlockDelta" in e and "reasoningContent" in e["contentBlockDelta"]["delta"]
        ]
        assert len(reasoning_deltas) == 1
        assert reasoning_deltas[0]["contentBlockDelta"]["delta"]["reasoningContent"]["text"] == "From old field"

    @pytest.mark.asyncio
    async def test_stream_reasoning_skips_none_values(self, sagemaker_client, model, messages):
        """Reasoning fields with None values should not emit reasoning content."""
        mock_response = {
            "Body": [
                {
                    "PayloadPart": {
                        "Bytes": json.dumps(
                            {
                                "choices": [
                                    {
                                        "delta": {"reasoning_content": None, "reasoning": None, "content": "Hello"},
                                        "finish_reason": "stop",
                                    }
                                ]
                            }
                        ).encode("utf-8")
                    }
                },
            ]
        }
        sagemaker_client.invoke_endpoint_with_response_stream.return_value = mock_response

        response = [chunk async for chunk in model.stream(messages)]

        reasoning_deltas = [
            e for e in response if "contentBlockDelta" in e and "reasoningContent" in e["contentBlockDelta"]["delta"]
        ]
        assert len(reasoning_deltas) == 0

    @pytest.mark.asyncio
    async def test_non_streaming_reasoning_with_reasoning_field(self, sagemaker_client, model, messages):
        """Non-streaming path: vLLM v0.16.0+ sends reasoning in 'reasoning' field."""
        model.payload_config["stream"] = False

        mock_response = {"Body": unittest.mock.MagicMock()}
        mock_response["Body"].read.return_value = json.dumps(
            {
                "choices": [
                    {
                        "message": {"content": "Paris.", "reasoning": "Let me think...", "tool_calls": None},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30, "prompt_tokens_details": 0},
            }
        ).encode("utf-8")

        sagemaker_client.invoke_endpoint.return_value = mock_response

        response = [chunk async for chunk in model.stream(messages)]

        reasoning_deltas = [
            e for e in response if "contentBlockDelta" in e and "reasoningContent" in e["contentBlockDelta"]["delta"]
        ]
        assert len(reasoning_deltas) == 1
        assert reasoning_deltas[0]["contentBlockDelta"]["delta"]["reasoningContent"]["text"] == "Let me think..."

    @pytest.mark.asyncio
    async def test_non_streaming_reasoning_with_reasoning_content_field(self, sagemaker_client, model, messages):
        """Non-streaming path: old vLLM versions send reasoning in 'reasoning_content' field."""
        model.payload_config["stream"] = False

        mock_response = {"Body": unittest.mock.MagicMock()}
        mock_response["Body"].read.return_value = json.dumps(
            {
                "choices": [
                    {
                        "message": {"content": "Paris.", "reasoning_content": "Thinking...", "tool_calls": None},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30, "prompt_tokens_details": 0},
            }
        ).encode("utf-8")

        sagemaker_client.invoke_endpoint.return_value = mock_response

        response = [chunk async for chunk in model.stream(messages)]

        reasoning_deltas = [
            e for e in response if "contentBlockDelta" in e and "reasoningContent" in e["contentBlockDelta"]["delta"]
        ]
        assert len(reasoning_deltas) == 1
        assert reasoning_deltas[0]["contentBlockDelta"]["delta"]["reasoningContent"]["text"] == "Thinking..."


def test_cache_config_round_trips(boto_session, endpoint_config, payload_config, captured_warnings):
    """cache_config is a valid endpoint_config field and survives get_config/update_config unchanged."""
    cache_config = CacheConfig()
    model = SageMakerAIModel(
        boto_session=boto_session,
        endpoint_config={**endpoint_config, "cache_config": cache_config},
        payload_config=payload_config,
    )

    assert model.get_config()["cache_config"] is cache_config

    updated = CacheConfig()
    model.update_config(cache_config=updated)
    assert model.get_config()["cache_config"] is updated

    assert not any("Invalid configuration parameters" in str(warning.message) for warning in captured_warnings)


def test_cache_config_default_is_silent_and_not_routed(
    boto_session, endpoint_config, payload_config, messages, captured_warnings
):
    """A CacheConfig whose fields are all default warns about nothing and never reaches the request."""
    model = SageMakerAIModel(
        boto_session=boto_session,
        endpoint_config={**endpoint_config, "cache_config": CacheConfig(strategy="auto")},
        payload_config=payload_config,
    )

    request = model.format_request(messages)

    assert "cache_config" not in request
    assert "cache_config" not in json.loads(request["Body"])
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
def test_cache_config_unsupported_field_warns_and_is_not_routed(
    boto_session, endpoint_config, payload_config, messages, cache_config, field
):
    """SageMaker honors no cache field: a non-default field warns (naming the provider) and never reaches request."""
    model = SageMakerAIModel(
        boto_session=boto_session,
        endpoint_config={**endpoint_config, "cache_config": cache_config},
        payload_config=payload_config,
    )

    with pytest.warns(UserWarning, match=rf"fields \['{field}'\] have no effect on SageMaker"):
        request = model.format_request(messages)

    assert "cache_config" not in request
    assert "cache_config" not in json.loads(request["Body"])


@pytest.mark.asyncio
async def test_stream_runs_blocking_sagemaker_calls_off_the_event_loop(sagemaker_client, model, messages, alist):
    """The synchronous runtime client is driven from a worker thread, so a model call cannot stall the loop."""
    loop_thread = threading.get_ident()
    call_threads: list[int] = []
    body_threads: list[int] = []

    def recording_body() -> Iterator[dict[str, dict[str, bytes]]]:
        body_threads.append(threading.get_ident())
        yield from _payload_parts('data: {"choices": []}\n\n')

    def invoke_endpoint_with_response_stream(**_kwargs: Any) -> dict[str, Any]:
        call_threads.append(threading.get_ident())
        return {"Body": recording_body()}

    sagemaker_client.invoke_endpoint_with_response_stream.side_effect = invoke_endpoint_with_response_stream

    await alist(model.stream(messages))

    tru_threads = call_threads + body_threads
    exp_threads = [unittest.mock.ANY, unittest.mock.ANY]
    assert tru_threads == exp_threads
    assert loop_thread not in tru_threads


@pytest.mark.asyncio
async def test_stream_non_streaming_runs_blocking_sagemaker_calls_off_the_event_loop(
    sagemaker_client, model, messages, alist
):
    """The non-streaming invocation and its body read also stay off the event loop."""
    loop_thread = threading.get_ident()
    call_threads: list[int] = []
    read_threads: list[int] = []

    def read_body() -> bytes:
        read_threads.append(threading.get_ident())
        return json.dumps({"choices": [{"message": {"content": "hi"}, "finish_reason": "stop"}]}).encode("utf-8")

    def invoke_endpoint(**_kwargs: Any) -> dict[str, Any]:
        call_threads.append(threading.get_ident())
        body = unittest.mock.MagicMock()
        body.read.side_effect = read_body
        return {"Body": body}

    model.payload_config["stream"] = False
    sagemaker_client.invoke_endpoint.side_effect = invoke_endpoint

    await alist(model.stream(messages))

    tru_threads = call_threads + read_threads
    exp_threads = [unittest.mock.ANY, unittest.mock.ANY]
    assert tru_threads == exp_threads
    assert loop_thread not in tru_threads


@pytest.mark.asyncio
async def test_structured_output_runs_blocking_sagemaker_calls_off_the_event_loop(
    sagemaker_client, model, messages, alist
):
    """Structured output invokes the endpoint from a worker thread as well."""

    class TestOutputModel(pydantic.BaseModel):
        name: str
        age: int

    loop_thread = threading.get_ident()
    call_threads: list[int] = []

    def invoke_endpoint(**_kwargs: Any) -> dict[str, Any]:
        call_threads.append(threading.get_ident())
        body = unittest.mock.MagicMock()
        body.read.return_value = json.dumps(
            {"choices": [{"message": {"content": '{"name": "John", "age": 30}'}, "finish_reason": "stop"}]}
        ).encode("utf-8")
        return {"Body": body}

    sagemaker_client.invoke_endpoint.side_effect = invoke_endpoint

    await alist(model.structured_output(TestOutputModel, messages))

    tru_call_threads = call_threads
    exp_call_threads = [unittest.mock.ANY]
    assert tru_call_threads == exp_call_threads
    assert loop_thread not in tru_call_threads


def _model_with_container_error(endpoint_config, stream: bool, operation: str, original_status_code: int):
    model = SageMakerAIModel(
        endpoint_config=endpoint_config,
        payload_config={"max_tokens": 10, "stream": stream},
        boto_session=boto3.Session(region_name="us-east-1"),
    )
    stubber = Stubber(model.client)
    stubber.add_client_error(
        operation,
        service_error_code="ModelError",
        service_message=f"Received client error ({original_status_code}) from primary",
        http_status_code=424,
        modeled_fields={"OriginalStatusCode": original_status_code, "OriginalMessage": "Model is overloaded"},
    )
    stubber.activate()
    return model


@pytest.mark.parametrize(
    ("stream", "operation"),
    [(True, "invoke_endpoint_with_response_stream"), (False, "invoke_endpoint")],
)
@pytest.mark.asyncio
async def test_stream_container_throttling_raises_model_throttled(endpoint_config, messages, alist, stream, operation):
    model = _model_with_container_error(endpoint_config, stream, operation, 429)

    with pytest.raises(ModelThrottledException) as exc_info:
        await alist(model.stream(messages))

    cause = exc_info.value.__cause__
    assert isinstance(cause, model.client.exceptions.ModelError)
    assert cause.response["OriginalStatusCode"] == 429


@pytest.mark.asyncio
async def test_stream_container_non_throttling_error_is_reraised(endpoint_config, messages, alist):
    model = _model_with_container_error(endpoint_config, True, "invoke_endpoint_with_response_stream", 400)

    with pytest.raises(model.client.exceptions.ModelError):
        await alist(model.stream(messages))


@pytest.mark.asyncio
async def test_structured_output_container_throttling_raises_model_throttled(endpoint_config, messages, alist):
    class TestOutputModel(pydantic.BaseModel):
        name: str

    model = _model_with_container_error(endpoint_config, False, "invoke_endpoint", 429)

    with pytest.raises(ModelThrottledException) as exc_info:
        await alist(model.structured_output(TestOutputModel, messages))

    cause = exc_info.value.__cause__
    assert isinstance(cause, model.client.exceptions.ModelError)
    assert cause.response["OriginalStatusCode"] == 429


@pytest.mark.asyncio
async def test_structured_output_container_non_throttling_error_raises_value_error(endpoint_config, messages, alist):
    class TestOutputModel(pydantic.BaseModel):
        name: str

    model = _model_with_container_error(endpoint_config, False, "invoke_endpoint", 400)

    with pytest.raises(ValueError, match="SageMaker structured output error"):
        await alist(model.structured_output(TestOutputModel, messages))


class _Person(pydantic.BaseModel):
    name: str
    age: int


def _model_returning_content(endpoint_config, content):
    # A real client, so the provider's `except self.client.exceptions...` clause is valid
    model = SageMakerAIModel(
        endpoint_config=endpoint_config,
        payload_config={"max_tokens": 10, "stream": False},
        boto_session=boto3.Session(region_name="us-east-1"),
    )
    response = {"choices": [{"message": {"content": content}, "finish_reason": "stop"}]}
    model._invoke_endpoint = unittest.mock.Mock(return_value=response)
    return model


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("content", "document_count"),
    [
        ('{"name":"John","age":30}\n{"name":"John","age":30}', 2),
        (' {"name": "John", "age": 30} {"age":30,"name":"John"}\n{"name":"John","age":30}\n', 3),
    ],
)
async def test_structured_output_repeated_document(endpoint_config, messages, alist, caplog, content, document_count):
    """Regression test for https://github.com/strands-agents/harness-sdk/issues/7322."""
    with caplog.at_level("WARNING", logger="strands.models.sagemaker"):
        model = _model_returning_content(endpoint_config, content)
        events = await alist(model.structured_output(_Person, messages))

    assert events[-1] == {"output": _Person(name="John", age=30)}
    assert [record.getMessage() for record in caplog.records] == [
        f"document_count=<{document_count}> | SageMaker returned the structured output repeated"
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "content",
    [
        '{"name":"John","age":30}\n{"name":"Jane","age":31}',
        '{"name":"John","age":30} trailing',
        '{"name":"John","age":30}\n{"name":"John","age":30}\n{"name":"Jo',
        pytest.param('{"name":"John","age":30}\n' + "[" * 100_000 + "]" * 100_000, id="deeply-nested"),
        pytest.param('{"name":"John","age":30}\n' + "1" * 4301, id="int-too-long"),
    ],
)
async def test_structured_output_invalid_content_raises(endpoint_config, messages, content):
    model = _model_returning_content(endpoint_config, content)

    with pytest.raises(ValueError, match="Failed to parse structured output: Extra data") as raised:
        await anext(model.structured_output(_Person, messages))

    assert isinstance(raised.value.__cause__, json.JSONDecodeError)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("content", "message"),
    [
        (None, "No content found in SageMaker response"),
        ("", "No content found in SageMaker response"),
        ("   ", "Failed to parse structured output: Expecting value"),
    ],
)
async def test_structured_output_missing_content_raises(endpoint_config, messages, content, message):
    model = _model_returning_content(endpoint_config, content)

    with pytest.raises(ValueError, match=message):
        await anext(model.structured_output(_Person, messages))


@pytest.mark.asyncio
async def test_structured_output_deeply_nested_document_raises(endpoint_config, messages):
    content = '[[{"name":"John","age":30}]]'
    model = _model_returning_content(endpoint_config, content)
    loads = json.loads

    def loads_overflowing_on_content(text, *args, **kwargs):
        if text == content:
            raise RecursionError
        return loads(text, *args, **kwargs)

    # the depth at which json.loads overflows depends on the platform's stack size
    with unittest.mock.patch.object(json, "loads", side_effect=loads_overflowing_on_content):
        with pytest.raises(ValueError, match="Failed to parse structured output") as raised:
            await anext(model.structured_output(_Person, messages))

    assert isinstance(raised.value.__cause__, RecursionError)


@pytest.mark.asyncio
async def test_structured_output_repeated_invalid_document_raises(endpoint_config, messages, caplog):
    """Regression test for https://github.com/strands-agents/harness-sdk/issues/7322."""
    document = '{"name":"John","age":"thirty"}'

    with caplog.at_level("WARNING", logger="strands.models.sagemaker"):
        model = _model_returning_content(endpoint_config, f"{document}\n{document}")
        with pytest.raises(ValueError, match="Failed to parse structured output: 1 validation error") as raised:
            await anext(model.structured_output(_Person, messages))

    with pytest.raises(pydantic.ValidationError) as expected:
        _Person(**json.loads(document))
    assert raised.value.__cause__.errors() == expected.value.errors()
    assert caplog.records == []


@pytest.mark.asyncio
async def test_stream_preserves_utf8_payload_boundaries(sagemaker_client, model, messages, alist):
    event = {"choices": [{"delta": {"content": "你好🙂 café"}, "finish_reason": "stop"}]}
    payload = ("data: " + json.dumps(event, ensure_ascii=False) + "\n\ndata: [DONE]\n\n").encode("utf-8")
    sagemaker_client.invoke_endpoint_with_response_stream.return_value = {
        "Body": [{"PayloadPart": {"Bytes": bytes([byte])}} for byte in payload]
    }
    response = await alist(model.stream(messages))
    text = "".join(
        chunk["contentBlockDelta"]["delta"]["text"]
        for chunk in response
        if "contentBlockDelta" in chunk and "text" in chunk["contentBlockDelta"]["delta"]
    )
    assert text == "你好🙂 café"
    assert response[-1] == {"messageStop": {"stopReason": "end_turn"}}
