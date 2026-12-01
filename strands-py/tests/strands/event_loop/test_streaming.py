import inspect
import threading
import unittest.mock
from typing import cast

import pydantic
import pytest

import strands
import strands.event_loop
from strands.agent.invocation_context import ModelUsage, _create_invocation_context
from strands.models import Model
from strands.types._events import (
    ModelStopReason,
    ModelStreamChunkEvent,
    ReasoningRedactedContentStreamEvent,
    ReasoningSignatureStreamEvent,
    ReasoningTextStreamEvent,
    TextStreamEvent,
    TypedEvent,
)
from strands.types.content import Message, Messages
from strands.types.exceptions import IncompleteStreamError
from strands.types.streaming import (
    ContentBlockDeltaEvent,
    ContentBlockStartEvent,
    MessageStartEvent,
    MessageStopEvent,
)
from tests.fixtures.mocked_model_provider import MockedModelProvider


@pytest.fixture(autouse=True)
def moto_autouse(moto_env, moto_mock_aws):
    _ = moto_env
    _ = moto_mock_aws


@pytest.mark.parametrize(
    ("messages", "exp_result"),
    [
        (
            [
                {"role": "assistant", "content": [{"text": "a"}, {"text": " \n"}, {"toolUse": {}}]},
                {"role": "assistant", "content": [{"text": ""}, {"toolUse": {}}]},
                {"role": "assistant", "content": [{"text": "a"}, {"text": " \n"}]},
                {"role": "assistant", "content": []},
                {"role": "assistant"},
                {"role": "user", "content": [{"text": " \n"}]},
            ],
            [
                {"role": "assistant", "content": [{"text": "a"}, {"toolUse": {}}]},
                {"role": "assistant", "content": [{"toolUse": {}}]},
                {"role": "assistant", "content": [{"text": "a"}, {"text": "[blank text]"}]},
                {"role": "assistant", "content": [{"text": "[blank text]"}]},
                {"role": "assistant"},
                {"role": "user", "content": [{"text": " \n"}]},
            ],
        ),
        (
            [],
            [],
        ),
    ],
)
@pytest.mark.filterwarnings("ignore:remove_blank_messages_content_text is deprecated:DeprecationWarning")
def test_remove_blank_messages_content_text(messages, exp_result):
    tru_result = strands.event_loop.streaming.remove_blank_messages_content_text(messages)

    assert tru_result == exp_result


@pytest.mark.parametrize(
    ("messages", "exp_result"),
    [
        pytest.param(
            [
                {"role": "assistant", "content": [{"text": "a"}, {"text": " \n"}, {"toolUse": {"name": "a_name"}}]},
                {"role": "assistant", "content": [{"text": ""}, {"toolUse": {"name": "a_name"}}]},
                {"role": "assistant", "content": [{"text": "a"}, {"text": " \n"}]},
                {"role": "assistant", "content": []},
                {"role": "assistant"},
                {"role": "user", "content": [{"text": " \n"}]},
            ],
            [
                {"role": "assistant", "content": [{"text": "a"}, {"toolUse": {"name": "a_name"}}]},
                {"role": "assistant", "content": [{"toolUse": {"name": "a_name"}}]},
                {"role": "assistant", "content": [{"text": "a"}, {"text": "[blank text]"}]},
                {"role": "assistant", "content": [{"text": "[blank text]"}]},
                {"role": "assistant"},
                {"role": "user", "content": [{"text": " \n"}]},
            ],
            id="blank messages",
        ),
        pytest.param(
            [],
            [],
            id="empty messages",
        ),
        pytest.param(
            [
                {"role": "assistant", "content": [{"toolUse": {"name": "invalid tool"}}]},
            ],
            [
                {"role": "assistant", "content": [{"toolUse": {"name": "INVALID_TOOL_NAME"}}]},
            ],
            id="invalid tool name",
        ),
        pytest.param(
            [
                {"role": "assistant", "content": [{"toolUse": {}}]},
            ],
            [
                {"role": "assistant", "content": [{"toolUse": {"name": "INVALID_TOOL_NAME"}}]},
            ],
            id="missing tool name",
        ),
        pytest.param(
            [
                {"role": "assistant", "content": [{"text": None}, {"toolUse": {"name": "a_name"}}]},
            ],
            [
                {"role": "assistant", "content": [{"toolUse": {"name": "a_name"}}]},
            ],
            id="none text with tool use",
        ),
        pytest.param(
            [
                {"role": "assistant", "content": [{"text": None}]},
            ],
            [
                {"role": "assistant", "content": [{"text": "[blank text]"}]},
            ],
            id="none text without tool use",
        ),
    ],
)
def test_normalize_blank_messages_content_text(messages, exp_result):
    tru_result = strands.event_loop.streaming._normalize_messages(messages)

    assert tru_result == exp_result


def test_normalize_messages_does_not_mutate_original():
    import copy

    original_messages = [
        {"role": "assistant", "content": [{"text": " \n"}, {"toolUse": {"name": "invalid tool"}}]},
    ]
    expected_original = copy.deepcopy(original_messages)

    _ = strands.event_loop.streaming._normalize_messages(original_messages)

    # The original messages structure should remain completely untouched
    assert original_messages == expected_original


def test_handle_message_start():
    event: MessageStartEvent = {"role": "test"}

    tru_message = strands.event_loop.streaming.handle_message_start(event, {})
    exp_message = {"role": "test"}

    assert tru_message == exp_message


@pytest.mark.parametrize(
    ("chunk", "exp_tool_use"),
    [
        ({"start": {}}, {}),
        (
            {"start": {"toolUse": {"toolUseId": "test", "name": "test"}}},
            {"toolUseId": "test", "name": "test", "input": ""},
        ),
        (
            {"start": {"toolUse": {"toolUseId": "test", "name": "test", "reasoningSignature": "YWJj"}}},
            {"toolUseId": "test", "name": "test", "input": "", "reasoningSignature": "YWJj"},
        ),
    ],
)
def test_handle_content_block_start(chunk: ContentBlockStartEvent, exp_tool_use):
    tru_tool_use = strands.event_loop.streaming.handle_content_block_start(chunk)

    assert tru_tool_use == exp_tool_use


@pytest.mark.parametrize(
    ("event", "event_type", "state", "exp_updated_state", "callback_args"),
    [
        # Tool Use - Existing input
        (
            {"delta": {"toolUse": {"input": '"value"}'}}},
            {"type": "tool_use_stream"},
            {"current_tool_use": {"input": '{"key": '}},
            {"current_tool_use": {"input": '{"key": "value"}'}},
            {"current_tool_use": {"input": '{"key": "value"}'}},
        ),
        # Tool Use - New input
        (
            {"delta": {"toolUse": {"input": '{"key": '}}},
            {"type": "tool_use_stream"},
            {"current_tool_use": {}},
            {"current_tool_use": {"input": '{"key": '}},
            {"current_tool_use": {"input": '{"key": '}},
        ),
        # Text
        (
            {"delta": {"text": " world"}},
            {},
            {"text": "hello"},
            {"text": "hello world"},
            {"data": " world"},
        ),
        # Reasoning - Text - Existing
        (
            {"delta": {"reasoningContent": {"text": "king"}}},
            {},
            {"reasoningText": "thin"},
            {"reasoningText": "thinking"},
            {"reasoningText": "king", "reasoning": True},
        ),
        # Reasoning - Text - New
        (
            {"delta": {"reasoningContent": {"text": "thin"}}},
            {},
            {},
            {"reasoningText": "thin"},
            {"reasoningText": "thin", "reasoning": True},
        ),
        # Reasoning - Signature - Existing
        (
            {"delta": {"reasoningContent": {"signature": "ue"}}},
            {},
            {"signature": "val"},
            {"signature": "value"},
            {"reasoning_signature": "ue", "reasoning": True},
        ),
        # Reasoning - Signature - New
        (
            {"delta": {"reasoningContent": {"signature": "val"}}},
            {},
            {},
            {"signature": "val"},
            {"reasoning_signature": "val", "reasoning": True},
        ),
        # Reasoning - redactedContent - New
        pytest.param(
            {"delta": {"reasoningContent": {"redactedContent": b"encoded"}}},
            {},
            {},
            {"redactedContent": b"encoded"},
            {"reasoningRedactedContent": b"encoded", "reasoning": True},
        ),
        # Reasoning - redactedContent - Existing
        pytest.param(
            {"delta": {"reasoningContent": {"redactedContent": b"data"}}},
            {},
            {"redactedContent": b"encoded_"},
            {"redactedContent": b"encoded_data"},
            {"reasoningRedactedContent": b"data", "reasoning": True},
        ),
        # Reasoning - Empty
        (
            {"delta": {"reasoningContent": {}}},
            {},
            {},
            {},
            {},
        ),
        # Citation - New
        (
            {
                "delta": {
                    "citation": {
                        "location": {"documentChar": {"documentIndex": 0, "start": 10, "end": 20}},
                        "title": "Test Doc",
                    }
                }
            },
            {},
            {},
            {
                "citationsContent": [
                    {"location": {"documentChar": {"documentIndex": 0, "start": 10, "end": 20}}, "title": "Test Doc"}
                ]
            },
            {
                "citation": {
                    "location": {"documentChar": {"documentIndex": 0, "start": 10, "end": 20}},
                    "title": "Test Doc",
                }
            },
        ),
        # Citation - Existing
        (
            {
                "delta": {
                    "citation": {
                        "location": {"documentPage": {"documentIndex": 1, "start": 5, "end": 6}},
                        "title": "Another Doc",
                    }
                }
            },
            {},
            {
                "citationsContent": [
                    {"location": {"documentChar": {"documentIndex": 0, "start": 10, "end": 20}}, "title": "Test Doc"}
                ]
            },
            {
                "citationsContent": [
                    {"location": {"documentChar": {"documentIndex": 0, "start": 10, "end": 20}}, "title": "Test Doc"},
                    {"location": {"documentPage": {"documentIndex": 1, "start": 5, "end": 6}}, "title": "Another Doc"},
                ]
            },
            {
                "citation": {
                    "location": {"documentPage": {"documentIndex": 1, "start": 5, "end": 6}},
                    "title": "Another Doc",
                }
            },
        ),
        # Empty
        (
            {"delta": {}},
            {},
            {},
            {},
            {},
        ),
    ],
)
def test_handle_content_block_delta(event: ContentBlockDeltaEvent, event_type, state, exp_updated_state, callback_args):
    exp_callback_event = {**event_type, **callback_args, "delta": event["delta"]} if callback_args else {}

    tru_updated_state, tru_callback_event = strands.event_loop.streaming.handle_content_block_delta(event, state)

    assert tru_updated_state == exp_updated_state
    assert tru_callback_event == exp_callback_event


@pytest.mark.parametrize(
    ("state", "exp_updated_state"),
    [
        # Tool Use - Existing input
        (
            {
                "content": [],
                "current_tool_use": {"toolUseId": "123", "name": "test", "input": '{"key": "value"}'},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
            {
                "content": [{"toolUse": {"toolUseId": "123", "name": "test", "input": {"key": "value"}}}],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
        ),
        # Tool Use - With reasoningSignature
        (
            {
                "content": [],
                "current_tool_use": {
                    "toolUseId": "123",
                    "name": "test",
                    "input": '{"key": "value"}',
                    "reasoningSignature": "YWJj",
                },
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
            {
                "content": [
                    {
                        "toolUse": {
                            "toolUseId": "123",
                            "name": "test",
                            "input": {"key": "value"},
                            "reasoningSignature": "YWJj",
                        }
                    }
                ],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
        ),
        # Tool Use - Missing input
        (
            {
                "content": [],
                "current_tool_use": {"toolUseId": "123", "name": "test"},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
            {
                "content": [{"toolUse": {"toolUseId": "123", "name": "test", "input": {}}}],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
        ),
        # Tool Use - Malformed input JSON
        (
            {
                "content": [],
                "current_tool_use": {"toolUseId": "123", "name": "test", "input": "{invalid json}"},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
            {
                "content": [{"toolUse": {"toolUseId": "123", "name": "test", "input": {}}}],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
        ),
        # Tool Use - Empty string input (zero-argument tool)
        (
            {
                "content": [],
                "current_tool_use": {"toolUseId": "456", "name": "no_arg_tool", "input": ""},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
            {
                "content": [{"toolUse": {"toolUseId": "456", "name": "no_arg_tool", "input": {}}}],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
        ),
        # Tool Use - Whitespace-only input (zero-argument tool)
        (
            {
                "content": [],
                "current_tool_use": {"toolUseId": "789", "name": "whitespace_tool", "input": "   \n\t  "},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
            {
                "content": [{"toolUse": {"toolUseId": "789", "name": "whitespace_tool", "input": {}}}],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
        ),
        # Text
        (
            {
                "content": [],
                "current_tool_use": {},
                "text": "test",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
            {
                "content": [{"text": "test"}],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
        ),
        # Text with Citations
        (
            {
                "content": [],
                "current_tool_use": {},
                "text": "This is cited text",
                "reasoningText": "",
                "citationsContent": [
                    {"location": {"documentChar": {"documentIndex": 0, "start": 10, "end": 20}}, "title": "Test Doc"}
                ],
                "redactedContent": b"",
            },
            {
                "content": [
                    {
                        "citationsContent": {
                            "citations": [
                                {
                                    "location": {"documentChar": {"documentIndex": 0, "start": 10, "end": 20}},
                                    "title": "Test Doc",
                                }
                            ],
                            "content": [{"text": "This is cited text"}],
                        }
                    }
                ],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
        ),
        # Citations without text (should not create content block)
        (
            {
                "content": [],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [
                    {"location": {"documentChar": {"documentIndex": 0, "start": 10, "end": 20}}, "title": "Test Doc"}
                ],
                "redactedContent": b"",
            },
            {
                "content": [],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [
                    {"location": {"documentChar": {"documentIndex": 0, "start": 10, "end": 20}}, "title": "Test Doc"}
                ],
                "redactedContent": b"",
            },
        ),
        # Reasoning
        (
            {
                "content": [],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "test",
                "signature": "123",
                "citationsContent": [],
                "redactedContent": b"",
            },
            {
                "content": [{"reasoningContent": {"reasoningText": {"text": "test", "signature": "123"}}}],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
        ),
        # Reasoning without signature
        (
            {
                "content": [],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "test",
                "citationsContent": [],
                "redactedContent": b"",
            },
            {
                "content": [{"reasoningContent": {"reasoningText": {"text": "test"}}}],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
        ),
        # Reasoning with empty text but non-empty signature
        (
            {
                "content": [],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "signature": "123",
                "citationsContent": [],
                "redactedContent": b"",
            },
            {
                "content": [{"reasoningContent": {"reasoningText": {"text": "", "signature": "123"}}}],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
        ),
        # redactedContent
        (
            {
                "content": [],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "redactedContent": b"encoded_data",
                "citationsContent": [],
            },
            {
                "content": [{"reasoningContent": {"redactedContent": b"encoded_data"}}],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "redactedContent": b"",
                "citationsContent": [],
            },
        ),
        # Empty
        (
            {
                "content": [],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
            {
                "content": [],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
        ),
        # Regression: text and a pending tool use both land in content (#4004).
        (
            {
                "content": [],
                "current_tool_use": {"toolUseId": "t1", "name": "read_file", "input": "{}"},
                "text": "Let me check that for you.",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
            {
                "content": [
                    {"toolUse": {"toolUseId": "t1", "name": "read_file", "input": {}}},
                    {"text": "Let me check that for you."},
                ],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
        ),
        # Regression: reasoning text + pending tool use — both must land (issue #4004)
        (
            {
                "content": [],
                "current_tool_use": {"toolUseId": "t1", "name": "lookup", "input": '{"k": "v"}'},
                "text": "",
                "reasoningText": "thinking...",
                "signature": "sig-123",
                "citationsContent": [],
                "redactedContent": b"",
            },
            {
                "content": [
                    {"toolUse": {"toolUseId": "t1", "name": "lookup", "input": {"k": "v"}}},
                    {
                        "reasoningContent": {
                            "reasoningText": {"text": "thinking...", "signature": "sig-123"},
                        },
                    },
                ],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
        ),
        # Regression: text + reasoning + pending tool use — all three blocks land (issue #4004)
        (
            {
                "content": [],
                "current_tool_use": {"toolUseId": "t1", "name": "multi", "input": "{}"},
                "text": "ok",
                "reasoningText": "hmm",
                "citationsContent": [],
                "redactedContent": b"",
            },
            {
                "content": [
                    {"toolUse": {"toolUseId": "t1", "name": "multi", "input": {}}},
                    {"text": "ok"},
                    {"reasoningContent": {"reasoningText": {"text": "hmm"}}},
                ],
                "current_tool_use": {},
                "text": "",
                "reasoningText": "",
                "citationsContent": [],
                "redactedContent": b"",
            },
        ),
    ],
)
def test_handle_content_block_stop(state, exp_updated_state):
    tru_updated_state = strands.event_loop.streaming.handle_content_block_stop(state)

    assert tru_updated_state == exp_updated_state


@unittest.mock.patch("strands.event_loop.streaming.logger")
def test_handle_content_block_stop_logs_warning_on_malformed_json(mock_logger):
    state = {
        "content": [],
        "current_tool_use": {"toolUseId": "123", "name": "test_tool", "input": "{invalid json}"},
        "text": "",
        "reasoningText": "",
        "citationsContent": [],
        "redactedContent": b"",
    }

    strands.event_loop.streaming.handle_content_block_stop(state)

    mock_logger.warning.assert_called_once()
    call_args = mock_logger.warning.call_args
    assert "test_tool" in str(call_args)
    assert "{invalid json}" in str(call_args)


@unittest.mock.patch("strands.event_loop.streaming.logger")
def test_handle_content_block_stop_no_warning_for_empty_input(mock_logger):
    """Zero-argument tools with empty input should not log a warning."""
    state = {
        "content": [],
        "current_tool_use": {"toolUseId": "123", "name": "zero_arg_tool", "input": ""},
        "text": "",
        "reasoningText": "",
        "citationsContent": [],
        "redactedContent": b"",
    }

    strands.event_loop.streaming.handle_content_block_stop(state)

    mock_logger.warning.assert_not_called()


@unittest.mock.patch("strands.event_loop.streaming.logger")
def test_handle_content_block_stop_no_warning_for_whitespace_input(mock_logger):
    """Zero-argument tools with whitespace-only input should not log a warning."""
    state = {
        "content": [],
        "current_tool_use": {"toolUseId": "456", "name": "another_zero_arg", "input": "   \n\t  "},
        "text": "",
        "reasoningText": "",
        "citationsContent": [],
        "redactedContent": b"",
    }

    strands.event_loop.streaming.handle_content_block_stop(state)

    mock_logger.warning.assert_not_called()


def test_handle_message_stop():
    event: MessageStopEvent = {"stopReason": "end_turn"}

    tru_reason = strands.event_loop.streaming.handle_message_stop(event, [])
    exp_reason = "end_turn"

    assert tru_reason == exp_reason


def test_handle_message_stop_overrides_end_turn_when_tool_use_present():
    event: MessageStopEvent = {"stopReason": "end_turn"}
    content = [{"toolUse": {"toolUseId": "t1", "name": "myTool", "input": {}}}]

    tru_reason = strands.event_loop.streaming.handle_message_stop(event, content)

    assert tru_reason == "tool_use"


def test_handle_message_stop_keeps_tool_use_unchanged():
    event: MessageStopEvent = {"stopReason": "tool_use"}
    content = [{"toolUse": {"toolUseId": "t1", "name": "myTool", "input": {}}}]

    tru_reason = strands.event_loop.streaming.handle_message_stop(event, content)

    assert tru_reason == "tool_use"


def test_extract_usage_metrics():
    event = {
        "usage": {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0},
        "metrics": {"latencyMs": 0},
    }

    tru_usage, tru_metrics = strands.event_loop.streaming.extract_usage_metrics(event)
    exp_usage, exp_metrics = event["usage"], event["metrics"]

    assert tru_usage == exp_usage and tru_metrics == exp_metrics


def test_extract_usage_metrics_with_cache_tokens():
    event = {
        "usage": {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0, "cacheReadInputTokens": 0},
        "metrics": {"latencyMs": 0},
    }

    tru_usage, tru_metrics = strands.event_loop.streaming.extract_usage_metrics(event)
    exp_usage, exp_metrics = event["usage"], event["metrics"]

    assert tru_usage == exp_usage and tru_metrics == exp_metrics


def test_extract_usage_metrics_without_metrics():
    """Test extract_usage_metrics when metrics field is missing."""
    event = {
        "usage": {"inputTokens": 5, "outputTokens": 2, "totalTokens": 7},
    }

    tru_usage, tru_metrics = strands.event_loop.streaming.extract_usage_metrics(event)
    exp_usage = {"inputTokens": 5, "outputTokens": 2, "totalTokens": 7}
    exp_metrics = {"latencyMs": 0}

    assert tru_usage == exp_usage and tru_metrics == exp_metrics


def test_extract_usage_metrics_without_usage():
    """Test extract_usage_metrics when usage field is missing."""
    event = {
        "metrics": {"latencyMs": 100},
    }

    tru_usage, tru_metrics = strands.event_loop.streaming.extract_usage_metrics(event)
    exp_usage = {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0}
    exp_metrics = {"latencyMs": 100}

    assert tru_usage == exp_usage and tru_metrics == exp_metrics


def test_extract_usage_metrics_empty_metadata():
    """Test extract_usage_metrics when both fields are missing."""
    event = {}

    tru_usage, tru_metrics = strands.event_loop.streaming.extract_usage_metrics(event)
    exp_usage = {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0}
    exp_metrics = {"latencyMs": 0}

    assert tru_usage == exp_usage and tru_metrics == exp_metrics


@pytest.mark.parametrize(
    ("response", "exp_events"),
    [
        # Standard Message
        (
            [
                {"messageStart": {"role": "assistant"}},
                {
                    "contentBlockStart": {"start": {"toolUse": {"toolUseId": "123", "name": "test"}}},
                },
                {
                    "contentBlockDelta": {"delta": {"toolUse": {"input": '{"key": "value"}'}}},
                },
                {"contentBlockStop": {}},
                {
                    "messageStop": {"stopReason": "tool_use"},
                },
                {
                    "metadata": {
                        "usage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 1},
                        "metrics": {"latencyMs": 1},
                    }
                },
            ],
            [
                {
                    "event": {
                        "messageStart": {
                            "role": "assistant",
                        },
                    },
                },
                {
                    "event": {
                        "contentBlockStart": {
                            "start": {
                                "toolUse": {
                                    "name": "test",
                                    "toolUseId": "123",
                                },
                            },
                        },
                    },
                },
                {
                    "event": {
                        "contentBlockDelta": {
                            "delta": {
                                "toolUse": {
                                    "input": '{"key": "value"}',
                                },
                            },
                        },
                    },
                },
                {
                    "current_tool_use": {
                        "input": {
                            "key": "value",
                        },
                        "name": "test",
                        "toolUseId": "123",
                    },
                    "delta": {
                        "toolUse": {
                            "input": '{"key": "value"}',
                        },
                    },
                    "type": "tool_use_stream",
                },
                {
                    "event": {
                        "contentBlockStop": {},
                    },
                },
                {
                    "event": {
                        "messageStop": {
                            "stopReason": "tool_use",
                        },
                    },
                },
                {
                    "event": {
                        "metadata": {
                            "metrics": {
                                "latencyMs": 1,
                            },
                            "usage": {
                                "inputTokens": 1,
                                "outputTokens": 1,
                                "totalTokens": 1,
                            },
                        },
                    },
                },
                {
                    "stop": (
                        "tool_use",
                        {
                            "role": "assistant",
                            "content": [{"toolUse": {"toolUseId": "123", "name": "test", "input": {"key": "value"}}}],
                        },
                        {"inputTokens": 1, "outputTokens": 1, "totalTokens": 1},
                        {"latencyMs": 1},
                    )
                },
            ],
        ),
        # Message with Citations
        (
            [
                {"messageStart": {"role": "assistant"}},
                {"contentBlockStart": {"start": {}}},
                {"contentBlockDelta": {"delta": {"text": "This is cited text"}}},
                {
                    "contentBlockDelta": {
                        "delta": {
                            "citation": {
                                "location": {"documentChar": {"documentIndex": 0, "start": 10, "end": 20}},
                                "title": "Test Doc",
                            }
                        }
                    }
                },
                {
                    "contentBlockDelta": {
                        "delta": {
                            "citation": {
                                "location": {"documentPage": {"documentIndex": 1, "start": 5, "end": 6}},
                                "title": "Another Doc",
                            }
                        }
                    }
                },
                {"contentBlockStop": {}},
                {"messageStop": {"stopReason": "end_turn"}},
                {
                    "metadata": {
                        "usage": {"inputTokens": 5, "outputTokens": 10, "totalTokens": 15},
                        "metrics": {"latencyMs": 100},
                    }
                },
            ],
            [
                {"event": {"messageStart": {"role": "assistant"}}},
                {"event": {"contentBlockStart": {"start": {}}}},
                {"event": {"contentBlockDelta": {"delta": {"text": "This is cited text"}}}},
                {"data": "This is cited text", "delta": {"text": "This is cited text"}},
                {
                    "event": {
                        "contentBlockDelta": {
                            "delta": {
                                "citation": {
                                    "location": {"documentChar": {"documentIndex": 0, "start": 10, "end": 20}},
                                    "title": "Test Doc",
                                }
                            }
                        }
                    }
                },
                {
                    "citation": {
                        "location": {"documentChar": {"documentIndex": 0, "start": 10, "end": 20}},
                        "title": "Test Doc",
                    },
                    "delta": {
                        "citation": {
                            "location": {"documentChar": {"documentIndex": 0, "start": 10, "end": 20}},
                            "title": "Test Doc",
                        }
                    },
                },
                {
                    "event": {
                        "contentBlockDelta": {
                            "delta": {
                                "citation": {
                                    "location": {"documentPage": {"documentIndex": 1, "start": 5, "end": 6}},
                                    "title": "Another Doc",
                                }
                            }
                        }
                    }
                },
                {
                    "citation": {
                        "location": {"documentPage": {"documentIndex": 1, "start": 5, "end": 6}},
                        "title": "Another Doc",
                    },
                    "delta": {
                        "citation": {
                            "location": {"documentPage": {"documentIndex": 1, "start": 5, "end": 6}},
                            "title": "Another Doc",
                        }
                    },
                },
                {"event": {"contentBlockStop": {}}},
                {"event": {"messageStop": {"stopReason": "end_turn"}}},
                {
                    "event": {
                        "metadata": {
                            "usage": {"inputTokens": 5, "outputTokens": 10, "totalTokens": 15},
                            "metrics": {"latencyMs": 100},
                        }
                    }
                },
                {
                    "stop": (
                        "end_turn",
                        {
                            "role": "assistant",
                            "content": [
                                {
                                    "citationsContent": {
                                        "citations": [
                                            {
                                                "location": {
                                                    "documentChar": {"documentIndex": 0, "start": 10, "end": 20}
                                                },
                                                "title": "Test Doc",
                                            },
                                            {
                                                "location": {
                                                    "documentPage": {"documentIndex": 1, "start": 5, "end": 6}
                                                },
                                                "title": "Another Doc",
                                            },
                                        ],
                                        "content": [{"text": "This is cited text"}],
                                    }
                                }
                            ],
                        },
                        {"inputTokens": 5, "outputTokens": 10, "totalTokens": 15},
                        {"latencyMs": 100},
                    )
                },
            ],
        ),
        # Empty Message
        (
            [{}, {"messageStop": {"stopReason": "end_turn"}}],
            [
                {
                    "event": {},
                },
                {"event": {"messageStop": {"stopReason": "end_turn"}}},
                {
                    "stop": (
                        "end_turn",
                        {
                            "role": "assistant",
                            "content": [],
                        },
                        {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0},
                        {"latencyMs": 0, "timeToFirstByteMs": 0},
                    ),
                },
            ],
        ),
    ],
)
@pytest.mark.asyncio
async def test_process_stream(response, exp_events, agenerator, alist):
    stream = strands.event_loop.streaming.process_stream(agenerator(response))

    tru_events = await alist(stream)
    assert tru_events == exp_events

    # Ensure that we're getting typed events coming out of process_stream
    non_typed_events = [event for event in tru_events if not isinstance(event, TypedEvent)]
    assert non_typed_events == []


@pytest.mark.parametrize(
    ("response", "exp_events"),
    [
        # Redacted Message
        (
            [
                {"messageStart": {"role": "assistant"}},
                {
                    "contentBlockStart": {"start": {}},
                },
                {
                    "contentBlockDelta": {"delta": {"text": "Hello!"}},
                },
                {"contentBlockStop": {}},
                {
                    "messageStop": {"stopReason": "guardrail_intervened"},
                },
                {
                    "redactContent": {
                        "redactUserContentMessage": "REDACTED",
                        "redactAssistantContentMessage": "REDACTED.",
                    }
                },
                {
                    "metadata": {
                        "usage": {
                            "inputTokens": 1,
                            "outputTokens": 1,
                            "totalTokens": 1,
                        },
                        "metrics": {"latencyMs": 1},
                    }
                },
            ],
            [
                {"event": {"messageStart": {"role": "assistant"}}},
                {"event": {"contentBlockStart": {"start": {}}}},
                {"event": {"contentBlockDelta": {"delta": {"text": "Hello!"}}}},
                {"data": "Hello!", "delta": {"text": "Hello!"}},
                {"event": {"contentBlockStop": {}}},
                {"event": {"messageStop": {"stopReason": "guardrail_intervened"}}},
                {
                    "event": {
                        "redactContent": {
                            "redactUserContentMessage": "REDACTED",
                            "redactAssistantContentMessage": "REDACTED.",
                        }
                    }
                },
                {
                    "event": {
                        "metadata": {
                            "usage": {
                                "inputTokens": 1,
                                "outputTokens": 1,
                                "totalTokens": 1,
                            },
                            "metrics": {"latencyMs": 1},
                        }
                    }
                },
                {
                    "stop": (
                        "guardrail_intervened",
                        {"role": "assistant", "content": [{"text": "REDACTED."}]},
                        {"inputTokens": 1, "outputTokens": 1, "totalTokens": 1},
                        {"latencyMs": 1},
                    )
                },
            ],
        ),
        (
            [
                {"messageStart": {"role": "assistant"}},
                {
                    "contentBlockStart": {"start": {}},
                },
                {
                    "contentBlockDelta": {"delta": {"reasoningContent": {"redactedContent": b"encoded_data"}}},
                },
                {"contentBlockStop": {}},
                {
                    "messageStop": {"stopReason": "end_turn"},
                },
                {
                    "metadata": {
                        "usage": {
                            "inputTokens": 1,
                            "outputTokens": 1,
                            "totalTokens": 1,
                        },
                        "metrics": {"latencyMs": 1},
                    }
                },
            ],
            [
                {"event": {"messageStart": {"role": "assistant"}}},
                {"event": {"contentBlockStart": {"start": {}}}},
                {"event": {"contentBlockDelta": {"delta": {"reasoningContent": {"redactedContent": b"encoded_data"}}}}},
                {
                    "reasoningRedactedContent": b"encoded_data",
                    "delta": {"reasoningContent": {"redactedContent": b"encoded_data"}},
                    "reasoning": True,
                },
                {"event": {"contentBlockStop": {}}},
                {"event": {"messageStop": {"stopReason": "end_turn"}}},
                {
                    "event": {
                        "metadata": {
                            "usage": {
                                "inputTokens": 1,
                                "outputTokens": 1,
                                "totalTokens": 1,
                            },
                            "metrics": {"latencyMs": 1},
                        }
                    }
                },
                {
                    "stop": (
                        "end_turn",
                        {
                            "role": "assistant",
                            "content": [{"reasoningContent": {"redactedContent": b"encoded_data"}}],
                        },
                        {"inputTokens": 1, "outputTokens": 1, "totalTokens": 1},
                        {"latencyMs": 1},
                    )
                },
            ],
        ),
    ],
)
@pytest.mark.asyncio
async def test_process_stream_redacted(response, exp_events, agenerator, alist):
    stream = strands.event_loop.streaming.process_stream(agenerator(response))

    tru_events = await alist(stream)
    assert tru_events == exp_events

    # Ensure that we're getting typed events coming out of process_stream
    non_typed_events = [event for event in tru_events if not isinstance(event, TypedEvent)]
    assert non_typed_events == []


_USAGE_METADATA = {
    "metadata": {"usage": {"inputTokens": 3, "outputTokens": 4, "totalTokens": 7}, "metrics": {"latencyMs": 0}}
}


@pytest.mark.asyncio
async def test_process_stream_adds_the_call_usage_to_the_invocation_context(agenerator, alist):
    invocation_context = _create_invocation_context()
    response = [{"messageStart": {"role": "assistant"}}, {"messageStop": {"stopReason": "end_turn"}}, _USAGE_METADATA]

    await alist(
        strands.event_loop.streaming.process_stream(agenerator(response), invocation_context=invocation_context)
    )

    assert invocation_context.usage == {"turns_taken": 0, "inputTokens": 3, "outputTokens": 4, "totalTokens": 7}


@pytest.mark.asyncio
async def test_process_stream_adds_the_usage_when_the_consumer_stops_at_the_stop_event(agenerator):
    invocation_context = _create_invocation_context()
    response = [{"messageStart": {"role": "assistant"}}, {"messageStop": {"stopReason": "end_turn"}}, _USAGE_METADATA]
    stream = strands.event_loop.streaming.process_stream(agenerator(response), invocation_context=invocation_context)

    async for event in stream:
        if "stop" in event:
            break
    await stream.aclose()

    assert invocation_context.usage == {"turns_taken": 0, "inputTokens": 3, "outputTokens": 4, "totalTokens": 7}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("response", "cancel", "exp_usage"),
    [
        (
            [{"messageStart": {"role": "assistant"}}, {"messageStop": {"stopReason": "end_turn"}}, _USAGE_METADATA],
            False,
            {"inputTokens": 3, "outputTokens": 4, "totalTokens": 7},
        ),
        ([{"messageStart": {"role": "assistant"}}], True, {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0}),
        ([], True, {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0}),
    ],
    ids=["finished", "cancelled-between-chunks", "cancelled-by-the-provider"],
)
async def test_process_stream_adds_the_call_usage_under_its_model(response, cancel, exp_usage, agenerator, alist):
    invocation_context = _create_invocation_context()
    cancel_signal = threading.Event()
    if cancel:
        cancel_signal.set()

    await alist(
        strands.event_loop.streaming.process_stream(
            agenerator(response),
            cancel_signal=cancel_signal,
            invocation_context=invocation_context,
            model_key=("bedrock", "model-a"),
        )
    )

    assert invocation_context.usage_by_model == [
        ModelUsage(provider_name="bedrock", model_id="model-a", usage=exp_usage)
    ]


@pytest.mark.asyncio
async def test_process_stream_adds_nothing_to_the_invocation_context_when_the_stream_raises(alist):
    invocation_context = _create_invocation_context()

    async def failing_stream():
        yield _USAGE_METADATA
        raise RuntimeError("stream failed")

    with pytest.raises(RuntimeError, match="stream failed"):
        await alist(
            strands.event_loop.streaming.process_stream(failing_stream(), invocation_context=invocation_context)
        )

    assert invocation_context.usage == {"turns_taken": 0, "inputTokens": 0, "outputTokens": 0, "totalTokens": 0}


@pytest.mark.asyncio
async def test_process_stream_adds_reported_usage_when_message_stop_is_missing(agenerator, alist):
    invocation_context = _create_invocation_context()

    with pytest.raises(IncompleteStreamError) as error:
        await alist(
            strands.event_loop.streaming.process_stream(
                agenerator([_USAGE_METADATA]),
                invocation_context=invocation_context,
                model_key=("bedrock", "model-a"),
                model_name="CustomModel",
            )
        )

    exp_error = (
        "model=<CustomModel>, provider_name=<bedrock>, model_id=<model-a> | model response stream ended without "
        "messageStop; every completed Model.stream response must emit messageStop"
    )
    assert str(error.value) == exp_error
    exp_usage = {"inputTokens": 3, "outputTokens": 4, "totalTokens": 7}
    assert invocation_context.usage == {"turns_taken": 0, **exp_usage}
    assert invocation_context.usage_by_model == [
        ModelUsage(provider_name="bedrock", model_id="model-a", usage=exp_usage)
    ]


def _get_message_from_event(event: ModelStopReason) -> Message:
    return cast(Message, event["stop"][1])


@pytest.mark.asyncio
async def test_process_stream_with_no_signature(agenerator, alist):
    response = [
        {"messageStart": {"role": "assistant"}},
        {
            "contentBlockDelta": {
                "delta": {"reasoningContent": {"text": 'User asks: "Reason about 2+2" so I will do that'}},
                "contentBlockIndex": 0,
            }
        },
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "."}}, "contentBlockIndex": 0}},
        {"contentBlockStop": {"contentBlockIndex": 0}},
        {
            "contentBlockDelta": {
                "delta": {"text": "Sure! Let’s do it"},
                "contentBlockIndex": 1,
            }
        },
        {"contentBlockStop": {"contentBlockIndex": 1}},
        {"messageStop": {"stopReason": "end_turn"}},
        {
            "metadata": {
                "usage": {"inputTokens": 112, "outputTokens": 764, "totalTokens": 876},
                "metrics": {"latencyMs": 2970},
            }
        },
    ]

    stream = strands.event_loop.streaming.process_stream(agenerator(response))

    last_event = cast(ModelStopReason, (await alist(stream))[-1])

    message = _get_message_from_event(last_event)

    assert "signature" not in message["content"][0]["reasoningContent"]["reasoningText"]
    assert message["content"][1]["text"] == "Sure! Let’s do it"


@pytest.mark.asyncio
async def test_process_stream_with_signature(agenerator, alist):
    response = [
        {"messageStart": {"role": "assistant"}},
        {
            "contentBlockDelta": {
                "delta": {"reasoningContent": {"text": 'User asks: "Reason about 2+2" so I will do that'}},
                "contentBlockIndex": 0,
            }
        },
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "."}}, "contentBlockIndex": 0}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"signature": "test-"}}, "contentBlockIndex": 0}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"signature": "signature"}}, "contentBlockIndex": 0}},
        {"contentBlockStop": {"contentBlockIndex": 0}},
        {
            "contentBlockDelta": {
                "delta": {"text": "Sure! Let’s do it"},
                "contentBlockIndex": 1,
            }
        },
        {"contentBlockStop": {"contentBlockIndex": 1}},
        {"messageStop": {"stopReason": "end_turn"}},
        {
            "metadata": {
                "usage": {"inputTokens": 112, "outputTokens": 764, "totalTokens": 876},
                "metrics": {"latencyMs": 2970},
            }
        },
    ]

    stream = strands.event_loop.streaming.process_stream(agenerator(response))

    last_event = cast(ModelStopReason, (await alist(stream))[-1])

    message = _get_message_from_event(last_event)

    assert message["content"][0]["reasoningContent"]["reasoningText"]["signature"] == "test-signature"
    assert message["content"][1]["text"] == "Sure! Let’s do it"


@pytest.mark.parametrize("same_index", [False, True])
@pytest.mark.asyncio
async def test_process_stream_with_multiple_signed_reasoning_blocks(same_index, agenerator, alist):
    """Keep reasoning blocks distinct across stops (#3425) and within one index (#5498)."""
    response = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "first"}}, "contentBlockIndex": 0}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"signature": "SIG1"}}, "contentBlockIndex": 0}},
        {"contentBlockStop": {"contentBlockIndex": 0}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "second"}}, "contentBlockIndex": 1}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"signature": "SIG2"}}, "contentBlockIndex": 1}},
        {"contentBlockStop": {"contentBlockIndex": 1}},
        {"messageStop": {"stopReason": "end_turn"}},
    ]
    if same_index:
        response.pop(3)
        for chunk in response:
            for event in chunk.values():
                if "contentBlockIndex" in event:
                    event["contentBlockIndex"] = 0

    stream = strands.event_loop.streaming.process_stream(agenerator(response))

    last_event = cast(ModelStopReason, (await alist(stream))[-1])

    message = _get_message_from_event(last_event)

    tru_content = message["content"]
    exp_content = [
        {"reasoningContent": {"reasoningText": {"text": "first", "signature": "SIG1"}}},
        {"reasoningContent": {"reasoningText": {"text": "second", "signature": "SIG2"}}},
    ]
    assert tru_content == exp_content


@pytest.mark.parametrize(
    ("reasoning_deltas", "exp_content", "exp_event_types"),
    [
        (
            [{"text": "first"}, {"signature": "SIG"}, {"signature": "1"}, {"text": "second"}, {"signature": "SIG2"}],
            [
                {"reasoningContent": {"reasoningText": {"text": "first", "signature": "SIG1"}}},
                {"reasoningContent": {"reasoningText": {"text": "second", "signature": "SIG2"}}},
            ],
            [
                ReasoningTextStreamEvent,
                ReasoningSignatureStreamEvent,
                ReasoningSignatureStreamEvent,
                ReasoningTextStreamEvent,
                ReasoningSignatureStreamEvent,
            ],
        ),
        (
            [{"text": "first"}, {"signature": "SIG1"}, {"redactedContent": b"redacted"}, {"redactedContent": b" data"}],
            [
                {"reasoningContent": {"reasoningText": {"text": "first", "signature": "SIG1"}}},
                {"reasoningContent": {"redactedContent": b"redacted data"}},
            ],
            [
                ReasoningTextStreamEvent,
                ReasoningSignatureStreamEvent,
                ReasoningRedactedContentStreamEvent,
                ReasoningRedactedContentStreamEvent,
            ],
        ),
        (
            [{"signature": "SIG1"}, {"text": "second"}],
            [
                {"reasoningContent": {"reasoningText": {"text": "", "signature": "SIG1"}}},
                {"reasoningContent": {"reasoningText": {"text": "second"}}},
            ],
            [ReasoningSignatureStreamEvent, ReasoningTextStreamEvent],
        ),
    ],
    ids=["chunked-signature", "redacted-transition", "signature-only"],
)
@pytest.mark.asyncio
async def test_process_stream_same_index_reasoning_boundaries(
    reasoning_deltas, exp_content, exp_event_types, agenerator, alist
):
    """Preserve signed reasoning boundaries and delta event types under one index (#5498)."""
    response = [
        {"messageStart": {"role": "assistant"}},
        *[
            {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"reasoningContent": delta}}}
            for delta in reasoning_deltas
        ],
        {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": "answer"}}},
        {"contentBlockStop": {"contentBlockIndex": 0}},
        {"contentBlockStop": {"contentBlockIndex": 1}},
        {"messageStop": {"stopReason": "end_turn"}},
    ]
    events = await alist(strands.event_loop.streaming.process_stream(agenerator(response)))
    tru_message = _get_message_from_event(events[-1])
    exp_message = {"role": "assistant", "content": [exp_content[0], {"text": "answer"}, *exp_content[1:]]}
    assert tru_message == exp_message
    tru_chunks = [event["event"] for event in events if isinstance(event, ModelStreamChunkEvent)]
    assert tru_chunks == response
    delta_events = [event for event in events if not isinstance(event, (ModelStreamChunkEvent, ModelStopReason))]
    tru_event_types = [type(event) for event in delta_events]
    assert tru_event_types == [*exp_event_types, TextStreamEvent]
    tru_deltas = [event["delta"]["reasoningContent"] for event in delta_events[:-1]]
    assert tru_deltas == reasoning_deltas


@pytest.mark.parametrize("with_citation", [False, True])
@pytest.mark.asyncio
async def test_process_stream_reasoning_boundary_preserves_pending_content(with_citation, agenerator, alist):
    """A reasoning boundary must not finalize unrelated accumulators (#5498)."""
    response = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {"toolUse": {"toolUseId": "tool-1", "name": "test"}}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": '{"value":'}}}},
        {"contentBlockDelta": {"delta": {"text": "before"}}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "first"}}}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"signature": "SIG1"}}}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "second"}}}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"signature": "SIG2"}}}},
        {"contentBlockDelta": {"delta": {"text": " after"}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": "1}"}}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "tool_use"}},
    ]
    citation = {"location": {"documentChar": {"documentIndex": 0, "start": 10, "end": 20}}, "title": "Test Doc"}
    if with_citation:
        response.insert(4, {"contentBlockDelta": {"delta": {"citation": citation}}})
    events = await alist(strands.event_loop.streaming.process_stream(agenerator(response)))
    tru_content = _get_message_from_event(events[-1])["content"]
    exp_content = [
        {"reasoningContent": {"reasoningText": {"text": "first", "signature": "SIG1"}}},
        {"toolUse": {"toolUseId": "tool-1", "name": "test", "input": {"value": 1}}},
        {"text": "before after"},
        {"reasoningContent": {"reasoningText": {"text": "second", "signature": "SIG2"}}},
    ]
    if with_citation:
        exp_content[2] = {"citationsContent": {"citations": [citation], "content": [{"text": "before after"}]}}
    assert tru_content == exp_content


@pytest.mark.asyncio
async def test_process_stream_signature_does_not_leak_into_later_empty_block(agenerator, alist):
    """A signed reasoning block does not turn a later empty content block into a spurious reasoning block.

    Guards against the secondary effect of https://github.com/strands-agents/harness-sdk/issues/3425: a stale
    signature left in state kept the ``"signature" in state`` guard true, so an otherwise-empty trailing block
    was materialized as a reasoning block carrying the leaked signature.
    """
    response = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "thinking"}}, "contentBlockIndex": 0}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"signature": "SIG1"}}, "contentBlockIndex": 0}},
        {"contentBlockStop": {"contentBlockIndex": 0}},
        {"contentBlockStart": {"start": {}, "contentBlockIndex": 1}},
        {"contentBlockStop": {"contentBlockIndex": 1}},
        {"messageStop": {"stopReason": "end_turn"}},
    ]

    stream = strands.event_loop.streaming.process_stream(agenerator(response))

    last_event = cast(ModelStopReason, (await alist(stream))[-1])

    message = _get_message_from_event(last_event)

    tru_content = message["content"]
    exp_content = [{"reasoningContent": {"reasoningText": {"text": "thinking", "signature": "SIG1"}}}]
    assert tru_content == exp_content


@pytest.mark.parametrize(
    "response",
    [
        [],
        [
            {"messageStart": {"role": "assistant"}},
            {"contentBlockDelta": {"delta": {"text": "partial answer"}}},
        ],
        [
            {"messageStart": {"role": "assistant"}},
            {"contentBlockDelta": {"delta": {"text": "partial answer"}}},
            {"contentBlockStop": {}},
        ],
        [
            {"messageStart": {"role": "assistant"}},
            {"contentBlockStart": {"start": {"toolUse": {"toolUseId": "tool-1", "name": "tool"}}}},
            {"contentBlockDelta": {"delta": {"toolUse": {"input": "{}"}}}},
            {"contentBlockStop": {}},
        ],
        [
            {"messageStart": {"role": "assistant"}},
            {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "thinking..."}}}},
            {"contentBlockStop": {}},
        ],
    ],
    ids=["empty", "unfinished-text-block", "text", "tool-use", "reasoning"],
)
@pytest.mark.asyncio
async def test_process_stream_raises_when_stream_ends_without_message_stop(response, agenerator, alist):
    stream = strands.event_loop.streaming.process_stream(agenerator(response))

    with pytest.raises(IncompleteStreamError) as error:
        await alist(stream)

    exp_error = (
        "model=<unknown>, provider_name=<unknown>, model_id=<unknown> | model response stream ended without "
        "messageStop; every completed Model.stream response must emit messageStop"
    )
    assert str(error.value) == exp_error


@pytest.mark.asyncio
async def test_process_stream_reports_cancelled_when_cancelled_after_the_last_chunk(alist):
    cancel_signal = threading.Event()

    async def chunks():
        for chunk in [
            {"messageStart": {"role": "assistant"}},
            {"contentBlockDelta": {"delta": {"text": "partial answer"}}},
            {"contentBlockStop": {}},
        ]:
            yield chunk
        cancel_signal.set()

    stream = strands.event_loop.streaming.process_stream(chunks(), cancel_signal=cancel_signal)

    last_event = cast(ModelStopReason, (await alist(stream))[-1])
    assert last_event["stop"][0] == "cancelled"


@pytest.mark.asyncio
async def test_stream_messages(agenerator, alist):
    mock_model = unittest.mock.MagicMock()
    mock_model.stream.return_value = agenerator(
        [
            {"contentBlockDelta": {"delta": {"text": "test"}}},
            {"contentBlockStop": {}},
            {"messageStop": {"stopReason": "end_turn"}},
        ]
    )

    stream = strands.event_loop.streaming.stream_messages(
        mock_model,
        system_prompt_content=[{"text": "test prompt"}],
        messages=[{"role": "assistant", "content": [{"text": "a"}, {"text": " \n"}]}],
        tool_specs=None,
        system_prompt="test prompt",
    )

    tru_events = await alist(stream)
    exp_events = [
        {
            "event": {
                "contentBlockDelta": {
                    "delta": {
                        "text": "test",
                    },
                },
            },
        },
        {
            "data": "test",
            "delta": {
                "text": "test",
            },
        },
        {
            "event": {
                "contentBlockStop": {},
            },
        },
        {"event": {"messageStop": {"stopReason": "end_turn"}}},
        {
            "stop": (
                "end_turn",
                {"role": "assistant", "content": [{"text": "test"}]},
                {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0},
                {"latencyMs": 0, "timeToFirstByteMs": 0},
            )
        },
    ]
    assert tru_events == exp_events

    mock_model.stream.assert_called_with(
        [{"role": "assistant", "content": [{"text": "a"}, {"text": "[blank text]"}]}],
        None,
        "test prompt",
        tool_choice=None,
        system_prompt_content=[{"text": "test prompt"}],
        invocation_state=None,
        model_state=None,
        cancel_signal=None,
        agent_metadata=None,
    )


@pytest.mark.asyncio
async def test_stream_messages_strips_id_before_model_call(agenerator, alist):
    """The durable message id must never leak to the model provider."""
    mock_model = unittest.mock.MagicMock()
    mock_model.stream.return_value = agenerator(
        [
            {"contentBlockDelta": {"delta": {"text": "test"}}},
            {"contentBlockStop": {}},
            {"messageStop": {"stopReason": "end_turn"}},
        ]
    )

    stream = strands.event_loop.streaming.stream_messages(
        mock_model,
        system_prompt_content=None,
        messages=[
            {
                "role": "user",
                "content": [{"text": "hi"}],
                "tracking_id": "durable-1",
                "metadata": {"usage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2}},
            }
        ],
        tool_specs=None,
        system_prompt=None,
    )

    await alist(stream)

    sent_messages = mock_model.stream.call_args[0][0]
    assert sent_messages == [{"role": "user", "content": [{"text": "hi"}]}]
    assert "tracking_id" not in sent_messages[0]
    assert "metadata" not in sent_messages[0]


def _summary_history():
    summary = {"provider": "anthropic", "signature": "SIG", "text": "SUMMARY"}
    return [
        {"role": "assistant", "content": [{"summary": summary}, {"text": "next"}]},
        {"role": "user", "content": [{"text": "go"}]},
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("server_side_summary", [None, False])
async def test_stream_messages_sends_summary_text_to_model_without_server_side_summary(
    server_side_summary, agenerator, alist
):
    mock_model = unittest.mock.MagicMock()
    mock_model.model_info.capabilities.server_side_summary = server_side_summary
    mock_model.stream.return_value = agenerator([{"contentBlockStop": {}}, {"messageStop": {"stopReason": "end_turn"}}])
    messages = _summary_history()

    await alist(
        strands.event_loop.streaming.stream_messages(mock_model, system_prompt=None, messages=messages, tool_specs=None)
    )

    sent_messages = mock_model.stream.call_args[0][0]
    assert sent_messages[0]["content"] == [{"text": "SUMMARY"}, {"text": "next"}]
    assert messages == _summary_history()


@pytest.mark.asyncio
async def test_stream_messages_keeps_summary_block_for_model_with_server_side_summary(agenerator, alist):
    mock_model = unittest.mock.MagicMock()
    mock_model.model_info.capabilities.server_side_summary = True
    mock_model.stream.return_value = agenerator([{"contentBlockStop": {}}, {"messageStop": {"stopReason": "end_turn"}}])

    await alist(
        strands.event_loop.streaming.stream_messages(
            mock_model, system_prompt=None, messages=_summary_history(), tool_specs=None
        )
    )

    assert mock_model.stream.call_args[0][0] == _summary_history()


@pytest.mark.asyncio
async def test_stream_messages_keeps_the_cache_point_ahead_of_the_latest_injected_text(agenerator, alist):
    mock_model = unittest.mock.MagicMock()
    mock_model.model_info.capabilities.temporary_messages = False
    mock_model.stream.side_effect = lambda *args, **kwargs: agenerator(
        [{"contentBlockStop": {}}, {"messageStop": {"stopReason": "end_turn"}}]
    )
    messages = [
        {
            "role": "user",
            "content": [
                {"text": "Refactor."},
                {"injected": {"text": "reminder", "source": "test"}},
                {"text": "\n\nper-call text"},
            ],
        }
    ]

    await alist(
        strands.event_loop.streaming.stream_messages(
            mock_model, system_prompt=None, messages=messages, tool_specs=None, dynamic_trailing_blocks=1
        )
    )
    await alist(
        strands.event_loop.streaming.stream_messages(
            mock_model,
            system_prompt=None,
            messages=[*messages, {"role": "assistant", "content": [{"text": "Sure"}]}],
            tool_specs=None,
        )
    )

    tru_trailing = [call.kwargs.get("dynamic_trailing_blocks") for call in mock_model.stream.call_args_list]
    assert tru_trailing == [2, 2]
    assert mock_model.stream.call_args_list[0][0][0][0]["content"] == [
        {"text": "Refactor."},
        {"text": "\n\nreminder"},
        {"text": "\n\nper-call text"},
    ]


@pytest.mark.asyncio
async def test_stream_messages_with_system_prompt_content(agenerator, alist):
    """Test stream_messages with SystemContentBlock input."""
    mock_model = unittest.mock.MagicMock()
    mock_model.stream.return_value = agenerator(
        [
            {"contentBlockDelta": {"delta": {"text": "test"}}},
            {"contentBlockStop": {}},
            {"messageStop": {"stopReason": "end_turn"}},
        ]
    )

    system_prompt_content = [{"text": "You are a helpful assistant."}, {"cachePoint": {"type": "default"}}]

    stream = strands.event_loop.streaming.stream_messages(
        mock_model,
        system_prompt_content=system_prompt_content,
        messages=[{"role": "user", "content": [{"text": "Hello"}]}],
        tool_specs=[],
        system_prompt=None,
    )

    await alist(stream)

    # Verify model.stream was called with both parameters
    mock_model.stream.assert_called_with(
        [{"role": "user", "content": [{"text": "Hello"}]}],
        None,
        None,
        tool_choice=None,
        system_prompt_content=system_prompt_content,
        invocation_state=None,
        model_state=None,
        cancel_signal=None,
        agent_metadata=None,
    )


@pytest.mark.asyncio
async def test_stream_messages_single_text_block_backwards_compatibility(agenerator, alist):
    """Test that single text block extracts system_prompt for backwards compatibility."""
    mock_model = unittest.mock.MagicMock()
    mock_model.stream.return_value = agenerator(
        [
            {"contentBlockDelta": {"delta": {"text": "test"}}},
            {"contentBlockStop": {}},
            {"messageStop": {"stopReason": "end_turn"}},
        ]
    )

    system_prompt_content = [{"text": "You are a helpful assistant."}]

    stream = strands.event_loop.streaming.stream_messages(
        mock_model,
        system_prompt_content=system_prompt_content,
        messages=[{"role": "user", "content": [{"text": "Hello"}]}],
        tool_specs=[],
        system_prompt="You are a helpful assistant.",
    )

    await alist(stream)

    # Verify model.stream was called with extracted system_prompt for backwards compatibility
    mock_model.stream.assert_called_with(
        [{"role": "user", "content": [{"text": "Hello"}]}],
        None,
        "You are a helpful assistant.",
        tool_choice=None,
        system_prompt_content=system_prompt_content,
        invocation_state=None,
        model_state=None,
        cancel_signal=None,
        agent_metadata=None,
    )


@pytest.mark.asyncio
async def test_stream_messages_empty_system_prompt_content(agenerator, alist):
    """Test stream_messages with empty system_prompt_content."""
    mock_model = unittest.mock.MagicMock()
    mock_model.stream.return_value = agenerator(
        [
            {"contentBlockDelta": {"delta": {"text": "test"}}},
            {"contentBlockStop": {}},
            {"messageStop": {"stopReason": "end_turn"}},
        ]
    )

    stream = strands.event_loop.streaming.stream_messages(
        mock_model,
        messages=[{"role": "user", "content": [{"text": "Hello"}]}],
        tool_specs=[],
        system_prompt=None,
        system_prompt_content=[],
    )

    await alist(stream)

    # Verify model.stream was called with None system_prompt
    mock_model.stream.assert_called_with(
        [{"role": "user", "content": [{"text": "Hello"}]}],
        None,
        None,
        tool_choice=None,
        system_prompt_content=[],
        invocation_state=None,
        model_state=None,
        cancel_signal=None,
        agent_metadata=None,
    )


@pytest.mark.asyncio
async def test_stream_messages_none_system_prompt_content(agenerator, alist):
    """Test stream_messages with None system_prompt_content."""
    mock_model = unittest.mock.MagicMock()
    mock_model.stream.return_value = agenerator(
        [
            {"contentBlockDelta": {"delta": {"text": "test"}}},
            {"contentBlockStop": {}},
            {"messageStop": {"stopReason": "end_turn"}},
        ]
    )

    stream = strands.event_loop.streaming.stream_messages(
        mock_model,
        system_prompt_content=None,
        messages=[{"role": "user", "content": [{"text": "Hello"}]}],
        tool_specs=None,
        system_prompt=None,
    )

    tru_events = await alist(stream)

    # Verify model.stream was called with None system_prompt and empty lists
    mock_model.stream.assert_called_with(
        [{"role": "user", "content": [{"text": "Hello"}]}],
        None,
        None,
        tool_choice=None,
        system_prompt_content=None,
        invocation_state=None,
        model_state=None,
        cancel_signal=None,
        agent_metadata=None,
    )

    # Ensure that we're getting typed events coming out of process_stream
    non_typed_events = [event for event in tru_events if not isinstance(event, TypedEvent)]
    assert non_typed_events == []


@pytest.mark.asyncio
async def test_stream_messages_normalizes_messages(agenerator, alist):
    mock_model = unittest.mock.MagicMock()
    mock_model.stream.return_value = agenerator(
        [
            {"contentBlockDelta": {"delta": {"text": "test"}}},
            {"contentBlockStop": {}},
            {"messageStop": {"stopReason": "end_turn"}},
        ]
    )

    messages: Messages = [
        # blank text
        {"role": "assistant", "content": [{"text": "a"}, {"text": " \n"}, {"toolUse": {"name": "a_name"}}]},
        {"role": "assistant", "content": [{"text": ""}, {"toolUse": {"name": "a_name"}}]},
        {"role": "assistant", "content": [{"text": "a"}, {"text": " \n"}]},
        # Invalid names
        {"role": "assistant", "content": [{"toolUse": {"name": "invalid name"}}]},
        {"role": "assistant", "content": [{"toolUse": {}}]},
    ]

    await alist(
        strands.event_loop.streaming.stream_messages(
            mock_model,
            system_prompt_content=[{"text": "test prompt"}],
            messages=messages,
            tool_specs=None,
            system_prompt="test prompt",
        )
    )

    assert mock_model.stream.call_args[0][0] == [
        # blank text
        {"content": [{"text": "a"}, {"toolUse": {"name": "a_name"}}], "role": "assistant"},
        {"content": [{"toolUse": {"name": "a_name"}}], "role": "assistant"},
        {"content": [{"text": "a"}, {"text": "[blank text]"}], "role": "assistant"},
        # Invalid names
        {"content": [{"toolUse": {"name": "INVALID_TOOL_NAME"}}], "role": "assistant"},
        {"content": [{"toolUse": {"name": "INVALID_TOOL_NAME"}}], "role": "assistant"},
    ]


@pytest.mark.asyncio
async def test_process_stream_overrides_end_turn_when_tool_use_present(agenerator, alist):
    response = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"contentBlockIndex": 0, "start": {"toolUse": {"toolUseId": "t1", "name": "myTool"}}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": '{"key": "val"}'}}, "contentBlockIndex": 0}},
        {"contentBlockStop": {"contentBlockIndex": 0}},
        {"messageStop": {"stopReason": "end_turn"}},
        {
            "metadata": {
                "usage": {"inputTokens": 10, "outputTokens": 20, "totalTokens": 30},
                "metrics": {"latencyMs": 100},
            }
        },
    ]

    stream = strands.event_loop.streaming.process_stream(agenerator(response))
    last_event = cast(ModelStopReason, (await alist(stream))[-1])

    assert last_event["stop"][0] == "tool_use"


@pytest.mark.asyncio
async def test_process_stream_keeps_end_turn_when_no_tool_use(agenerator, alist):
    response = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"delta": {"text": "Hello!"}, "contentBlockIndex": 0}},
        {"contentBlockStop": {"contentBlockIndex": 0}},
        {"messageStop": {"stopReason": "end_turn"}},
        {
            "metadata": {
                "usage": {"inputTokens": 10, "outputTokens": 20, "totalTokens": 30},
                "metrics": {"latencyMs": 100},
            }
        },
    ]

    stream = strands.event_loop.streaming.process_stream(agenerator(response))
    last_event = cast(ModelStopReason, (await alist(stream))[-1])

    assert last_event["stop"][0] == "end_turn"


@pytest.mark.asyncio
async def test_process_stream_keeps_tool_use_stop_reason_unchanged(agenerator, alist):
    response = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"contentBlockIndex": 0, "start": {"toolUse": {"toolUseId": "t1", "name": "myTool"}}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": "{}"}}, "contentBlockIndex": 0}},
        {"contentBlockStop": {"contentBlockIndex": 0}},
        {"messageStop": {"stopReason": "tool_use"}},
        {
            "metadata": {
                "usage": {"inputTokens": 10, "outputTokens": 20, "totalTokens": 30},
                "metrics": {"latencyMs": 100},
            }
        },
    ]

    stream = strands.event_loop.streaming.process_stream(agenerator(response))
    last_event = cast(ModelStopReason, (await alist(stream))[-1])

    assert last_event["stop"][0] == "tool_use"


def test_handle_content_block_delta_captures_tool_use_id_and_name_from_delta():
    """Delta events that include toolUseId and name should populate current_tool_use."""
    event = {"delta": {"toolUse": {"input": '{"x": 1}', "toolUseId": "abc123", "name": "output_slide"}}}
    state = {"current_tool_use": {}}

    updated_state, _ = strands.event_loop.streaming.handle_content_block_delta(event, state)

    assert updated_state["current_tool_use"] == {
        "toolUseId": "abc123",
        "name": "output_slide",
        "input": '{"x": 1}',
    }


def test_handle_content_block_delta_does_not_override_existing_tool_use_id_and_name():
    """toolUseId and name from contentBlockStart should not be overridden by a later delta."""
    event = {"delta": {"toolUse": {"input": '{"x": 1}', "toolUseId": "from_delta", "name": "from_delta"}}}
    state = {"current_tool_use": {"toolUseId": "from_start", "name": "from_start", "input": ""}}

    updated_state, _ = strands.event_loop.streaming.handle_content_block_delta(event, state)

    assert updated_state["current_tool_use"] == {
        "toolUseId": "from_start",
        "name": "from_start",
        "input": '{"x": 1}',
    }


def test_handle_content_block_delta_tool_use_without_input_key():
    """A toolUse delta missing the input key should not raise KeyError."""
    event = {"delta": {"toolUse": {}}}
    state = {"current_tool_use": {"toolUseId": "t1", "name": "tool"}}

    updated_state, _ = strands.event_loop.streaming.handle_content_block_delta(event, state)

    assert updated_state["current_tool_use"]["input"] == ""


def test_handle_content_block_stop_skips_incomplete_tool_use_missing_id(caplog):
    """A tool use block missing toolUseId is skipped with a warning."""
    import logging

    state = {
        "content": [],
        "current_tool_use": {"name": "output_slide", "input": '{"x": 1}'},
        "text": "",
        "reasoningText": "",
        "citationsContent": [],
    }

    with caplog.at_level(logging.WARNING, logger="strands.event_loop.streaming"):
        updated_state = strands.event_loop.streaming.handle_content_block_stop(state)

    assert updated_state["content"] == []
    assert updated_state["current_tool_use"] == {}
    assert "incomplete tool use block" in caplog.text


def test_handle_content_block_stop_skips_incomplete_tool_use_missing_name(caplog):
    """A tool use block missing name is skipped with a warning."""
    import logging

    state = {
        "content": [],
        "current_tool_use": {"toolUseId": "abc123", "input": '{"x": 1}'},
        "text": "",
        "reasoningText": "",
        "citationsContent": [],
    }

    with caplog.at_level(logging.WARNING, logger="strands.event_loop.streaming"):
        updated_state = strands.event_loop.streaming.handle_content_block_stop(state)

    assert updated_state["content"] == []
    assert updated_state["current_tool_use"] == {}
    assert "incomplete tool use block" in caplog.text


@pytest.mark.asyncio
async def test_process_stream_tool_use_info_in_delta(agenerator, alist):
    """Models that provide toolUseId and name in contentBlockDelta (not contentBlockStart) work correctly."""
    response = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {}}},
        {
            "contentBlockDelta": {
                "delta": {"toolUse": {"input": '{"title": "Test"}', "toolUseId": "xyz789", "name": "output_slide"}}
            }
        },
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "tool_use"}},
        {
            "metadata": {
                "usage": {"inputTokens": 5, "outputTokens": 10, "totalTokens": 15},
                "metrics": {"latencyMs": 50},
            }
        },
    ]

    stream = strands.event_loop.streaming.process_stream(agenerator(response))
    events = await alist(stream)
    last_event = cast(ModelStopReason, events[-1])

    stop_reason, message, _, _ = last_event["stop"]
    assert stop_reason == "tool_use"
    assert len(message["content"]) == 1
    tool_use = message["content"][0]["toolUse"]
    assert tool_use == {"toolUseId": "xyz789", "name": "output_slide", "input": {"title": "Test"}}


@pytest.mark.asyncio
async def test_stream_messages_forwards_cancel_signal_to_model(agenerator, alist):
    """The model receives the exact cancellation event the SDK checkpoints on."""
    mock_model = unittest.mock.MagicMock()
    mock_model.stream.return_value = agenerator([{"contentBlockStop": {}}, {"messageStop": {"stopReason": "end_turn"}}])
    cancel_signal = threading.Event()

    stream = strands.event_loop.streaming.stream_messages(
        mock_model,
        system_prompt=None,
        messages=[{"role": "user", "content": [{"text": "Hello"}]}],
        tool_specs=None,
        system_prompt_content=None,
        cancel_signal=cancel_signal,
    )

    await alist(stream)

    assert mock_model.stream.call_args.kwargs["cancel_signal"] is cancel_signal


def _declared_stream_keywords() -> set[str]:
    return {
        name
        for name, parameter in inspect.signature(Model.stream).parameters.items()
        if parameter.kind is inspect.Parameter.KEYWORD_ONLY
    }


class _StreamKeywordSpy(MockedModelProvider):
    """Records the keyword arguments the event loop hands to stream()."""

    def __init__(self, agent_responses):
        super().__init__(agent_responses)
        self.seen_keywords: set[str] = set()

    async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
        self.seen_keywords |= set(kwargs)
        async for event in super().stream(messages, tool_specs, system_prompt, **kwargs):
            yield event


@pytest.mark.asyncio
async def test_stream_messages_sends_only_keywords_declared_on_the_model_abc():
    """A provider that spells out the keyword-only parameters of Model.stream still receives every keyword.

    Guards https://github.com/strands-agents/harness-sdk/issues/4206.
    """
    model = _StreamKeywordSpy([{"role": "assistant", "content": [{"text": "ok"}]}])

    await strands.Agent(model=model, callback_handler=None).invoke_async("hello")

    assert model.seen_keywords
    tru_undeclared = model.seen_keywords - _declared_stream_keywords()
    exp_undeclared: set[str] = set()
    assert tru_undeclared == exp_undeclared


@pytest.mark.asyncio
async def test_stream_messages_sends_dynamic_trailing_blocks_as_a_declared_keyword(agenerator, alist):
    """The cache-point hint reaches the model only when non-zero, so it needs the same declaration.

    Guards https://github.com/strands-agents/harness-sdk/issues/4206.
    """
    mock_model = unittest.mock.MagicMock()
    mock_model.stream.return_value = agenerator([{"contentBlockStop": {}}])

    stream = strands.event_loop.streaming.stream_messages(
        mock_model,
        system_prompt=None,
        messages=[{"role": "user", "content": [{"text": "Hello"}]}],
        tool_specs=None,
        system_prompt_content=None,
        dynamic_trailing_blocks=2,
    )

    await alist(stream)

    assert mock_model.stream.call_args.kwargs["dynamic_trailing_blocks"] == 2
    tru_undeclared = set(mock_model.stream.call_args.kwargs) - _declared_stream_keywords()
    exp_undeclared: set[str] = set()
    assert tru_undeclared == exp_undeclared


@pytest.mark.asyncio
async def test_stream_messages_forwards_structured_output_model_to_model(agenerator, alist):
    class Answer(pydantic.BaseModel):
        value: str

    mock_model = unittest.mock.MagicMock()
    mock_model.stream.return_value = agenerator([{"contentBlockStop": {}}, {"messageStop": {"stopReason": "end_turn"}}])

    stream = strands.event_loop.streaming.stream_messages(
        mock_model,
        system_prompt=None,
        messages=[{"role": "user", "content": [{"text": "Hello"}]}],
        tool_specs=None,
        structured_output_model=Answer,
    )

    await alist(stream)

    assert mock_model.stream.call_args.kwargs["structured_output_model"] is Answer


@pytest.mark.parametrize("text", ["", "plan"])
def test_handle_content_block_stop_keeps_reasoning_provider_data_on_its_block(text):
    provider_data = {"provider": "openai_responses", "modelId": "m", "data": {"id": "rs_1"}}
    state = {"content": [], "current_tool_use": {}, "text": "", "reasoningText": "", "citationsContent": []}
    for delta in ([{"text": text}] if text else []) + [{"providerData": provider_data}]:
        state, _ = strands.event_loop.streaming.handle_content_block_delta(
            {"delta": {"reasoningContent": delta}}, state
        )

    state = strands.event_loop.streaming.handle_content_block_stop(state)

    reasoning = {"reasoningText": {"text": text}} if text else {}
    assert state["content"] == [{"reasoningContent": {**reasoning, "providerData": provider_data}}]
    assert "reasoningProviderData" not in state


def test_handle_content_block_delta_keeps_provider_data_sent_with_text():
    provider_data = {"provider": "openai_responses", "modelId": "m", "data": {"id": "rs_1"}}
    state = {"content": [], "current_tool_use": {}, "text": "", "reasoningText": "", "citationsContent": []}
    delta = {"reasoningContent": {"text": "plan", "providerData": provider_data}}

    state, _ = strands.event_loop.streaming.handle_content_block_delta({"delta": delta}, state)
    state = strands.event_loop.streaming.handle_content_block_stop(state)

    assert state["content"] == [
        {"reasoningContent": {"reasoningText": {"text": "plan"}, "providerData": provider_data}}
    ]


def test_handle_content_block_delta_keeps_a_redacted_payloads_tag_on_its_own_block():
    tag = {"provider": "anthropic", "modelId": "m", "data": {}}
    state = {"content": [], "current_tool_use": {}, "text": "", "reasoningText": "", "citationsContent": []}
    for delta in [
        {"text": "plan"},
        {"signature": "SIG", "providerData": tag},
        {"redactedContent": b"x", "providerData": tag},
    ]:
        state, _ = strands.event_loop.streaming.handle_content_block_delta(
            {"delta": {"reasoningContent": delta}}, state
        )

    state = strands.event_loop.streaming.handle_content_block_stop(state)

    assert state["content"] == [
        {"reasoningContent": {"reasoningText": {"text": "plan", "signature": "SIG"}, "providerData": tag}},
        {"reasoningContent": {"redactedContent": b"x", "providerData": tag}},
    ]
