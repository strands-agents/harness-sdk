import asyncio
import copy
import importlib
import importlib.metadata
import json
import logging
import mimetypes
import re
import threading
import types
import unittest.mock
import warnings

import anthropic
import httpx
import pydantic
import pytest

import strands
from strands.agent.agent_metadata import AgentMetadata
from strands.event_loop.streaming import process_stream
from strands.models import Model, ModelCapabilities, ModelInfo, ModelLimits, SummarizeResult
from strands.models._model_info import _accepts_mime_type, lookup_model_info
from strands.models._model_proxy import ModelProxy
from strands.models.anthropic import AnthropicModel
from strands.models.model import CacheConfig, CacheToolsConfig
from strands.tools import convert_pydantic_to_tool_spec
from strands.types.exceptions import ContextWindowOverflowException, ModelThrottledException

WEB_SEARCH_TOOL = {"type": "web_search_20260318", "name": "web_search", "max_uses": 3}


@pytest.fixture
def anthropic_client():
    with unittest.mock.patch.object(strands.models.anthropic.anthropic, "AsyncAnthropic") as mock_client_cls:
        yield mock_client_cls.return_value


@pytest.fixture
def model_id():
    return "m1"


@pytest.fixture
def max_tokens():
    return 1


@pytest.fixture
def model(anthropic_client, model_id, max_tokens):
    _ = anthropic_client

    return AnthropicModel(model_id=model_id, max_tokens=max_tokens)


@pytest.fixture
def thinking_messages():
    return [
        {"role": "user", "content": [{"text": "hi"}]},
        {
            "role": "assistant",
            "content": [
                {"reasoningContent": {"reasoningText": {"text": "thought", "signature": "sig"}}},
                {"text": "yo"},
            ],
        },
        {"role": "user", "content": [{"text": "test"}]},
    ]


@pytest.fixture
def system_prompt():
    return "s1"


@pytest.fixture
def test_output_model_cls():
    class TestOutputModel(pydantic.BaseModel):
        name: str
        age: int

    return TestOutputModel


def generate_mock_stream_context(events, final_message=None):
    mock_stream = unittest.mock.AsyncMock()

    async def mock_aiter(self):
        for event in events:
            yield event

    mock_stream.__aiter__ = mock_aiter
    if isinstance(final_message, Exception):
        mock_stream.get_final_message.side_effect = final_message
    elif final_message:
        mock_stream.get_final_message.return_value = final_message

    mock_context = unittest.mock.AsyncMock()
    mock_context.__aenter__.return_value = mock_stream
    return mock_context


def test__init__model_configs(anthropic_client, model_id, max_tokens):
    _ = anthropic_client

    model = AnthropicModel(model_id=model_id, max_tokens=max_tokens, params={"temperature": 1})

    tru_temperature = model.get_config().get("params")
    exp_temperature = {"temperature": 1}

    assert tru_temperature == exp_temperature


def test__init__auto_populates_context_window_limit(anthropic_client):
    _ = anthropic_client

    model = AnthropicModel(model_id="claude-sonnet-4-6", max_tokens=1)

    assert model.get_config().get("context_window_limit") == 1_000_000


def test__init__explicit_context_window_limit_not_overridden(anthropic_client):
    _ = anthropic_client

    model = AnthropicModel(model_id="claude-sonnet-4-6", max_tokens=1, context_window_limit=100_000)

    assert model.get_config().get("context_window_limit") == 100_000


def test__init__unknown_model_no_context_window_limit(anthropic_client):
    _ = anthropic_client

    model = AnthropicModel(model_id="unknown-model", max_tokens=1)

    assert model.get_config().get("context_window_limit") is None


def test__init__defaults_max_tokens_to_the_model_info_output_limit(anthropic_client, messages):
    _ = anthropic_client

    model = AnthropicModel(model_id="claude-sonnet-4-6")

    assert model.get_config()["max_tokens"] == 128_000
    assert model.format_request(messages)["max_tokens"] == 128_000


def test__init__defaults_max_tokens_from_the_model_info_override(anthropic_client, messages):
    _ = anthropic_client

    model = AnthropicModel(model_id="unknown-model", model_info=ModelInfo(limits=ModelLimits(max_output_tokens=2_000)))

    assert model.format_request(messages)["max_tokens"] == 2_000


def test__init__explicit_max_tokens_wins_over_the_model_info_output_limit(anthropic_client, messages):
    _ = anthropic_client

    model = AnthropicModel(model_id="claude-sonnet-4-6", max_tokens=1)

    assert model.get_config()["max_tokens"] == 1
    assert model.format_request(messages)["max_tokens"] == 1


_DEFAULT_MAX_TOKENS_WARNING = r"max_tokens=<64000> \| using default max_tokens, which is subject to change"


@pytest.mark.parametrize(
    "model_id", ["unknown-model", "claude-mythos-preview"], ids=["unknown model", "listed model without a limit"]
)
def test__init__falls_back_to_the_default_max_tokens_when_the_model_info_has_no_output_limit(
    anthropic_client, messages, model_id
):
    _ = anthropic_client

    with pytest.warns(UserWarning, match=_DEFAULT_MAX_TOKENS_WARNING):
        model = AnthropicModel(model_id=model_id)

    assert model.get_config()["max_tokens"] == 64_000
    assert model.format_request(messages)["max_tokens"] == 64_000


def test__init__treats_an_explicit_none_max_tokens_as_unset(anthropic_client, messages):
    _ = anthropic_client

    model = AnthropicModel(model_id="claude-sonnet-4-6", max_tokens=None)

    assert model.get_config()["max_tokens"] == 128_000
    assert model.format_request(messages)["max_tokens"] == 128_000


def test__init__no_default_max_tokens_warning_when_the_model_info_has_a_limit(anthropic_client, captured_warnings):
    _ = anthropic_client

    AnthropicModel(model_id="claude-sonnet-4-6").get_config()

    assert not [w for w in captured_warnings if "using default max_tokens" in str(w.message)]


def test_default_max_tokens_warning_is_emitted_once_at_construction(anthropic_client, messages):
    _ = anthropic_client

    with warnings.catch_warnings(record=True) as captured:
        warnings.simplefilter("default")
        for _ in range(2):
            model = AnthropicModel(model_id="unknown-model")
        model.get_config()
        model.format_request(messages)
        model.update_config(model_id="other-unknown-model")

    assert len([w for w in captured if "using default max_tokens" in str(w.message)]) == 1


def test_update_config_re_resolves_the_default_max_tokens(anthropic_client, messages):
    _ = anthropic_client
    model = AnthropicModel(model_id="claude-sonnet-4-6")

    model.update_config(model_id="claude-opus-4-1")

    assert model.format_request(messages)["max_tokens"] == 32_000


@pytest.mark.parametrize(
    ("init_config", "model_config", "expected"),
    [
        ({}, {"model_id": "unknown-model"}, 64_000),
        ({"max_tokens": 1}, {"max_tokens": None}, 128_000),
    ],
    ids=["model info has no limit", "explicit none"],
)
def test_update_config_falls_back_without_max_tokens(anthropic_client, messages, init_config, model_config, expected):
    _ = anthropic_client
    model = AnthropicModel(model_id="claude-sonnet-4-6", **init_config)

    model.update_config(**model_config)

    assert model.get_config()["max_tokens"] == expected
    assert model.format_request(messages)["max_tokens"] == expected


def test__init__uses_params_max_tokens_when_the_model_info_has_no_output_limit(anthropic_client, messages):
    _ = anthropic_client
    model = AnthropicModel(model_id="unknown-model", params={"max_tokens": 1000})

    assert model.get_config()["max_tokens"] == 1000
    assert model.format_request(messages)["max_tokens"] == 1000


@pytest.mark.parametrize("model_config", [{}, {"max_tokens": 500}, {"max_tokens": None}])
def test_get_config_reports_params_max_tokens_since_it_is_what_is_sent(anthropic_client, messages, model_config):
    _ = anthropic_client
    model = AnthropicModel(model_id="claude-sonnet-4-6", params={"max_tokens": 1000}, **model_config)

    assert model.get_config()["max_tokens"] == 1000
    assert model.format_request(messages)["max_tokens"] == 1000


@pytest.mark.asyncio
async def test__init__with_client_uses_injected_client(model_id, max_tokens, alist):
    injected_client = unittest.mock.Mock()
    injected_client.messages.stream.return_value = generate_mock_stream_context(
        [], final_message=unittest.mock.Mock(usage=unittest.mock.Mock(model_dump=lambda: {}))
    )

    with unittest.mock.patch.object(strands.models.anthropic.anthropic, "AsyncAnthropic") as mock_client_cls:
        model = AnthropicModel(client=injected_client, model_id=model_id, max_tokens=max_tokens)
        await alist(model.stream([{"role": "user", "content": [{"text": "hi"}]}]))

    assert model.client is injected_client
    mock_client_cls.assert_not_called()
    injected_client.messages.stream.assert_called_once_with(
        max_tokens=max_tokens,
        messages=[{"role": "user", "content": [{"type": "text", "text": "hi"}]}],
        model=model_id,
        tools=[],
    )


def test__init__with_client_and_client_args_raises(model_id, max_tokens):
    with pytest.raises(ValueError, match="Only one of 'client' or 'client_args'"):
        AnthropicModel(
            client=unittest.mock.Mock(), client_args={"api_key": "k"}, model_id=model_id, max_tokens=max_tokens
        )


def test__init__adds_strands_to_the_sdk_user_agent(model_id, max_tokens, monkeypatch):
    monkeypatch.delenv("ANTHROPIC_CUSTOM_HEADERS", raising=False)
    default_headers = {"anthropic-beta": "b"}

    model = AnthropicModel(
        client_args={"api_key": "k", "default_headers": default_headers}, model_id=model_id, max_tokens=max_tokens
    )

    strands_version = importlib.metadata.version("strands-agents")
    assert model.client.default_headers["User-Agent"] == f"{model.client.user_agent} strands-agents/{strands_version}"
    assert model.client.default_headers["anthropic-beta"] == "b"
    assert default_headers == {"anthropic-beta": "b"}


@pytest.mark.parametrize(
    ("client_args", "custom_headers"),
    [
        ({"default_headers": {"user-agent": "mine/1.0"}}, None),
        ({}, "X-Other: 1\nuser-agent: mine/1.0"),
    ],
    ids=["default_headers", "ANTHROPIC_CUSTOM_HEADERS"],
)
def test__init__keeps_a_user_agent_the_caller_sets(
    anthropic_client, client_args, custom_headers, model_id, max_tokens, monkeypatch
):
    _ = anthropic_client
    if custom_headers is None:
        monkeypatch.delenv("ANTHROPIC_CUSTOM_HEADERS", raising=False)
    else:
        monkeypatch.setenv("ANTHROPIC_CUSTOM_HEADERS", custom_headers)

    AnthropicModel(client_args=client_args, model_id=model_id, max_tokens=max_tokens)

    strands.models.anthropic.anthropic.AsyncAnthropic.assert_called_once_with(**client_args)


def test_update_config(model, model_id):
    model.update_config(model_id=model_id)

    tru_model_id = model.get_config().get("model_id")
    exp_model_id = model_id

    assert tru_model_id == exp_model_id


def test_cache_key_round_trips_through_config(model):
    """Anthropic accepts and preserves cache_config.cache_key through update_config/get_config."""
    model.update_config(cache_config=CacheConfig(cache_key="tenant-42"))

    assert model.get_config()["cache_config"].cache_key == "tenant-42"


def test_cache_key_does_not_change_request_shape(anthropic_client, messages, model_id, max_tokens):
    """Anthropic ignores cache_key: two configs differing only in cache_key format identically."""
    _ = anthropic_client
    without_key = AnthropicModel(model_id=model_id, max_tokens=max_tokens, cache_config=CacheConfig())
    with_key = AnthropicModel(model_id=model_id, max_tokens=max_tokens, cache_config=CacheConfig(cache_key="tenant-42"))

    assert with_key.format_request(messages) == without_key.format_request(messages)


def test_format_request_default(model, messages, model_id, max_tokens):
    tru_request = model.format_request(messages)
    exp_request = {
        "max_tokens": max_tokens,
        "messages": [{"role": "user", "content": [{"type": "text", "text": "test"}]}],
        "model": model_id,
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_request_with_params(model, messages, model_id, max_tokens):
    model.update_config(params={"temperature": 1})

    tru_request = model.format_request(messages)
    exp_request = {
        "max_tokens": max_tokens,
        "messages": [{"role": "user", "content": [{"type": "text", "text": "test"}]}],
        "model": model_id,
        "tools": [],
        "extra_body": {"temperature": 1},
    }

    assert tru_request == exp_request


def test_format_request_routes_sampling_params_through_extra_body(model, messages):
    params = {"temperature": 0.2, "top_k": 4, "metadata": {"user_id": "u1"}, "extra_body": {"service_tier": "auto"}}
    model.update_config(params=copy.deepcopy(params))

    tru_request = model.format_request(messages)

    assert tru_request["extra_body"] == {"temperature": 0.2, "top_k": 4, "service_tier": "auto"}
    assert tru_request["metadata"] == {"user_id": "u1"}
    assert not {"temperature", "top_k"} & tru_request.keys()
    assert model.get_config()["params"] == params


def test_format_request_rejects_sampling_param_set_in_params_and_extra_body(model, messages):
    model.update_config(params={"temperature": 0.2, "extra_body": {"temperature": 0.5}})

    with pytest.raises(
        ValueError, match=r"params=<\['temperature'\]> \| set both in params and in params\['extra_body'\]"
    ):
        model.format_request(messages)


@pytest.mark.parametrize("api_version", ["2026-10-21", "2027-01-01"])
@pytest.mark.parametrize("params", [{"temperature": 0.2}, {"extra_body": {"top_p": 0.9}}])
def test_format_request_rejects_sampling_params_on_current_api_version(
    anthropic_client, model, messages, params, api_version
):
    anthropic_client.default_headers = {"anthropic-version": api_version}
    model.update_config(params=params)

    with pytest.raises(ValueError) as exc_info:
        model.format_request(messages)

    assert f"anthropic_version=<{api_version}>" in str(exc_info.value)
    assert '"anthropic-version": "2023-06-01"' in str(exc_info.value)


@pytest.mark.parametrize(
    ("default_headers", "params"),
    [
        ({"anthropic-version": "2023-06-01"}, {"temperature": 0.2}),
        ({"anthropic-version": "2023-01-01"}, {"temperature": 0.2}),
        # A user header cased unlike the SDK default is listed ahead of it and is what reaches the wire.
        ({"Anthropic-Version": "2023-06-01", "anthropic-version": "2026-10-21"}, {"temperature": 0.2}),
        (
            {"anthropic-version": "2026-10-21"},
            {"temperature": 0.2, "extra_headers": {"Anthropic-Version": "2023-06-01"}},
        ),
        ({"anthropic-version": "2026-10-21"}, {"metadata": {"user_id": "u1"}}),
    ],
)
def test_format_request_allows_sampling_params_on_legacy_api_version(
    anthropic_client, model, messages, default_headers, params
):
    anthropic_client.default_headers = default_headers
    model.update_config(params=params)

    tru_request = model.format_request(messages)

    assert tru_request.get("extra_body", {}).get("temperature") == params.get("temperature")


@pytest.mark.parametrize(
    ("api_version", "exp_assistant_content"),
    [
        (
            "2023-06-01",
            [
                {"type": "text", "text": "see"},
                {
                    "type": "document",
                    "source": {"data": "a", "media_type": "text/plain", "type": "text"},
                    "title": "doc",
                },
            ],
        ),
        (
            "2023-01-01",
            [
                {"type": "text", "text": "see"},
                {
                    "type": "document",
                    "source": {"data": "a", "media_type": "text/plain", "type": "text"},
                    "title": "doc",
                },
            ],
        ),
        ("2026-10-21", [{"type": "text", "text": "see"}]),
        ("2027-01-01", [{"type": "text", "text": "see"}]),
    ],
)
def test_format_request_assistant_document_blocks_by_api_version(
    anthropic_client, model, caplog, api_version, exp_assistant_content
):
    caplog.set_level(logging.WARNING, logger="strands.models.anthropic")
    anthropic_client.default_headers = {"anthropic-version": api_version}
    document = {"document": {"format": "txt", "name": "doc", "source": {"bytes": b"a"}}}
    messages = [
        {"role": "user", "content": [{"text": "read"}, document]},
        {"role": "assistant", "content": [{"text": "see"}, document]},
        {"role": "user", "content": [{"text": "ok"}]},
    ]

    tru_request = model.format_request(messages)

    assert tru_request["messages"][1]["content"] == exp_assistant_content
    assert tru_request["messages"][0]["content"][1]["type"] == "document"
    skipped_logs = [
        record.getMessage() for record in caplog.records if "Assistant document blocks" in record.getMessage()
    ]
    assert skipped_logs == (
        []
        if api_version < "2026-10-21"
        else ["count=<1> | Assistant document blocks are not supported by this API version | skipping content block"]
    )


def test_format_request_with_system_prompt(model, messages, model_id, max_tokens, system_prompt):
    tru_request = model.format_request(messages, system_prompt=system_prompt)
    exp_request = {
        "max_tokens": max_tokens,
        "messages": [{"role": "user", "content": [{"type": "text", "text": "test"}]}],
        "model": model_id,
        "system": system_prompt,
        "tools": [],
    }

    assert tru_request == exp_request


@pytest.mark.parametrize(
    ("content", "formatted_content"),
    [
        # PDF
        (
            {
                "document": {"format": "pdf", "name": "test doc", "source": {"bytes": b"pdf"}},
            },
            {
                "source": {
                    "data": "cGRm",
                    "media_type": "application/pdf",
                    "type": "base64",
                },
                "title": "test doc",
                "type": "document",
            },
        ),
        # Plain text
        (
            {
                "document": {"format": "txt", "name": "test doc", "source": {"bytes": b"txt"}},
            },
            {
                "source": {
                    "data": "txt",
                    "media_type": "text/plain",
                    "type": "text",
                },
                "title": "test doc",
                "type": "document",
            },
        ),
        # Text-file format delivered as plain text
        (
            {
                "document": {"format": "csv", "name": "test doc", "source": {"bytes": b"a,b\n1,2"}},
            },
            {
                "source": {
                    "data": "a,b\n1,2",
                    "media_type": "text/plain",
                    "type": "text",
                },
                "title": "test doc",
                "type": "document",
            },
        ),
        (
            {
                "document": {"format": "json", "name": "test doc", "source": {"bytes": b'{"city":"Tokyo"}'}},
            },
            {
                "source": {
                    "data": '{"city":"Tokyo"}',
                    "media_type": "text/plain",
                    "type": "text",
                },
                "title": "test doc",
                "type": "document",
            },
        ),
        (
            {
                "document": {"format": "xml", "name": "test doc", "source": {"bytes": b"<city>Tokyo</city>"}},
            },
            {
                "source": {
                    "data": "<city>Tokyo</city>",
                    "media_type": "text/plain",
                    "type": "text",
                },
                "title": "test doc",
                "type": "document",
            },
        ),
    ],
)
def test_format_request_with_document(content, formatted_content, model, model_id, max_tokens):
    messages = [
        {
            "role": "user",
            "content": [content],
        },
    ]

    tru_request = model.format_request(messages)
    exp_request = {
        "max_tokens": max_tokens,
        "messages": [
            {
                "role": "user",
                "content": [formatted_content],
            },
        ],
        "model": model_id,
        "tools": [],
    }

    assert tru_request == exp_request


# Guards against https://github.com/strands-agents/harness-sdk/issues/3789: formats Anthropic cannot
# accept must raise client-side instead of being sent in a request shape the API rejects.
@pytest.mark.parametrize("document_format", ["doc", "docx", "xls", "xlsx"])
def test_format_request_with_unsupported_document_format(document_format, model):
    messages = [
        {
            "role": "user",
            "content": [
                {"document": {"format": document_format, "name": "test doc", "source": {"bytes": b"content"}}},
            ],
        },
    ]

    expected_message = f"content_type=<document>, format=<{document_format}> | unsupported format"
    with pytest.raises(TypeError, match=re.escape(expected_message)):
        model.format_request(messages)


def test_format_request_with_non_utf8_text_document(model):
    messages = [
        {
            "role": "user",
            "content": [
                {"document": {"format": "csv", "name": "test doc", "source": {"bytes": b"caf\xe9"}}},
            ],
        },
    ]

    expected_message = "content_type=<document>, format=<csv> | document is not valid utf-8 text"
    with pytest.raises(TypeError, match=re.escape(expected_message)):
        model.format_request(messages)


def test_format_request_with_image(model, model_id, max_tokens):
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "image": {
                        "format": "jpg",
                        "source": {"bytes": b"base64encodedimage"},
                    },
                },
            ],
        },
    ]

    tru_request = model.format_request(messages)
    exp_request = {
        "max_tokens": max_tokens,
        "messages": [
            {
                "role": "user",
                "content": [
                    {
                        "source": {
                            "data": "YmFzZTY0ZW5jb2RlZGltYWdl",
                            "media_type": "image/jpeg",
                            "type": "base64",
                        },
                        "type": "image",
                    },
                ],
            },
        ],
        "model": model_id,
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_request_with_webp_image_does_not_depend_on_mimetypes(model, model_id, max_tokens, monkeypatch):
    monkeypatch.delitem(mimetypes.types_map, ".webp", raising=False)

    messages = [
        {
            "role": "user",
            "content": [{"image": {"format": "webp", "source": {"bytes": b"webpimage"}}}],
        },
    ]

    tru_request = model.format_request(messages)

    assert tru_request["messages"][0]["content"][0]["source"]["media_type"] == "image/webp"


# Guards against https://github.com/strands-agents/harness-sdk/issues/3789: formats Anthropic cannot
# accept must raise client-side instead of being sent with a media type the API rejects.
def test_format_request_with_unsupported_image_format(model):
    messages = [
        {
            "role": "user",
            "content": [{"image": {"format": "bmp", "source": {"bytes": b"bmpimage"}}}],
        },
    ]

    expected_message = "content_type=<image>, format=<bmp> | unsupported format"
    with pytest.raises(TypeError, match=re.escape(expected_message)):
        model.format_request(messages)


def test_format_request_with_reasoning(model, model_id, max_tokens):
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "reasoningContent": {
                        "reasoningText": {
                            "signature": "reasoning_signature",
                            "text": "reasoning_text",
                        },
                    },
                },
            ],
        },
    ]

    tru_request = model.format_request(messages)
    exp_request = {
        "max_tokens": max_tokens,
        "messages": [
            {
                "role": "user",
                "content": [
                    {
                        "signature": "reasoning_signature",
                        "thinking": "reasoning_text",
                        "type": "thinking",
                    },
                ],
            },
        ],
        "model": model_id,
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_request_drops_unsigned_reasoning(model, model_id, max_tokens, caplog):
    """Reasoning text replayed from another model family carries no signature, which Anthropic rejects."""
    caplog.set_level(logging.WARNING, logger="strands.models.anthropic")

    messages = [
        {
            "role": "assistant",
            "content": [
                {"reasoningContent": {"reasoningText": {"text": "reasoning_text"}}},
                {"reasoningContent": {"reasoningText": {"text": "more_reasoning_text"}}},
                {"text": "answer"},
            ],
        },
    ]

    tru_request = model.format_request(messages)
    exp_request = {
        "max_tokens": max_tokens,
        "messages": [
            {
                "role": "assistant",
                "content": [{"text": "answer", "type": "text"}],
            },
        ],
        "model": model_id,
        "tools": [],
    }

    assert tru_request == exp_request
    assert caplog.text.count("Unsigned reasoning content is not supported by Anthropic") == 1


def test_format_request_with_redacted_reasoning(model, model_id, max_tokens):
    messages = [
        {
            "role": "assistant",
            "content": [{"reasoningContent": {"redactedContent": b"redacted_reasoning"}}],
        },
    ]

    tru_request = model.format_request(messages)
    exp_request = {
        "max_tokens": max_tokens,
        "messages": [
            {
                "role": "assistant",
                "content": [{"data": "cmVkYWN0ZWRfcmVhc29uaW5n", "type": "redacted_thinking"}],
            },
        ],
        "model": model_id,
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_request_with_tool_result_preserves_non_ascii(model, model_id, max_tokens):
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
        "max_tokens": max_tokens,
        "messages": [
            {
                "role": "user",
                "content": [
                    {
                        "content": [{"text": '{"city": "東京"}', "type": "text"}],
                        "is_error": False,
                        "tool_use_id": "c1",
                        "type": "tool_result",
                    }
                ],
            }
        ],
        "model": model_id,
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_request_with_tool_use(model, model_id, max_tokens):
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

    tru_request = model.format_request(messages)
    exp_request = {
        "max_tokens": max_tokens,
        "messages": [
            {
                "role": "assistant",
                "content": [
                    {
                        "id": "c1",
                        "input": {"expression": "2+2"},
                        "name": "calculator",
                        "type": "tool_use",
                    },
                ],
            },
        ],
        "model": model_id,
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_request_with_tool_results(model, model_id, max_tokens):
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "c1",
                        "status": "success",
                        "content": [
                            {"text": "see image"},
                            {"json": ["see image"]},
                            {
                                "image": {
                                    "format": "jpg",
                                    "source": {"bytes": b"base64encodedimage"},
                                },
                            },
                        ],
                    }
                }
            ],
        }
    ]

    tru_request = model.format_request(messages)
    exp_request = {
        "max_tokens": max_tokens,
        "messages": [
            {
                "role": "user",
                "content": [
                    {
                        "content": [
                            {
                                "text": "see image",
                                "type": "text",
                            },
                            {
                                "text": '["see image"]',
                                "type": "text",
                            },
                            {
                                "source": {
                                    "data": "YmFzZTY0ZW5jb2RlZGltYWdl",
                                    "media_type": "image/jpeg",
                                    "type": "base64",
                                },
                                "type": "image",
                            },
                        ],
                        "is_error": False,
                        "tool_use_id": "c1",
                        "type": "tool_result",
                    },
                ],
            },
        ],
        "model": model_id,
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


def test_format_request_with_cache_point(model, model_id, max_tokens):
    messages = [
        {
            "role": "user",
            "content": [
                {"text": "cache me"},
                {"cachePoint": {"type": "default"}},
            ],
        },
    ]

    tru_request = model.format_request(messages)
    exp_request = {
        "max_tokens": max_tokens,
        "messages": [
            {
                "role": "user",
                "content": [
                    {
                        "cache_control": {"type": "ephemeral"},
                        "text": "cache me",
                        "type": "text",
                    },
                ],
            },
        ],
        "model": model_id,
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_request_with_empty_content(model, model_id, max_tokens):
    messages = [
        {
            "role": "user",
            "content": [],
        },
    ]

    tru_request = model.format_request(messages)
    exp_request = {
        "max_tokens": max_tokens,
        "messages": [],
        "model": model_id,
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_request_tool_choice_auto(model, messages, model_id, max_tokens):
    tool_specs = [{"description": "test tool", "name": "test_tool", "inputSchema": {"json": {"key": "value"}}}]
    tool_choice = {"auto": {}}

    tru_request = model.format_request(messages, tool_specs, tool_choice=tool_choice)
    exp_request = {
        "max_tokens": max_tokens,
        "messages": [{"role": "user", "content": [{"type": "text", "text": "test"}]}],
        "model": model_id,
        "tools": [
            {
                "name": "test_tool",
                "description": "test tool",
                "input_schema": {"key": "value"},
            }
        ],
        "tool_choice": {"type": "auto"},
    }

    assert tru_request == exp_request


def test_format_request_tool_choice_any(model, messages, model_id, max_tokens):
    tool_specs = [{"description": "test tool", "name": "test_tool", "inputSchema": {"json": {"key": "value"}}}]
    tool_choice = {"any": {}}

    tru_request = model.format_request(messages, tool_specs, tool_choice=tool_choice)
    exp_request = {
        "max_tokens": max_tokens,
        "messages": [{"role": "user", "content": [{"type": "text", "text": "test"}]}],
        "model": model_id,
        "tools": [
            {
                "name": "test_tool",
                "description": "test tool",
                "input_schema": {"key": "value"},
            }
        ],
        "tool_choice": {"type": "any"},
    }

    assert tru_request == exp_request


def test_format_request_tool_choice_tool(model, messages, model_id, max_tokens):
    tool_specs = [{"description": "test tool", "name": "test_tool", "inputSchema": {"json": {"key": "value"}}}]
    tool_choice = {"tool": {"name": "test_tool"}}

    tru_request = model.format_request(messages, tool_specs, tool_choice=tool_choice)
    exp_request = {
        "max_tokens": max_tokens,
        "messages": [{"role": "user", "content": [{"type": "text", "text": "test"}]}],
        "model": model_id,
        "tools": [
            {
                "name": "test_tool",
                "description": "test tool",
                "input_schema": {"key": "value"},
            }
        ],
        "tool_choice": {"name": "test_tool", "type": "tool"},
    }

    assert tru_request == exp_request


def test_format_chunk_message_start(model):
    event = {"type": "message_start"}

    tru_chunk = model.format_chunk(event)
    exp_chunk = {"messageStart": {"role": "assistant"}}

    assert tru_chunk == exp_chunk


def test_format_chunk_content_block_start_tool_use(model):
    event = {
        "content_block": {
            "id": "c1",
            "name": "calculator",
            "type": "tool_use",
        },
        "index": 0,
        "type": "content_block_start",
    }

    tru_chunk = model.format_chunk(event)
    exp_chunk = {
        "contentBlockStart": {
            "contentBlockIndex": 0,
            "start": {"toolUse": {"name": "calculator", "toolUseId": "c1"}},
        },
    }

    assert tru_chunk == exp_chunk


def test_format_chunk_content_block_start_other(model):
    event = {
        "content_block": {
            "type": "text",
        },
        "index": 0,
        "type": "content_block_start",
    }

    tru_chunk = model.format_chunk(event)
    exp_chunk = {
        "contentBlockStart": {
            "contentBlockIndex": 0,
            "start": {},
        },
    }

    assert tru_chunk == exp_chunk


@pytest.mark.parametrize(
    ("delta", "exp_delta"),
    [
        (
            {"type": "signature_delta", "signature": "s1"},
            {
                "reasoningContent": {
                    "signature": "s1",
                    "providerData": {"provider": "anthropic", "modelId": "m1", "data": {}},
                }
            },
        ),
        ({"type": "thinking_delta", "thinking": "t1"}, {"reasoningContent": {"text": "t1"}}),
        ({"type": "input_json_delta", "partial_json": "{"}, {"toolUse": {"input": "{"}}),
        ({"type": "text_delta", "text": "hello"}, {"text": "hello"}),
    ],
    ids=["signature_delta", "thinking_delta", "input_json_delta", "text_delta"],
)
def test_format_chunk_content_block_delta(delta, exp_delta, model):
    event = {"delta": delta, "index": 0, "type": "content_block_delta"}

    tru_chunk = model.format_chunk(event)
    exp_chunk = {"contentBlockDelta": {"contentBlockIndex": 0, "delta": exp_delta}}

    assert tru_chunk == exp_chunk


def test_format_chunk_content_block_delta_unknown(model):
    event = {
        "delta": {
            "type": "unknown",
        },
        "type": "content_block_delta",
    }

    with pytest.raises(RuntimeError, match="chunk_type=<content_block_delta>, delta=<unknown> | unknown type"):
        model.format_chunk(event)


def test_format_chunk_content_block_stop(model):
    event = {"type": "content_block_stop", "index": 0}

    tru_chunk = model.format_chunk(event)
    exp_chunk = {"contentBlockStop": {"contentBlockIndex": 0}}

    assert tru_chunk == exp_chunk


def test_format_chunk_message_stop(model):
    event = {"type": "message_stop", "message": {"stop_reason": "end_turn"}}

    tru_chunk = model.format_chunk(event)
    exp_chunk = {"messageStop": {"stopReason": "end_turn"}}

    assert tru_chunk == exp_chunk


def test_format_chunk_metadata(model):
    event = {
        "type": "metadata",
        "usage": {"input_tokens": 1, "output_tokens": 2},
    }

    tru_chunk = model.format_chunk(event)
    exp_chunk = {
        "metadata": {
            "usage": {
                "inputTokens": 1,
                "outputTokens": 2,
                "totalTokens": 3,
            },
            "metrics": {
                "latencyMs": 0,
            },
        },
    }

    assert tru_chunk == exp_chunk


def test_format_chunk_metadata_with_cache_tokens(model):
    """Anthropic reports input_tokens net of the cache, so the cache counters are surfaced and the
    total is the sum of all four counters (#3546)."""
    event = {
        "type": "metadata",
        "usage": {
            "input_tokens": 5,
            "output_tokens": 7,
            "cache_read_input_tokens": 100,
            "cache_creation_input_tokens": 50,
        },
    }

    tru_chunk = model.format_chunk(event)
    exp_chunk = {
        "metadata": {
            "usage": {
                "inputTokens": 5,
                "outputTokens": 7,
                "totalTokens": 162,
                "cacheReadInputTokens": 100,
                "cacheWriteInputTokens": 50,
            },
            "metrics": {
                "latencyMs": 0,
            },
        },
    }

    assert tru_chunk == exp_chunk


def test_format_chunk_metadata_omits_zero_cache_tokens(model):
    """When cache fields are absent or zero, keep the legacy chunk shape so
    consumers expecting only inputTokens/outputTokens keep working."""
    event = {
        "type": "metadata",
        "usage": {
            "input_tokens": 5,
            "output_tokens": 7,
            "cache_read_input_tokens": 0,
            "cache_creation_input_tokens": 0,
        },
    }

    tru_chunk = model.format_chunk(event)

    assert "cacheReadInputTokens" not in tru_chunk["metadata"]["usage"]
    assert "cacheWriteInputTokens" not in tru_chunk["metadata"]["usage"]
    assert tru_chunk["metadata"]["usage"]["totalTokens"] == 12


def test_format_chunk_unknown(model):
    event = {"type": "unknown"}

    with pytest.raises(RuntimeError, match="chunk_type=<unknown> | unknown type"):
        model.format_chunk(event)


@pytest.mark.asyncio
async def test_stream(anthropic_client, model, alist):
    mock_event_1 = unittest.mock.Mock(
        type="message_start",
        dict=lambda: {"type": "message_start"},
        model_dump=lambda: {"type": "message_start"},
    )
    mock_event_2 = unittest.mock.Mock(
        type="unknown",
        dict=lambda: {"type": "unknown"},
        model_dump=lambda: {"type": "unknown"},
    )
    mock_event_3 = unittest.mock.Mock(
        type="metadata",
        message=unittest.mock.Mock(
            usage=unittest.mock.Mock(
                dict=lambda: {"input_tokens": 1, "output_tokens": 2},
                model_dump=lambda: {"input_tokens": 1, "output_tokens": 2},
            )
        ),
    )

    anthropic_client.messages.stream.return_value = generate_mock_stream_context(
        [mock_event_1, mock_event_2, mock_event_3],
        final_message=unittest.mock.Mock(
            usage=unittest.mock.Mock(
                model_dump=lambda: {"input_tokens": 1, "output_tokens": 2},
            )
        ),
    )

    messages = [{"role": "user", "content": [{"text": "hello"}]}]
    response = model.stream(messages, None, None)

    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"metadata": {"usage": {"inputTokens": 1, "outputTokens": 2, "totalTokens": 3}, "metrics": {"latencyMs": 0}}},
    ]

    assert tru_events == exp_events

    # Check that the formatted request was passed to the client
    expected_request = {
        "max_tokens": 1,
        "messages": [{"role": "user", "content": [{"type": "text", "text": "hello"}]}],
        "model": "m1",
        "tools": [],
    }
    anthropic_client.messages.stream.assert_called_once_with(**expected_request)


@pytest.mark.asyncio
async def test_stream_early_termination(anthropic_client, model, alist, caplog):
    caplog.set_level(logging.WARNING, logger="strands.models.anthropic")
    mock_event = unittest.mock.Mock(
        type="message_start",
        model_dump=lambda: {"type": "message_start"},
    )

    anthropic_client.messages.stream.return_value = generate_mock_stream_context(
        [mock_event],
        final_message=AssertionError("message snapshot is not available"),
    )

    messages = [{"role": "user", "content": [{"text": "hello"}]}]
    tru_events = await alist(model.stream(messages, None, None))

    assert len(tru_events) == 1
    assert "messageStart" in tru_events[0]
    assert "failed to retrieve message snapshot, usage metadata unavailable" in caplog.text


@pytest.mark.asyncio
async def test_stream_empty(anthropic_client, model, alist, caplog):
    caplog.set_level(logging.WARNING, logger="strands.models.anthropic")
    anthropic_client.messages.stream.return_value = generate_mock_stream_context(
        [],
        final_message=AssertionError("message snapshot is not available"),
    )

    messages = [{"role": "user", "content": [{"text": "hello"}]}]
    tru_events = await alist(model.stream(messages, None, None))

    assert tru_events == []
    assert "failed to retrieve message snapshot, usage metadata unavailable" in caplog.text


@pytest.mark.asyncio
async def test_stream_rate_limit_error(anthropic_client, model, alist):
    anthropic_client.messages.stream.side_effect = anthropic.RateLimitError(
        "rate limit", response=unittest.mock.Mock(), body=None
    )

    messages = [{"role": "user", "content": [{"text": "hello"}]}]
    with pytest.raises(ModelThrottledException, match="rate limit"):
        await alist(model.stream(messages))


@pytest.mark.parametrize(
    "overflow_message",
    [
        "...input is too long...",
        "...input length exceeds context window...",
        "...input and output tokens exceed your context limit...",
        # Media-limit wording (#6402)
        "Too much media: 0 document pages + 101 images > 100",
        "too many images and documents: 601 + 0 > 600",
    ],
)
@pytest.mark.asyncio
async def test_stream_bad_request_overflow_error(overflow_message, anthropic_client, model):
    anthropic_client.messages.stream.side_effect = anthropic.BadRequestError(
        overflow_message, response=unittest.mock.Mock(), body=None
    )

    messages = [{"role": "user", "content": [{"text": "hello"}]}]
    with pytest.raises(ContextWindowOverflowException):
        await anext(model.stream(messages))


@pytest.mark.asyncio
async def test_stream_bad_request_error(anthropic_client, model):
    anthropic_client.messages.stream.side_effect = anthropic.BadRequestError(
        "bad", response=unittest.mock.Mock(), body=None
    )

    messages = [{"role": "user", "content": [{"text": "hello"}]}]
    with pytest.raises(anthropic.BadRequestError, match="bad"):
        await anext(model.stream(messages))


def _thinking_binding_error():
    return anthropic.BadRequestError(
        "messages.1.content.0: Invalid `signature` in `thinking` block. "
        "The block is bound to a different conversation.",
        response=unittest.mock.Mock(),
        body=None,
    )


def _message_start_stream():
    event = unittest.mock.Mock(type="message_start", model_dump=lambda: {"type": "message_start"})
    final_message = unittest.mock.Mock(usage=unittest.mock.Mock(model_dump=lambda: {}))
    return generate_mock_stream_context([event], final_message=final_message)


@pytest.mark.asyncio
async def test_stream_retries_with_drop_block_on_thinking_binding_error(
    anthropic_client, alist, thinking_messages, caplog
):
    anthropic_client.default_headers = {"anthropic-beta": "client-beta"}
    anthropic_client.messages.stream.side_effect = [_thinking_binding_error(), _message_start_stream()]
    model = AnthropicModel(model_id="m1", max_tokens=1, params={"thinking": {"type": "adaptive"}})

    with caplog.at_level(logging.WARNING, logger="strands.models.anthropic"):
        tru_events = await alist(model.stream(thinking_messages))

    assert tru_events == [{"messageStart": {"role": "assistant"}}]
    assert "retrying with drop_block" in caplog.text

    first_request, retry_request = [call.kwargs for call in anthropic_client.messages.stream.call_args_list]
    assert first_request["thinking"] == {"type": "adaptive"}
    assert "extra_headers" not in first_request
    exp_thinking = {"type": "adaptive", "block_binding": {"prefix_mismatch_behavior": "drop_block"}}
    exp_headers = {"anthropic-beta": "client-beta,thinking-binding-controls-2026-08-01"}
    assert retry_request["thinking"] == exp_thinking
    assert retry_request["extra_headers"] == exp_headers

    anthropic_client.messages.stream.reset_mock(side_effect=True)
    anthropic_client.messages.stream.return_value = _message_start_stream()

    await alist(model.stream(thinking_messages))

    anthropic_client.messages.stream.assert_called_once()
    assert anthropic_client.messages.stream.call_args.kwargs["thinking"] == exp_thinking
    assert anthropic_client.messages.stream.call_args.kwargs["extra_headers"] == exp_headers

    # A history without the stale blocks, like another conversation's or a compacted one, goes out unchanged.
    other_conversation = copy.deepcopy(thinking_messages)
    other_conversation[1]["content"][0]["reasoningContent"]["reasoningText"]["signature"] = "other-sig"
    anthropic_client.messages.stream.return_value = _message_start_stream()

    await alist(model.stream(other_conversation))

    assert anthropic_client.messages.stream.call_args.kwargs["thinking"] == {"type": "adaptive"}
    assert "extra_headers" not in anthropic_client.messages.stream.call_args.kwargs


@pytest.mark.asyncio
async def test_stream_retries_with_drop_block_without_thinking_config(
    anthropic_client, alist, thinking_messages, tool_spec
):
    anthropic_client.messages.stream.side_effect = [
        _thinking_binding_error(),
        _message_start_stream(),
        _message_start_stream(),
        _message_start_stream(),
    ]
    model = AnthropicModel(model_id="m1", max_tokens=1)

    await alist(model.stream(thinking_messages))
    await alist(model.stream(thinking_messages))
    await alist(model.stream(thinking_messages, [tool_spec], tool_choice={"any": {}}))

    calls = anthropic_client.messages.stream.call_args_list
    exp_thinking = {"type": "adaptive", "block_binding": {"prefix_mismatch_behavior": "drop_block"}}
    assert [call.kwargs.get("thinking") for call in calls] == [None, exp_thinking, exp_thinking, None]
    assert calls[1].kwargs["extra_headers"] == {"anthropic-beta": "thinking-binding-controls-2026-08-01"}


@pytest.mark.parametrize(
    ("params", "tool_choice", "history"),
    [
        (
            {"thinking": {"type": "adaptive", "block_binding": {"prefix_mismatch_behavior": "error"}}},
            None,
            "thinking_messages",
        ),
        ({"temperature": 1}, {"any": {}}, "thinking_messages"),
        ({"thinking": {"type": "adaptive"}}, None, "messages"),
    ],
)
@pytest.mark.asyncio
async def test_stream_does_not_retry_thinking_binding_error_without_drop_block(
    anthropic_client, request, tool_spec, params, tool_choice, history
):
    anthropic_client.messages.stream.side_effect = _thinking_binding_error()
    model = AnthropicModel(model_id="m1", max_tokens=1, params=params)

    with pytest.raises(anthropic.BadRequestError, match="bound to a different conversation"):
        await anext(model.stream(request.getfixturevalue(history), [tool_spec], tool_choice=tool_choice))

    anthropic_client.messages.stream.assert_called_once()
    assert not model._stale_thinking


@pytest.mark.asyncio
async def test_stream_retries_drop_block_once_when_params_override_model(anthropic_client, alist, thinking_messages):
    anthropic_client.messages.stream.side_effect = [_thinking_binding_error(), _thinking_binding_error()]
    model = AnthropicModel(
        model_id="m1", max_tokens=1, params={"model": "m1-override", "thinking": {"type": "adaptive"}}
    )

    with pytest.raises(anthropic.BadRequestError, match="bound to a different conversation"):
        await alist(model.stream(thinking_messages))

    assert anthropic_client.messages.stream.call_count == 2


@pytest.mark.parametrize(
    ("retry_error", "exp_exception"),
    [
        (anthropic.RateLimitError("rate limit", response=unittest.mock.Mock(), body=None), ModelThrottledException),
        (
            anthropic.BadRequestError("input is too long", response=unittest.mock.Mock(), body=None),
            ContextWindowOverflowException,
        ),
    ],
)
@pytest.mark.asyncio
async def test_stream_maps_retry_error_to_sdk_exception(
    anthropic_client, alist, thinking_messages, retry_error, exp_exception
):
    anthropic_client.messages.stream.side_effect = [_thinking_binding_error(), retry_error]
    model = AnthropicModel(model_id="m1", max_tokens=1, params={"thinking": {"type": "adaptive"}})

    with pytest.raises(exp_exception):
        await alist(model.stream(thinking_messages))

    assert anthropic_client.messages.stream.call_count == 2


def _mid_stream_error(error_type, message="Too many requests"):
    response = httpx.Response(200, request=httpx.Request("POST", "https://bedrock-runtime.us-west-2.amazonaws.com"))
    body = {"type": "error", "error": {"type": error_type, "message": message}}
    return anthropic.APIStatusError(str(body), response=response, body=body)


@pytest.mark.parametrize(
    ("error", "exp_exception"),
    [
        (_mid_stream_error("throttlingException"), ModelThrottledException),
        (_mid_stream_error("serviceUnavailableException"), ModelThrottledException),
        (_mid_stream_error("overloaded_error", "Overloaded"), ModelThrottledException),
        (
            anthropic.InternalServerError(
                "Overloaded",
                response=httpx.Response(529, request=httpx.Request("POST", "https://api.anthropic.com")),
                body=None,
            ),
            ModelThrottledException,
        ),
        (
            _mid_stream_error("validationException", "Input is too long for requested model."),
            ContextWindowOverflowException,
        ),
        (ValueError("throttlingException: Too many requests"), ModelThrottledException),
        (
            ValueError("validationException: prompt is too long: 260024 tokens > 200000 maximum"),
            ContextWindowOverflowException,
        ),
    ],
)
@pytest.mark.asyncio
async def test_stream_maps_a_status_error_to_sdk_exception(anthropic_client, alist, messages, error, exp_exception):
    anthropic_client.messages.stream.side_effect = error
    model = AnthropicModel(model_id="m1", max_tokens=1)

    with pytest.raises(exp_exception) as raised:
        await alist(model.stream(messages))
    assert raised.value.__cause__ is error


@pytest.mark.asyncio
async def test_stream_reraises_other_mid_stream_errors(anthropic_client, alist, messages):
    error = _mid_stream_error("validationException")
    anthropic_client.messages.stream.side_effect = error
    model = AnthropicModel(model_id="m1", max_tokens=1)

    with pytest.raises(anthropic.APIStatusError) as raised:
        await alist(model.stream(messages))
    assert raised.value is error


@pytest.mark.asyncio
async def test_stream_reraises_an_unrelated_value_error(anthropic_client, alist, messages):
    error = ValueError("something else")
    anthropic_client.messages.stream.side_effect = error
    model = AnthropicModel(model_id="m1", max_tokens=1)

    with pytest.raises(ValueError) as raised:
        await alist(model.stream(messages))
    assert raised.value is error


@pytest.mark.parametrize(
    ("client", "params", "exp_version"),
    [
        (anthropic.AsyncAnthropicBedrock(aws_region="us-west-2"), {}, "bedrock-2023-05-31"),
        (
            anthropic.AsyncAnthropicBedrock(aws_region="us-west-2"),
            {"extra_body": {"anthropic_version": "bedrock-2099-01-01"}},
            "bedrock-2099-01-01",
        ),
        (anthropic.AsyncAnthropic(api_key="k"), {}, None),
        pytest.param(
            "mantle",
            {},
            None,
            marks=pytest.mark.skipif(
                not hasattr(anthropic, "AsyncAnthropicBedrockMantle"),
                reason="anthropic before 0.91 has no Mantle client",
            ),
        ),
    ],
)
def test_format_request_pins_the_invoke_model_api_version_on_a_bedrock_client(messages, client, params, exp_version):
    if client == "mantle":
        client = anthropic.AsyncAnthropicBedrockMantle(aws_region="us-west-2")
    model = AnthropicModel(model_id="m1", max_tokens=1, params=params, client=client)

    assert model.format_request(messages).get("extra_body", {}).get("anthropic_version") == exp_version


@pytest.mark.asyncio
async def test_stream_does_not_keep_drop_block_after_rejected_retry(anthropic_client, alist, thinking_messages):
    temperature_error = anthropic.BadRequestError(
        "`temperature` may only be set to 1", response=unittest.mock.Mock(), body=None
    )
    anthropic_client.messages.stream.side_effect = [
        _thinking_binding_error(),
        temperature_error,
        _message_start_stream(),
    ]
    model = AnthropicModel(model_id="m1", max_tokens=1, params={"temperature": 0.2})

    with pytest.raises(anthropic.BadRequestError, match="temperature"):
        await alist(model.stream(thinking_messages))
    await alist(model.stream(thinking_messages))

    assert "thinking" not in anthropic_client.messages.stream.call_args.kwargs


def test_format_request_drops_stale_thinking_only_for_remembered_model(anthropic_client, thinking_messages):
    _ = anthropic_client
    model = AnthropicModel(
        model_id="m1",
        max_tokens=1,
        params={"thinking": {"type": "adaptive"}, "extra_headers": {"anthropic-beta": "other-beta"}},
    )
    model._stale_thinking[("m1", "sig")] = None

    tru_request = model.format_request(thinking_messages)

    assert tru_request["thinking"] == {"type": "adaptive", "block_binding": {"prefix_mismatch_behavior": "drop_block"}}
    assert tru_request["extra_headers"] == {"anthropic-beta": "other-beta,thinking-binding-controls-2026-08-01"}

    model.update_config(model_id="m2")

    assert model.format_request(thinking_messages)["thinking"] == {"type": "adaptive"}


def _stream_events(*payloads):
    return [
        unittest.mock.Mock(
            type=payload["type"],
            index=payload.get("index"),
            message=unittest.mock.Mock(stop_reason=payload.get("message", {}).get("stop_reason")),
            model_dump=lambda payload=payload: copy.deepcopy(payload),
        )
        for payload in payloads
    ]


@pytest.mark.parametrize(
    ("content_block", "delta", "stop_reason"),
    [
        (
            {"type": "tool_use", "id": "123", "name": "TestOutputModel"},
            {"type": "input_json_delta", "partial_json": '{"name": "John", "age": 30}'},
            "tool_use",
        ),
        ({"type": "text", "text": ""}, {"type": "text_delta", "text": '{"name": "John", "age": 30}'}, "end_turn"),
    ],
    ids=["tool_use", "native_json_text"],
)
@pytest.mark.asyncio
async def test_structured_output(
    anthropic_client, model, test_output_model_cls, alist, content_block, delta, stop_reason
):
    messages = [{"role": "user", "content": [{"text": "Generate a person"}]}]

    events = _stream_events(
        {"type": "message_start"},
        {"type": "content_block_start", "index": 0, "content_block": content_block},
        {"type": "content_block_delta", "index": 0, "delta": delta},
        {"type": "content_block_stop", "index": 0},
        {"type": "message_stop", "message": {"stop_reason": stop_reason}},
    )

    anthropic_client.messages.stream.return_value = generate_mock_stream_context(
        events,
        final_message=unittest.mock.Mock(
            usage=unittest.mock.Mock(
                model_dump=unittest.mock.Mock(return_value={"input_tokens": 0, "output_tokens": 0})
            ),
        ),
    )

    stream = model.structured_output(test_output_model_cls, messages)
    events = await alist(stream)

    tru_result = events[-1]
    exp_result = {"output": test_output_model_cls(name="John", age=30)}
    assert tru_result == exp_result


FORCED_TOOL_CHOICE_REJECTION = 'tool_choice: type "tool" and "any" are not supported for this model'
NATIVE_OUTPUT_REJECTION = "output_config.format: Extra inputs are not permitted"


def _bad_request(message):
    return anthropic.BadRequestError(message, response=unittest.mock.Mock(), body=None)


def _mechanism(request):
    """The structured output mechanism a sent Messages request uses."""
    if request["tool_choice"]["type"] == "tool":
        return "forced"
    return "native" if "format" in request.get("output_config", {}) else "auto"


@pytest.fixture
def stream_structured_output(test_output_model_cls, alist, messages):
    async def stream_structured_output(model, tool_choice=None):
        tool_spec = convert_pydantic_to_tool_spec(test_output_model_cls)
        await alist(
            model.stream(messages, [tool_spec], tool_choice=tool_choice, structured_output_model=test_output_model_cls)
        )

    return stream_structured_output


@pytest.mark.parametrize(
    ("rejections", "exp_mechanisms"),
    [
        ([], ["forced"]),
        ([FORCED_TOOL_CHOICE_REJECTION], ["forced", "native"]),
        ([FORCED_TOOL_CHOICE_REJECTION, NATIVE_OUTPUT_REJECTION], ["forced", "native", "auto"]),
    ],
)
@pytest.mark.asyncio
async def test_stream_structured_output_falls_back_to_next_mechanism(
    anthropic_client, model, stream_structured_output, rejections, exp_mechanisms
):
    anthropic_client.messages.stream.side_effect = [*map(_bad_request, rejections), _message_start_stream()]

    await stream_structured_output(model, {"tool": {"name": "TestOutputModel"}})

    tru_mechanisms = [_mechanism(call.kwargs) for call in anthropic_client.messages.stream.call_args_list]
    assert tru_mechanisms == exp_mechanisms

    anthropic_client.messages.stream.reset_mock(side_effect=True)
    anthropic_client.messages.stream.return_value = _message_start_stream()

    await stream_structured_output(model, {"tool": {"name": "TestOutputModel"}})

    anthropic_client.messages.stream.assert_called_once()
    assert _mechanism(anthropic_client.messages.stream.call_args.kwargs) == exp_mechanisms[-1]


@pytest.mark.asyncio
async def test_stream_structured_output_native_keeps_tools_and_output_config(
    anthropic_client, stream_structured_output, test_output_model_cls
):
    anthropic_client.messages.stream.return_value = _message_start_stream()
    model = AnthropicModel(model_id="m1", max_tokens=1, params={"output_config": {"effort": "high"}})

    await stream_structured_output(model)

    tru_request = anthropic_client.messages.stream.call_args.kwargs
    exp_output_config = {
        "effort": "high",
        "format": {"type": "json_schema", "schema": anthropic.transform_schema(test_output_model_cls)},
    }
    assert tru_request["tool_choice"] == {"type": "none"}
    assert tru_request["output_config"] == exp_output_config
    assert [tool["name"] for tool in tru_request["tools"]] == ["TestOutputModel"]


@pytest.mark.asyncio
async def test_stream_structured_output_native_wraps_root_model(anthropic_client, model, alist, messages):
    class Tags(pydantic.RootModel[list[str]]):
        """Tags for the page."""

    anthropic_client.messages.stream.return_value = _message_start_stream()
    tool_spec = convert_pydantic_to_tool_spec(Tags)

    await alist(model.stream(messages, [tool_spec], structured_output_model=Tags))

    tru_schema = anthropic_client.messages.stream.call_args.kwargs["output_config"]["format"]["schema"]
    exp_schema = {
        "type": "object",
        "description": "Tags for the page.",
        "title": "Tags",
        "properties": {"root": {"type": "array", "items": {"type": "string"}}},
        "additionalProperties": False,
        "required": ["root"],
    }
    assert tru_schema == exp_schema


@pytest.mark.asyncio
async def test_stream_structured_output_without_native_output_sdk_support(
    anthropic_client, model, stream_structured_output, monkeypatch
):
    monkeypatch.setattr(strands.models.anthropic, "_SDK_SUPPORTS_NATIVE_OUTPUT", False)
    anthropic_client.messages.stream.return_value = _message_start_stream()

    with pytest.warns(UserWarning, match=r"requires anthropic>=0\.77\.0"):
        await stream_structured_output(model)

    assert _mechanism(anthropic_client.messages.stream.call_args.kwargs) == "auto"


@pytest.mark.asyncio
async def test_stream_structured_output_retries_drop_block_before_next_mechanism(
    anthropic_client, alist, test_output_model_cls, thinking_messages
):
    anthropic_client.messages.stream.side_effect = [
        _thinking_binding_error(),
        _bad_request(FORCED_TOOL_CHOICE_REJECTION),
        _message_start_stream(),
    ]
    model = AnthropicModel(model_id="m1", max_tokens=1, params={"thinking": {"type": "adaptive"}})
    tool_spec = convert_pydantic_to_tool_spec(test_output_model_cls)

    await alist(
        model.stream(
            thinking_messages,
            [tool_spec],
            tool_choice={"tool": {"name": "TestOutputModel"}},
            structured_output_model=test_output_model_cls,
        )
    )

    tru_requests = [
        (_mechanism(call.kwargs), "block_binding" in call.kwargs["thinking"])
        for call in anthropic_client.messages.stream.call_args_list
    ]
    assert tru_requests == [("forced", False), ("forced", True), ("native", True)]


def test_config_validation_warns_on_unknown_keys(anthropic_client, captured_warnings):
    """Test that unknown config keys emit a warning."""
    AnthropicModel(model_id="test-model", max_tokens=100, invalid_param="test")

    assert len(captured_warnings) == 1
    assert "Invalid configuration parameters" in str(captured_warnings[0].message)
    assert "invalid_param" in str(captured_warnings[0].message)


def test_update_config_validation_warns_on_unknown_keys(model, captured_warnings):
    """Test that update_config warns on unknown keys."""
    model.update_config(wrong_param="test")

    assert len(captured_warnings) == 1
    assert "Invalid configuration parameters" in str(captured_warnings[0].message)
    assert "wrong_param" in str(captured_warnings[0].message)


def test_tool_choice_supported_no_warning(model, messages, captured_warnings):
    """Test that toolChoice doesn't emit warning for supported providers."""
    tool_choice = {"auto": {}}
    model.format_request(messages, tool_choice=tool_choice)

    assert len(captured_warnings) == 0


def test_tool_choice_none_no_warning(model, messages, captured_warnings):
    """Test that None toolChoice doesn't emit warning."""
    model.format_request(messages, tool_choice=None)

    assert len(captured_warnings) == 0


def test_format_request_filters_s3_source_image(model, model_id, max_tokens, caplog):
    """Test that images with Location sources are filtered out with warning."""
    caplog.set_level(logging.WARNING, logger="strands.models.anthropic")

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

    tru_request = model.format_request(messages)

    # Image with S3 source should be filtered, text should remain
    exp_messages = [
        {"role": "user", "content": [{"type": "text", "text": "look at this image"}]},
    ]
    assert tru_request["messages"] == exp_messages
    assert "Location sources are not supported by Anthropic" in caplog.text


def test_format_request_filters_location_source_document(model, model_id, max_tokens, caplog):
    """Test that documents with Location sources are filtered out with warning."""
    caplog.set_level(logging.WARNING, logger="strands.models.anthropic")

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

    tru_request = model.format_request(messages)

    # Document with S3 source should be filtered, text should remain
    exp_messages = [
        {"role": "user", "content": [{"type": "text", "text": "analyze this document"}]},
    ]
    assert tru_request["messages"] == exp_messages
    assert "Location sources are not supported by Anthropic" in caplog.text


@pytest.mark.asyncio
async def test_stream_message_stop_no_pydantic_warnings(anthropic_client, model, alist):
    """Verify no Pydantic serialization warnings are emitted for message_stop events.

    Regression test for https://github.com/strands-agents/harness-sdk/issues/1746.
    """
    # Create a mock message_stop event where model_dump() would emit warnings
    # The key is that the event has a .message attribute with .stop_reason
    mock_message_stop = unittest.mock.Mock()
    mock_message_stop.type = "message_stop"
    mock_message_stop.message = unittest.mock.Mock()
    mock_message_stop.message.stop_reason = "end_turn"

    # Make model_dump() emit a warning to simulate the problematic behavior
    def model_dump_with_warning():
        warnings.warn(
            "PydanticSerializationUnexpectedValue(Expected `ParsedTextBlock[TypeVar]`)",
            UserWarning,
            stacklevel=2,
        )
        return {"type": mock_message_stop.type, "message": {"stop_reason": mock_message_stop.message.stop_reason}}

    mock_message_stop.model_dump = model_dump_with_warning

    final_message = unittest.mock.Mock()
    final_message.usage = unittest.mock.Mock(
        model_dump=lambda: {"input_tokens": 1, "output_tokens": 2},
    )

    mock_context = generate_mock_stream_context([mock_message_stop], final_message=final_message)
    anthropic_client.messages.stream.return_value = mock_context

    messages = [{"role": "user", "content": [{"text": "hello"}]}]

    # Capture warnings during streaming
    with warnings.catch_warnings(record=True) as caught_warnings:
        warnings.simplefilter("always")
        response = model.stream(messages, None, None)
        events = await alist(response)

    # Verify no Pydantic serialization warnings were emitted
    pydantic_warnings = [w for w in caught_warnings if "PydanticSerializationUnexpectedValue" in str(w.message)]
    assert len(pydantic_warnings) == 0, f"Unexpected Pydantic warnings: {pydantic_warnings}"

    # Verify the message_stop event was still processed correctly
    assert {"messageStop": {"stopReason": mock_message_stop.message.stop_reason}} in events


@pytest.mark.asyncio
async def test_stream_content_block_stop_no_pydantic_warnings(anthropic_client, model, alist):
    """Regression test for https://github.com/strands-agents/harness-sdk/issues/1865."""
    mock_event = unittest.mock.Mock()
    mock_event.type = "content_block_stop"
    mock_event.index = 0

    def model_dump_with_warning():
        warnings.warn(
            "PydanticSerializationUnexpectedValue(Expected `ParsedTextBlock[TypeVar]`)",
            UserWarning,
            stacklevel=2,
        )
        return {"type": mock_event.type, "index": mock_event.index}

    mock_event.model_dump = model_dump_with_warning

    final_message = unittest.mock.Mock()
    final_message.usage = unittest.mock.Mock(model_dump=lambda: {"input_tokens": 1, "output_tokens": 2})

    mock_context = generate_mock_stream_context([mock_event], final_message=final_message)
    anthropic_client.messages.stream.return_value = mock_context

    with warnings.catch_warnings(record=True) as caught_warnings:
        warnings.simplefilter("always")
        response = model.stream([{"role": "user", "content": [{"text": "hello"}]}], None, None)
        events = await alist(response)

    pydantic_warnings = [w for w in caught_warnings if "PydanticSerializationUnexpectedValue" in str(w.message)]
    assert len(pydantic_warnings) == 0, f"Unexpected Pydantic warnings: {pydantic_warnings}"
    assert {"contentBlockStop": {"contentBlockIndex": 0}} in events


class TestCountTokens:
    """Tests for AnthropicModel.count_tokens native token counting."""

    @pytest.fixture
    def model_with_client(self, anthropic_client, model_id, max_tokens):
        _ = anthropic_client
        return AnthropicModel(model_id=model_id, max_tokens=max_tokens, use_native_token_count=True)

    @pytest.fixture
    def messages(self):
        return [{"role": "user", "content": [{"text": "hello"}]}]

    @pytest.fixture
    def tool_specs(self):
        return [
            {
                "name": "test_tool",
                "description": "A test tool",
                "inputSchema": {"json": {"type": "object", "properties": {}}},
            }
        ]

    @pytest.mark.asyncio
    async def test_native_count_tokens_success(self, model_with_client, anthropic_client, messages):
        mock_response = unittest.mock.MagicMock()
        mock_response.input_tokens = 42
        anthropic_client.messages.count_tokens = unittest.mock.AsyncMock(return_value=mock_response)

        result = await model_with_client.count_tokens(messages=messages)

        assert result == 42
        anthropic_client.messages.count_tokens.assert_called_once()

    @pytest.mark.asyncio
    async def test_native_count_tokens_with_system_prompt(self, model_with_client, anthropic_client, messages):
        mock_response = unittest.mock.MagicMock()
        mock_response.input_tokens = 55
        anthropic_client.messages.count_tokens = unittest.mock.AsyncMock(return_value=mock_response)

        result = await model_with_client.count_tokens(messages=messages, system_prompt="Be helpful.")

        assert result == 55
        call_kwargs = anthropic_client.messages.count_tokens.call_args[1]
        assert call_kwargs["system"] == "Be helpful."

    @pytest.mark.asyncio
    async def test_native_count_tokens_renders_system_prompt_content(
        self, model_with_client, anthropic_client, messages
    ):
        """The count matches what stream() sends: system_prompt_content is rendered, not the plain string."""
        model_with_client.update_config(cache_config=CacheConfig(strategy="auto"))
        mock_response = unittest.mock.MagicMock()
        mock_response.input_tokens = 42
        anthropic_client.messages.count_tokens = unittest.mock.AsyncMock(return_value=mock_response)

        result = await model_with_client.count_tokens(
            messages=messages,
            system_prompt="Be helpful.",
            system_prompt_content=[{"text": "Be helpful."}],
        )

        assert result == 42
        call_kwargs = anthropic_client.messages.count_tokens.call_args[1]
        assert call_kwargs["system"] == [
            {"type": "text", "text": "Be helpful.", "cache_control": {"type": "ephemeral"}}
        ]

    @pytest.mark.asyncio
    async def test_native_count_tokens_with_tool_specs(self, model_with_client, anthropic_client, messages, tool_specs):
        mock_response = unittest.mock.MagicMock()
        mock_response.input_tokens = 100
        anthropic_client.messages.count_tokens = unittest.mock.AsyncMock(return_value=mock_response)

        result = await model_with_client.count_tokens(messages=messages, tool_specs=tool_specs)

        assert result == 100
        call_kwargs = anthropic_client.messages.count_tokens.call_args[1]
        assert "tools" in call_kwargs

    @pytest.mark.asyncio
    async def test_max_tokens_stripped_from_request(self, model_with_client, anthropic_client, messages):
        mock_response = unittest.mock.MagicMock()
        mock_response.input_tokens = 10
        anthropic_client.messages.count_tokens = unittest.mock.AsyncMock(return_value=mock_response)

        await model_with_client.count_tokens(messages=messages)

        call_kwargs = anthropic_client.messages.count_tokens.call_args[1]
        assert "max_tokens" not in call_kwargs

    @pytest.mark.asyncio
    async def test_fallback_on_api_error(self, model_with_client, anthropic_client, messages):
        anthropic_client.messages.count_tokens = unittest.mock.AsyncMock(
            side_effect=anthropic.APIError(message="Unsupported", request=unittest.mock.MagicMock(), body=None)
        )

        result = await model_with_client.count_tokens(messages=messages)

        assert isinstance(result, int)
        assert result >= 0

    @pytest.mark.asyncio
    async def test_fallback_on_generic_exception(self, model_with_client, anthropic_client, messages):
        anthropic_client.messages.count_tokens = unittest.mock.AsyncMock(side_effect=RuntimeError("Connection failed"))

        result = await model_with_client.count_tokens(messages=messages)

        assert isinstance(result, int)
        assert result >= 0

    @pytest.mark.asyncio
    async def test_fallback_logs_debug(self, model_with_client, anthropic_client, messages, caplog):
        anthropic_client.messages.count_tokens = unittest.mock.AsyncMock(side_effect=RuntimeError("API down"))

        with caplog.at_level(logging.DEBUG, logger="strands.models.anthropic"):
            await model_with_client.count_tokens(messages=messages)

        assert any("native token counting failed" in record.message for record in caplog.records)

    @pytest.mark.asyncio
    async def test_skip_native_api_when_use_native_token_count_false(
        self, anthropic_client, model_id, max_tokens, messages
    ):
        _ = anthropic_client
        model = AnthropicModel(model_id=model_id, max_tokens=max_tokens, use_native_token_count=False)

        result = await model.count_tokens(messages=messages)

        anthropic_client.messages.count_tokens.assert_not_called()
        assert isinstance(result, int)
        assert result >= 0

    @pytest.mark.asyncio
    async def test_skip_native_api_by_default(self, anthropic_client, model_id, max_tokens, messages):
        _ = anthropic_client
        model = AnthropicModel(model_id=model_id, max_tokens=max_tokens)

        result = await model.count_tokens(messages=messages)

        anthropic_client.messages.count_tokens.assert_not_called()
        assert isinstance(result, int)
        assert result >= 0


def test_model_info_reads_cache_points_from_the_shared_model_info(anthropic_client):
    _ = anthropic_client

    model = AnthropicModel(model_id="claude-sonnet-4-6", max_tokens=1)

    assert model.model_info.capabilities.prompt_caching == "cache_points"


_OFFICE_TYPES = (
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-excel",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
)


_SENDABLE = (
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "application/pdf",
    "text/csv",
    "text/html",
    "text/markdown",
    "text/plain",
    "application/json",
    "application/xml",
)


def test_model_info_keeps_only_the_listed_types_the_provider_sends(anthropic_client):
    _ = anthropic_client

    assert _accepts_mime_type(lookup_model_info("claude-sonnet-4-6"), _OFFICE_TYPES[1])
    model = AnthropicModel(model_id="claude-sonnet-4-6", max_tokens=1)

    assert model.model_info.capabilities.accepted_mime_types == _SENDABLE
    assert not _accepts_mime_type(model.model_info, _OFFICE_TYPES[1])


def test_model_info_omits_text_document_aliases_when_plain_text_is_not_accepted(anthropic_client):
    _ = anthropic_client
    shared = ModelInfo(capabilities=ModelCapabilities(accepted_mime_types=("image/png",)))

    with unittest.mock.patch.object(strands.models.anthropic, "lookup_model_info", return_value=shared):
        accepted_mime_types = AnthropicModel(model_id="m1", max_tokens=1).model_info.capabilities.accepted_mime_types

    assert accepted_mime_types == ("image/png",)


@pytest.mark.parametrize("model_id", ["claude-sonnet-4-20250514", "claude-mythos-preview"])
def test_model_info_narrows_wildcards_to_the_types_the_provider_sends(anthropic_client, model_id):
    _ = anthropic_client
    assert _accepts_mime_type(lookup_model_info(model_id), "application/msword") or _accepts_mime_type(
        lookup_model_info(model_id), "video/mp4"
    )

    info = AnthropicModel(model_id=model_id, max_tokens=1).model_info

    assert set(info.capabilities.accepted_mime_types) <= set(_SENDABLE)
    assert not _accepts_mime_type(info, "application/msword")
    assert not _accepts_mime_type(info, "video/mp4")


def test_model_info_reports_the_types_it_sends_when_the_shared_data_has_no_list(anthropic_client):
    _ = anthropic_client
    assert lookup_model_info("claude-3-opus-20240229").capabilities.accepted_mime_types is None

    model = AnthropicModel(model_id="claude-3-opus-20240229", max_tokens=1)

    assert model.model_info.capabilities.accepted_mime_types == _SENDABLE
    assert not _accepts_mime_type(model.model_info, "video/mp4")


def test_model_info_override_sets_the_accepted_mime_types(anthropic_client):
    _ = anthropic_client

    model = AnthropicModel(
        model_id="claude-sonnet-4-6",
        max_tokens=1,
        model_info=ModelInfo(capabilities=ModelCapabilities(accepted_mime_types=(_OFFICE_TYPES[1],))),
    )

    assert model.model_info.capabilities.accepted_mime_types == (_OFFICE_TYPES[1],)


def test_model_info_exposes_the_output_ceiling_from_the_shared_model_info(anthropic_client):
    """``limits.max_output_tokens`` is readable even though ``max_tokens`` stays a required config key."""
    _ = anthropic_client

    model = AnthropicModel(model_id="claude-sonnet-4-6", max_tokens=1)
    assert model.model_info.limits.max_output_tokens == 128_000

    model.update_config(model_id="claude-opus-4-1")

    assert model.model_info.limits.max_output_tokens == 32_000


def test_model_info_override_wins_over_the_shared_output_ceiling(anthropic_client):
    _ = anthropic_client

    model = AnthropicModel(
        model_id="claude-sonnet-4-6",
        max_tokens=1,
        model_info=ModelInfo(limits=ModelLimits(max_output_tokens=8_000)),
    )

    assert model.model_info.limits.max_output_tokens == 8_000


@pytest.mark.filterwarnings("ignore:cache_tools is deprecated:DeprecationWarning")
class TestPromptCaching:
    """Prompt caching via ``cache_config`` / ``cache_tools``.

    Anthropic accepts at most 4 cache breakpoints per request and ``ephemeral`` is the only cache type.
    https://docs.claude.com/en/docs/build-with-claude/prompt-caching
    """

    MAX_BREAKPOINTS = 4

    @staticmethod
    def _breakpoints(request):
        """Every cache_control in a formatted request, across tools, system and messages."""
        found = []
        for tool in request.get("tools", []):
            if "cache_control" in tool:
                found.append(("tools", tool["name"], tool["cache_control"]))
        system = request.get("system")
        if isinstance(system, list):
            for block in system:
                if "cache_control" in block:
                    found.append(("system", block.get("type"), block["cache_control"]))
        for msg_idx, message in enumerate(request["messages"]):
            for block in message["content"]:
                if "cache_control" in block:
                    found.append(("messages", msg_idx, block["cache_control"]))
        return found

    @pytest.fixture
    def tool_specs(self):
        return [
            {"description": "tool one", "name": "t1", "inputSchema": {"json": {"type": "object"}}},
            {"description": "tool two", "name": "t2", "inputSchema": {"json": {"type": "object"}}},
        ]

    def test_off_when_unset(self, model, messages, tool_specs):
        """Caching is opt-in: no config means no cache_control anywhere in the request."""
        request = model.format_request(messages, tool_specs)

        assert self._breakpoints(request) == []

    def test_cache_config_adds_breakpoint_to_last_user_message(self, model, messages, model_id, max_tokens):
        model.update_config(cache_config=CacheConfig(strategy="auto"))

        assert model.format_request(messages) == {
            "max_tokens": max_tokens,
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": "test", "cache_control": {"type": "ephemeral"}}]}
            ],
            "model": model_id,
            "tools": [],
        }

    def test_auto_and_anthropic_strategies_coincide(self, model, messages, tool_specs):
        """Documented behavior: the Anthropic API caches on every active Claude model, so ``auto`` has no
        model-support check to apply and the two strategies produce the same request."""
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        auto_request = model.format_request(messages, tool_specs)

        model.update_config(cache_config=CacheConfig(strategy="anthropic"))
        anthropic_request = model.format_request(messages, tool_specs)

        assert auto_request == anthropic_request

    def test_cache_config_ttl_is_carried_onto_cache_control(self, model, messages):
        model.update_config(cache_config=CacheConfig(strategy="auto", ttl="1h"))

        request = model.format_request(messages)

        assert self._breakpoints(request) == [("messages", 0, {"type": "ephemeral", "ttl": "1h"})]

    def test_messages_ttl_false_disables_the_message_breakpoint(self, model, messages):
        model.update_config(cache_config=CacheConfig(strategy="auto", messages_ttl=False))

        request = model.format_request(messages)

        assert self._breakpoints(request) == []

    def test_messages_ttl_string_sets_the_message_breakpoint_ttl(self, model, messages):
        model.update_config(cache_config=CacheConfig(strategy="auto", ttl="1h", messages_ttl="5m"))

        request = model.format_request(messages)

        assert self._breakpoints(request) == [("messages", 0, {"type": "ephemeral", "ttl": "5m"})]

    def test_cache_tools_caches_only_the_last_tool(self, model, messages, tool_specs):
        """One cache_control on the final tool caches the whole tool block, so one breakpoint is enough."""
        model.update_config(cache_tools="default")

        request = model.format_request(messages, tool_specs)

        assert self._breakpoints(request) == [("tools", "t2", {"type": "ephemeral"})]
        assert "cache_control" not in request["tools"][0]

    def test_cache_tools_ttl(self, model, messages, tool_specs):
        model.update_config(cache_tools=CacheToolsConfig(ttl="1h"))

        request = model.format_request(messages, tool_specs)

        assert self._breakpoints(request) == [("tools", "t2", {"type": "ephemeral", "ttl": "1h"})]

    def test_cache_tools_normalizes_bedrock_cache_point_type(self, model, messages, tool_specs):
        """``ephemeral`` is Anthropic's only cache type; Bedrock's ``type`` has no equivalent."""
        model.update_config(cache_tools=CacheToolsConfig(type="default"))

        request = model.format_request(messages, tool_specs)

        assert self._breakpoints(request) == [("tools", "t2", {"type": "ephemeral"})]

    def test_cache_tools_without_tools_is_a_noop(self, model, messages):
        model.update_config(cache_tools="default")

        request = model.format_request(messages, tool_specs=None)

        assert request["tools"] == []
        assert self._breakpoints(request) == []

    def test_cache_tools_is_independent_of_cache_config(self, model, messages, tool_specs):
        """Mirrors Bedrock: ``cache_tools`` applies on its own, without ``cache_config``."""
        model.update_config(cache_tools="default")

        assert self._breakpoints(model.format_request(messages, tool_specs)) == [("tools", "t2", {"type": "ephemeral"})]

    def test_cache_tools_emits_deprecation_warning(self, model, messages, tool_specs):
        """cache_tools is deprecated in favor of CacheConfig(tools_ttl=...); setting it warns."""
        with pytest.warns(DeprecationWarning, match="cache_tools is deprecated. Use CacheConfig"):
            model.update_config(cache_tools="default")

    def test_tools_ttl_true_derives_from_shared_ttl(self, model, messages, tool_specs):
        """tools_ttl=True mirrors system_prompt_ttl: it derives the tools section duration from cache_config.ttl."""
        model.update_config(cache_config=CacheConfig(strategy="auto", ttl="1h", tools_ttl=True))

        breakpoints = self._breakpoints(model.format_request(messages, tool_specs))

        assert breakpoints == [
            ("tools", "t2", {"type": "ephemeral", "ttl": "1h"}),
            ("messages", 0, {"type": "ephemeral", "ttl": "1h"}),
        ]

    def test_keeps_the_1h_tools_cache_point_over_the_limit(self, model, messages, tool_specs):
        """The 1h tools point comes first, but dropping it would lose the 1h TTL, so the first system point goes."""
        model.update_config(cache_config=CacheConfig(tools_ttl="1h"))
        point = {"cachePoint": {"type": "default"}}
        system = [{"text": "a"}, point, {"text": "b"}, point, {"text": "c"}, point]

        breakpoints = self._breakpoints(model.format_request(messages, tool_specs, system_prompt_content=system))

        assert [section for section, _, _ in breakpoints] == ["tools", "system", "system", "messages"]
        assert breakpoints[0][2] == {"type": "ephemeral", "ttl": "1h"}

    def test_silently_drops_the_default_tools_point_over_the_limit(self, model, messages, tool_specs):
        model.update_config(cache_config=CacheConfig())
        point = {"cachePoint": {"type": "default"}}
        system = [{"text": "a"}, point, {"text": "b"}, point, {"text": "c"}, point]

        with warnings.catch_warnings():
            warnings.simplefilter("error")
            request = model.format_request(messages, tool_specs, system_prompt_content=system)

        assert [section for section, _, _ in self._breakpoints(request)] == ["system", "system", "system", "messages"]

    def test_warns_when_a_caller_point_on_an_earlier_server_tool_is_dropped(self, model, messages, tool_specs):
        web_search = {"type": "web_search_20250305", "name": "web_search", "cache_control": {"type": "ephemeral"}}
        web_fetch = {"type": "web_fetch_20250910", "name": "web_fetch"}
        model.update_config(cache_config=CacheConfig(), anthropic_tools=[web_search, web_fetch])
        point = {"cachePoint": {"type": "default"}}
        system = [{"text": "a"}, point, {"text": "b"}, point]

        with pytest.warns(UserWarning, match=re.escape("count=<1>, limit=<4> | dropped the earliest cache points")):
            request = model.format_request(messages, tool_specs, system_prompt_content=system)

        assert [tool["name"] for tool in request["tools"] if "cache_control" in tool] == ["web_fetch"]

    def test_does_not_count_a_null_cache_control_as_a_cache_point(self, model):
        from strands.models.anthropic import _limit_cache_points

        point = {"cachePoint": {"type": "default"}}
        messages = [{"role": "user", "content": [{"text": str(index)}, point]} for index in range(4)]
        null_mark = {"type": "text", "text": "x", "cache_control": None}

        request = model.format_request(messages, system_prompt="plain")
        request["messages"][-1]["content"].append(null_mark)
        _limit_cache_points(request)

        assert [index for _, index, mark in self._breakpoints(request) if mark is not None] == [0, 1, 2, 3]

    def test_drops_message_cache_points_over_the_limit_without_tools_or_system(self, model):
        point = {"cachePoint": {"type": "default"}}
        messages = [{"role": "user", "content": [{"text": str(index)}, point]} for index in range(5)]

        request = model.format_request(messages, system_prompt="plain")

        assert request["system"] == "plain"
        assert [index for section, index, _ in self._breakpoints(request)] == [1, 2, 3, 4]

    def test_drops_the_tools_cache_point_over_the_limit(self, model, messages, tool_specs):
        """Three caller-placed system points plus the tools and message points make five; the API accepts four."""
        model.update_config(cache_config=CacheConfig(tools_ttl=True))
        point = {"cachePoint": {"type": "default"}}
        system = [{"text": "a"}, point, {"text": "b"}, point, {"text": "c"}, point]

        with pytest.warns(
            UserWarning, match=r"count=<1>, limit=<4> \| dropped the earliest cache points over the limit"
        ):
            request = model.format_request(messages, tool_specs, system_prompt_content=system)
        breakpoints = self._breakpoints(request)

        assert len(breakpoints) == self.MAX_BREAKPOINTS
        assert [section for section, _, _ in breakpoints] == ["system", "system", "system", "messages"]

    def test_messages_ttl_raises_the_inherited_tools_and_system_ttls(self, model, messages, tool_specs):
        """A longer messages_ttl lifts the earlier checkpoints: the API rejects a longer TTL after a shorter one."""
        model.update_config(cache_config=CacheConfig(tools_ttl=True, messages_ttl="1h"))

        breakpoints = self._breakpoints(model.format_request(messages, tool_specs, system_prompt="static"))

        assert breakpoints == [
            ("tools", "t2", {"type": "ephemeral", "ttl": "1h"}),
            ("system", "text", {"type": "ephemeral", "ttl": "1h"}),
            ("messages", 0, {"type": "ephemeral", "ttl": "1h"}),
        ]

    def test_empty_tools_ttl_inherits_the_shared_ttl(self, model, messages, tool_specs):
        """An empty tools_ttl is no TTL of its own, matching the TypeScript SDK."""
        model.update_config(cache_config=CacheConfig(ttl="1h", tools_ttl=""))

        breakpoints = self._breakpoints(model.format_request(messages, tool_specs, system_prompt="static"))

        assert [cache_control.get("ttl") for _, _, cache_control in breakpoints] == ["1h", "1h", "1h"]

    def test_init_rejects_a_cache_tools_ttl_shorter_than_messages_ttl(self):
        """CacheConfig cannot see the model-level cache_tools, so the model checks the order when it is configured."""
        with pytest.raises(ValueError, match="cache_tools=<5m> is shorter than cache_config.messages_ttl=<1h>"):
            AnthropicModel(
                model_id="claude-sonnet-4-6",
                max_tokens=64,
                cache_config=CacheConfig(messages_ttl="1h"),
                cache_tools=CacheToolsConfig(ttl="5m"),
            )

    def test_update_config_rejects_a_cache_tools_ttl_shorter_than_messages_ttl(self, model):
        model.update_config(cache_config=CacheConfig(messages_ttl="1h"))

        with pytest.raises(ValueError, match="cache_tools=<5m> is shorter than cache_config.messages_ttl=<1h>"):
            model.update_config(cache_tools=CacheToolsConfig(ttl="5m"))

        assert "cache_tools" not in model.get_config()

    def test_tools_ttl_string_sets_the_section_duration(self, model, messages, tool_specs):
        """A tools_ttl string sets the tools section's own duration rather than deriving from the shared ttl."""
        model.update_config(cache_config=CacheConfig(strategy="auto", ttl="1h", tools_ttl="5m"))

        breakpoints = self._breakpoints(model.format_request(messages, tool_specs))

        assert breakpoints == [
            ("tools", "t2", {"type": "ephemeral", "ttl": "5m"}),
            ("messages", 0, {"type": "ephemeral", "ttl": "5m"}),
        ]

    def test_tools_ttl_true_without_shared_ttl_stays_untimed(self, model, messages, tool_specs):
        """With nothing to derive from, tools_ttl=True still caches the tools but at the API default."""
        model.update_config(cache_config=CacheConfig(strategy="auto", tools_ttl=True))

        breakpoints = self._breakpoints(model.format_request(messages, tool_specs))

        assert breakpoints == [
            ("tools", "t2", {"type": "ephemeral"}),
            ("messages", 0, {"type": "ephemeral"}),
        ]

    def test_tools_ttl_false_disables_the_tools_cache_point(self, model, messages, tool_specs):
        """tools_ttl=False disables tool caching even when the shared ttl is set."""
        model.update_config(cache_config=CacheConfig(strategy="auto", ttl="1h", tools_ttl=False))

        breakpoints = self._breakpoints(model.format_request(messages, tool_specs))

        assert not any(bp[0] == "tools" for bp in breakpoints)

    def test_tools_are_cached_when_tools_ttl_is_unset(self, model, messages, tool_specs):
        model.update_config(cache_config=CacheConfig(strategy="auto", ttl="1h"))

        breakpoints = self._breakpoints(model.format_request(messages, tool_specs))

        assert [bp for bp in breakpoints if bp[0] == "tools"] == [
            ("tools", tool_specs[-1]["name"], {"type": "ephemeral", "ttl": "1h"})
        ]

    def test_tools_ttl_takes_precedence_over_deprecated_cache_tools(self, model, messages, tool_specs):
        """An explicitly set tools_ttl wins over the deprecated cache_tools when both are set."""
        with pytest.warns(DeprecationWarning, match="cache_tools is deprecated"):
            model.update_config(
                cache_config=CacheConfig(strategy="auto", ttl="1h", tools_ttl="5m"),
                cache_tools=CacheToolsConfig(ttl="1h"),
            )

        breakpoints = self._breakpoints(model.format_request(messages, tool_specs))

        assert breakpoints == [
            ("tools", "t2", {"type": "ephemeral", "ttl": "5m"}),
            ("messages", 0, {"type": "ephemeral", "ttl": "5m"}),
        ]

    def test_tools_ttl_false_overrides_deprecated_cache_tools(self, model, messages, tool_specs):
        """tools_ttl=False disables tool caching even when the deprecated cache_tools is set."""
        with pytest.warns(DeprecationWarning, match="cache_tools is deprecated"):
            model.update_config(
                cache_config=CacheConfig(strategy="auto", ttl="1h", tools_ttl=False),
                cache_tools=CacheToolsConfig(ttl="1h"),
            )

        breakpoints = self._breakpoints(model.format_request(messages, tool_specs))

        assert not any(bp[0] == "tools" for bp in breakpoints)

    def test_both_options_produce_two_breakpoints(self, model, messages, tool_specs):
        model.update_config(cache_config=CacheConfig(strategy="auto"), cache_tools="default")

        breakpoints = self._breakpoints(model.format_request(messages, tool_specs))

        assert breakpoints == [
            ("tools", "t2", {"type": "ephemeral"}),
            ("messages", 0, {"type": "ephemeral"}),
        ]
        assert len(breakpoints) <= self.MAX_BREAKPOINTS

    def test_breakpoints_do_not_accumulate_across_turns(self, model, tool_specs):
        """A cache point per turn would blow the 4-breakpoint limit on the 5th turn.

        Simulates a long tool-using conversation whose history already carries a cache point on every
        turn, as it would if each turn appended one. Exactly one must survive.
        """
        messages = []
        for turn in range(25):
            messages.append(
                {
                    "role": "user",
                    "content": [{"text": f"question {turn}"}, {"cachePoint": {"type": "default"}}],
                }
            )
            messages.append(
                {
                    "role": "assistant",
                    "content": [{"toolUse": {"toolUseId": f"t{turn}", "name": "t1", "input": {}}}],
                }
            )
            messages.append(
                {
                    "role": "user",
                    "content": [
                        {
                            "toolResult": {
                                "toolUseId": f"t{turn}",
                                "content": [{"text": f"result {turn}"}],
                                "status": "success",
                            }
                        },
                        {"cachePoint": {"type": "default"}},
                    ],
                }
            )

        model.update_config(cache_config=CacheConfig(strategy="auto"), cache_tools="default")
        breakpoints = self._breakpoints(model.format_request(messages, tool_specs))

        assert len(breakpoints) <= self.MAX_BREAKPOINTS
        message_breakpoints = [bp for bp in breakpoints if bp[0] == "messages"]
        assert len(message_breakpoints) == 1
        # The surviving breakpoint is on the final tool result, the last cacheable block of the last turn.
        assert message_breakpoints[0][1] == len(messages) - 1

    def test_cache_points_in_earlier_messages_are_stripped(self, model, tool_specs):
        """Only the newest turn keeps a cache point, so points cannot accumulate one per turn."""
        messages = [
            {"role": "user", "content": [{"text": "one"}, {"cachePoint": {"type": "default"}}]},
            {"role": "assistant", "content": [{"text": "two"}]},
            {"role": "user", "content": [{"text": "three"}]},
        ]
        model.update_config(cache_config=CacheConfig(strategy="auto", tools_ttl=False))

        request = model.format_request(messages, tool_specs)

        assert self._breakpoints(request) == [("messages", 2, {"type": "ephemeral"})]

    def test_honors_a_cache_point_in_the_last_user_message(self, model, caplog):
        """A caller marks where their reusable prefix ends; moving that boundary is what breaks caching.

        With the boundary moved past the per-call block, the cached prefix contains content that differs
        on every request, so every request writes a new entry and none ever reads one. Since a cache write
        costs more than an uncached token, that is worse than not caching at all.

        The mirror of this test is "honors a cache point in the last user message" in
        strands-ts/src/models/__tests__/anthropic.test.ts.
        """
        caplog.set_level(logging.WARNING, logger="strands.models.anthropic")
        messages = [
            {
                "role": "user",
                "content": [
                    {"text": "stable prefix"},
                    {"cachePoint": {"type": "default"}},
                    {"text": "volatile per-call content"},
                ],
            }
        ]
        model.update_config(cache_config=CacheConfig(strategy="auto"))

        request = model.format_request(messages)

        content = request["messages"][0]["content"]
        assert self._breakpoints(request) == [("messages", 0, {"type": "ephemeral"})]
        assert content[0]["cache_control"] == {"type": "ephemeral"}
        assert "cache_control" not in content[1]
        # Nothing was discarded, so the strip warning must stay silent.
        assert "stripped extra cache points" not in caplog.text

    def test_extra_cache_points_in_the_last_user_message_are_stripped(self, model, caplog):
        """One boundary per message: the first marks the prefix, the rest would spend the shared budget."""
        caplog.set_level(logging.WARNING, logger="strands.models.anthropic")
        messages = [
            {
                "role": "user",
                "content": [
                    {"text": "a"},
                    {"cachePoint": {"type": "default"}},
                    {"text": "b"},
                    {"cachePoint": {"type": "default"}},
                    {"text": "c"},
                    {"cachePoint": {"type": "default"}},
                ],
            }
        ]
        model.update_config(cache_config=CacheConfig(strategy="auto"))

        request = model.format_request(messages)

        content = request["messages"][0]["content"]
        assert self._breakpoints(request) == [("messages", 0, {"type": "ephemeral"})]
        assert content[0]["cache_control"] == {"type": "ephemeral"}
        assert "count=<2>" in caplog.text
        assert "stripped extra cache points" in caplog.text

    def test_stripping_cache_points_outside_the_honored_one_warns(self, model, caplog):
        """Discarding a point the caller placed can cost them caching, so it must not be silent."""
        caplog.set_level(logging.WARNING, logger="strands.models.anthropic")
        messages = [
            {"role": "user", "content": [{"text": "stable"}, {"cachePoint": {"type": "default"}}]},
            {"role": "assistant", "content": [{"text": "reply"}]},
            {"role": "user", "content": [{"text": "newest"}, {"cachePoint": {"type": "default"}}]},
        ]
        model.update_config(cache_config=CacheConfig(strategy="auto"))

        request = model.format_request(messages)

        assert self._breakpoints(request) == [("messages", 2, {"type": "ephemeral"})]
        assert "count=<1>" in caplog.text
        assert "stripped extra cache points" in caplog.text

    def test_no_warning_when_the_caller_placed_no_cache_points(self, model, caplog):
        """The strip warning must not fire on the ordinary managed path, where nothing was discarded."""
        caplog.set_level(logging.WARNING, logger="strands.models.anthropic")
        messages = [{"role": "user", "content": [{"text": "no hand-placed points here"}]}]
        model.update_config(cache_config=CacheConfig(strategy="auto"))

        model.format_request(messages)

        assert "stripped extra cache points" not in caplog.text

    def test_honored_point_inherits_the_configured_ttl(self, model):
        """A point carrying no TTL gets the configured one, so ``ttl`` is not lost by placing it yourself."""
        model.update_config(cache_config=CacheConfig(strategy="auto", ttl="1h"))
        messages = [
            {"role": "user", "content": [{"text": "stable"}, {"cachePoint": {"type": "default"}}, {"text": "volatile"}]}
        ]

        request = model.format_request(messages)

        assert self._breakpoints(request) == [("messages", 0, {"type": "ephemeral", "ttl": "1h"})]

    def test_hand_placed_ttl_wins_over_the_configured_one(self, model):
        """The TTL written on the point is the more specific instruction."""
        model.update_config(cache_config=CacheConfig(strategy="auto", ttl="1h"))
        messages = [
            {
                "role": "user",
                "content": [{"text": "stable"}, {"cachePoint": {"type": "default", "ttl": "5m"}}, {"text": "volatile"}],
            }
        ]

        request = model.format_request(messages)

        assert self._breakpoints(request) == [("messages", 0, {"type": "ephemeral", "ttl": "5m"})]

    def test_honored_point_lands_on_the_nearest_acceptable_block_ahead_of_it(self, model):
        """Honoring scans back from the point, never forward: a boundary is where the prefix *ends*."""
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        messages = [
            {
                "role": "user",
                "content": [
                    {"text": "stable"},
                    {"reasoningContent": {"reasoningText": {"text": "r", "signature": "s"}}},
                    {"cachePoint": {"type": "default"}},
                    {"text": "volatile"},
                ],
            }
        ]

        request = model.format_request(messages)

        content = request["messages"][0]["content"]
        assert self._breakpoints(request) == [("messages", 0, {"type": "ephemeral"})]
        assert content[0]["cache_control"] == {"type": "ephemeral"}
        assert content[1]["type"] == "thinking"
        assert "cache_control" not in content[1]
        assert "cache_control" not in content[2]

    def test_leading_cache_point_falls_back_to_automatic_placement(self, model, caplog):
        """With nothing ahead of it there is no prefix to cache, so the boundary cannot be honored.

        Automatic placement then applies, which is what the request would have carried without the point.
        The mirror of this test is "falls back to automatic placement for a leading cache point" in
        strands-ts/src/models/__tests__/anthropic.test.ts.
        """
        caplog.set_level(logging.WARNING, logger="strands.models.anthropic")
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        messages = [{"role": "user", "content": [{"cachePoint": {"type": "default"}}, {"text": "one"}]}]

        request = model.format_request(messages)

        assert self._breakpoints(request) == [("messages", 0, {"type": "ephemeral"})]
        assert "falling back to automatic placement" in caplog.text

    def test_honored_point_falls_back_when_everything_ahead_is_dropped_in_translation(self, model):
        """An image with a location source is an accepted carrier by block type but never reaches the API,
        so a point behind one has nothing to mark and automatic placement applies instead."""
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        messages = [
            {
                "role": "user",
                "content": [
                    {"image": {"format": "png", "source": {"location": {"uri": "s3://b/k"}}}},
                    {"cachePoint": {"type": "default"}},
                    {"text": "volatile"},
                ],
            }
        ]

        request = model.format_request(messages)

        assert request["messages"][0]["content"] == [
            {"type": "text", "text": "volatile", "cache_control": {"type": "ephemeral"}}
        ]

    def test_honored_point_falls_back_when_only_a_reasoning_block_is_ahead_of_it(self, model):
        """The API rejects ``cache_control`` on a thinking block, so it cannot carry an honored boundary."""
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        messages = [
            {
                "role": "user",
                "content": [
                    {"reasoningContent": {"reasoningText": {"text": "r", "signature": "s"}}},
                    {"cachePoint": {"type": "default"}},
                    {"text": "volatile"},
                ],
            }
        ]

        request = model.format_request(messages)

        content = request["messages"][0]["content"]
        assert self._breakpoints(request) == [("messages", 0, {"type": "ephemeral"})]
        assert content[0]["type"] == "thinking"
        assert "cache_control" not in content[0]
        assert content[1]["cache_control"] == {"type": "ephemeral"}

    def test_a_cache_point_only_last_user_message_is_not_the_target(self, model, caplog):
        """A message of nothing but cache points reaches the API as no message at all, so the newest turn
        that does reach it owns the breakpoint. Its point is stripped like any other extra one.

        The mirror of this test is "does not treat a cache-point-only last user message as the target" in
        strands-ts/src/models/__tests__/anthropic.test.ts.
        """
        caplog.set_level(logging.WARNING, logger="strands.models.anthropic")
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        messages = [
            {"role": "user", "content": [{"text": "stable"}]},
            {"role": "user", "content": [{"cachePoint": {"type": "default"}}]},
        ]

        request = model.format_request(messages)

        assert self._breakpoints(request) == [("messages", 0, {"type": "ephemeral"})]
        assert "count=<1>" in caplog.text

    def test_honoring_never_exceeds_one_message_breakpoint(self, model):
        """The whole point of the strip: an honored point replaces automatic placement, it does not add to it."""
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        messages = [
            {
                "role": "user",
                "content": [{"text": "a"}, {"cachePoint": {"type": "default"}}, {"text": "b"}, {"text": "c"}],
            }
        ]

        request = model.format_request(messages)

        assert len(self._breakpoints(request)) == 1

    def test_hand_placed_cache_points_are_honored_without_cache_config(self, model):
        """Leaving cache_config unset is the documented way to keep control of placement."""
        messages = [
            {
                "role": "user",
                "content": [
                    {"text": "stable prefix"},
                    {"cachePoint": {"type": "default"}},
                    {"text": "volatile per-call content"},
                ],
            }
        ]

        request = model.format_request(messages)

        content = request["messages"][0]["content"]
        assert content[0]["cache_control"] == {"type": "ephemeral"}
        assert "cache_control" not in content[1]

    def test_caller_messages_are_not_mutated(self, model):
        messages = [{"role": "user", "content": [{"text": "one"}, {"cachePoint": {"type": "default"}}]}]
        before = copy.deepcopy(messages)
        model.update_config(cache_config=CacheConfig(strategy="auto"))

        model.format_request(messages)

        assert messages == before

    def test_breakpoint_lands_after_last_cacheable_block(self, model):
        """Anthropic rejects cache_control on a thinking block, so the cache point skips back past it."""
        messages = [
            {
                "role": "user",
                "content": [
                    {"text": "question"},
                    {"reasoningContent": {"reasoningText": {"text": "thinking", "signature": "sig"}}},
                ],
            }
        ]
        model.update_config(cache_config=CacheConfig(strategy="auto"))

        request = model.format_request(messages)

        content = request["messages"][0]["content"]
        assert content[0] == {"type": "text", "text": "question", "cache_control": {"type": "ephemeral"}}
        assert "cache_control" not in content[1]

    def test_no_cacheable_content_is_skipped(self, model, caplog):
        caplog.set_level(logging.DEBUG, logger="strands.models.anthropic")
        messages = [
            {
                "role": "user",
                "content": [{"reasoningContent": {"reasoningText": {"text": "thinking", "signature": "sig"}}}],
            }
        ]
        model.update_config(cache_config=CacheConfig(strategy="auto"))

        request = model.format_request(messages)

        assert self._breakpoints(request) == []
        assert "skipped cache point" in caplog.text

    def test_assistant_only_history_is_skipped(self, model):
        messages = [{"role": "assistant", "content": [{"text": "hello"}]}]
        model.update_config(cache_config=CacheConfig(strategy="auto"))

        assert self._breakpoints(model.format_request(messages)) == []

    def test_existing_cache_points_are_stripped_even_with_nothing_to_cache(self, model):
        """cache_config owns message breakpoints whenever it is set, not only when it found a block to mark.

        The mirror of this test is "strips hand-placed cache points even when there is nothing to cache"
        in strands-ts/src/models/__tests__/anthropic.test.ts.
        """
        messages = [{"role": "assistant", "content": [{"text": "hello"}, {"cachePoint": {"type": "default"}}]}]
        model.update_config(cache_config=CacheConfig(strategy="auto"))

        assert self._breakpoints(model.format_request(messages)) == []

    def test_unknown_strategy_disables_caching(self, model, messages):
        model.update_config(cache_config=CacheConfig(strategy="nonsense"))

        with pytest.warns(UserWarning, match="unknown cache strategy"):
            request = model.format_request(messages)

        assert self._breakpoints(request) == []

    def test_auto_is_off_when_the_model_info_override_says_caching_is_unsupported(self, model, messages, tool_specs):
        model.update_config(
            cache_config=CacheConfig(ttl="1h"),
            model_info=ModelInfo(capabilities=ModelCapabilities(prompt_caching="unsupported")),
        )

        with pytest.warns(UserWarning, match="does not support prompt caching"):
            request = model.format_request(messages, tool_specs)

        assert self._breakpoints(request) == []

    def test_auto_is_off_for_the_deprecated_cache_tools_when_the_override_says_caching_is_unsupported(
        self, model, messages, tool_specs
    ):
        with pytest.warns(DeprecationWarning):
            model.update_config(
                cache_tools="default",
                cache_config=CacheConfig(strategy="auto"),
                model_info=ModelInfo(capabilities=ModelCapabilities(prompt_caching="unsupported")),
            )

        with pytest.warns(UserWarning, match="does not support prompt caching"):
            request = model.format_request(messages, tool_specs)

        assert "cache_control" not in request["tools"][-1]
        assert self._breakpoints(request) == []

    def test_caches_regardless_of_the_override_when_the_anthropic_strategy_is_explicit(
        self, model, messages, tool_specs
    ):
        model.update_config(
            cache_config=CacheConfig(strategy="anthropic", ttl="1h"),
            model_info=ModelInfo(capabilities=ModelCapabilities(prompt_caching="unsupported")),
        )

        assert self._breakpoints(model.format_request(messages, tool_specs)) != []

    def test_manual_cache_point_ttl_is_honored(self, model):
        """A hand-placed cache point carries its own TTL; ``cache_config`` need not be set."""
        messages = [{"role": "user", "content": [{"text": "one"}, {"cachePoint": {"type": "default", "ttl": "1h"}}]}]

        request = model.format_request(messages)

        assert self._breakpoints(request) == [("messages", 0, {"type": "ephemeral", "ttl": "1h"})]

    def test_leading_cache_point_is_skipped(self, model, caplog):
        """A cache point marks the preceding block; with none there is no prefix to cache."""
        caplog.set_level(logging.WARNING, logger="strands.models.anthropic")
        messages = [{"role": "user", "content": [{"cachePoint": {"type": "default"}}, {"text": "one"}]}]

        request = model.format_request(messages)

        assert self._breakpoints(request) == []
        assert "no preceding block accepts a cache point" in caplog.text

    def test_breakpoint_survives_a_block_dropped_in_translation(self, model):
        """An image with a location source is an accepted cache carrier by block type but is dropped when
        the request is formatted. The breakpoint has to fall back to the block before it rather than
        vanish, or enabling caching would remove the caching that worked without it."""
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        messages = [
            {
                "role": "user",
                "content": [
                    {"text": "long prefix"},
                    {"image": {"format": "png", "source": {"location": {"uri": "s3://b/k"}}}},
                ],
            }
        ]

        request = model.format_request(messages)

        assert self._breakpoints(request) == [("messages", 0, {"type": "ephemeral"})]
        assert request["messages"][0]["content"] == [
            {"type": "text", "text": "long prefix", "cache_control": {"type": "ephemeral"}}
        ]

    def test_breakpoint_never_lands_on_a_reasoning_block(self, model):
        """The API rejects ``cache_control`` on a thinking block, so a request that would only be able to
        place one there must emit no breakpoint at all."""
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        messages = [
            {
                "role": "user",
                "content": [
                    {"reasoningContent": {"reasoningText": {"text": "thinking", "signature": "sig"}}},
                    {"image": {"format": "png", "source": {"location": {"uri": "s3://b/k"}}}},
                ],
            }
        ]

        request = model.format_request(messages)

        assert self._breakpoints(request) == []
        assert "cache_control" not in request["messages"][0]["content"][0]

    def test_no_fallback_to_an_earlier_turn(self, model):
        """Caching a prefix that has stopped growing would pin every later turn to a stale entry."""
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        messages = [
            {"role": "user", "content": [{"text": "turn one"}]},
            {"role": "assistant", "content": [{"text": "reply"}]},
            {"role": "user", "content": [{"reasoningContent": {"reasoningText": {"text": "r", "signature": "s"}}}]},
        ]

        request = model.format_request(messages)

        assert self._breakpoints(request) == []

    def test_breakpoint_lands_on_the_last_of_several_cacheable_blocks(self, model):
        """Placement on the *last* cacheable block is what makes the cached prefix cover the whole turn."""
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        messages = [
            {
                "role": "user",
                "content": [
                    {"text": "first"},
                    {"toolResult": {"toolUseId": "x", "content": [{"text": "second"}], "status": "success"}},
                ],
            }
        ]

        request = model.format_request(messages)

        content = request["messages"][0]["content"]
        assert self._breakpoints(request) == [("messages", 0, {"type": "ephemeral"})]
        assert "cache_control" not in content[0]
        assert content[1]["type"] == "tool_result"
        assert content[1]["cache_control"] == {"type": "ephemeral"}

    def test_empty_cache_tools_is_treated_as_unset(self, model, messages, tool_specs):
        """``cache_tools=""`` is what an unset environment variable produces; it must not enable caching."""
        model.update_config(cache_tools="")

        assert self._breakpoints(model.format_request(messages, tool_specs)) == []

    def test_manual_cache_point_attaches_to_nearest_acceptable_block(self, model):
        """A hand-placed cache point after a reasoning block skips back to the text block rather than
        producing a request the API rejects."""
        messages = [
            {
                "role": "user",
                "content": [
                    {"text": "question"},
                    {"reasoningContent": {"reasoningText": {"text": "thinking", "signature": "sig"}}},
                    {"cachePoint": {"type": "default"}},
                ],
            }
        ]

        content = model.format_request(messages)["messages"][0]["content"]

        assert content[0]["cache_control"] == {"type": "ephemeral"}
        assert "cache_control" not in content[1]

    def test_cross_sdk_media_request_parity(self, model):
        """Mirror of ``pins the media request body shared with strands-py`` in
        strands-ts/src/models/__tests__/anthropic.test.ts. Update both together or the SDKs will drift.

        Text-only parity cannot catch a breakpoint lost while translating a media block, which is exactly
        what regressed in the TypeScript implementation.
        """
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        messages = [
            {
                "role": "user",
                "content": [
                    {"text": "prefix"},
                    {"image": {"format": "png", "source": {"bytes": bytes([1, 2, 3])}}},
                    # Dropped in translation: the breakpoint must fall back to the image above.
                    {"image": {"format": "png", "source": {"location": {"uri": "s3://b/k"}}}},
                ],
            }
        ]

        request = model.format_request(messages)

        assert request["messages"] == [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "prefix"},
                    {
                        "type": "image",
                        "source": {"type": "base64", "media_type": "image/png", "data": "AQID"},
                        "cache_control": {"type": "ephemeral"},
                    },
                ],
            }
        ]

    def test_cross_sdk_request_parity(self, model, tool_specs):
        """Pins the exact request body strands-ts must produce for the same config.

        The mirror of this test lives in strands-ts/src/models/__tests__/anthropic.test.ts. Update both
        together or the two SDKs will drift.
        """
        model.update_config(cache_config=CacheConfig(strategy="auto", ttl="1h"), cache_tools=CacheToolsConfig(ttl="1h"))
        messages = [
            {"role": "user", "content": [{"text": "hello"}]},
            {"role": "assistant", "content": [{"text": "hi"}]},
            {"role": "user", "content": [{"text": "again"}]},
        ]

        request = model.format_request(messages, tool_specs)

        assert request["tools"] == [
            {"name": "t1", "description": "tool one", "input_schema": {"type": "object"}},
            {
                "name": "t2",
                "description": "tool two",
                "input_schema": {"type": "object"},
                "cache_control": {"type": "ephemeral", "ttl": "1h"},
            },
        ]
        assert request["messages"] == [
            {"role": "user", "content": [{"type": "text", "text": "hello"}]},
            {"role": "assistant", "content": [{"type": "text", "text": "hi"}]},
            {
                "role": "user",
                "content": [{"type": "text", "text": "again", "cache_control": {"type": "ephemeral", "ttl": "1h"}}],
            },
        ]

    def test_dynamic_trailing_blocks_keeps_the_cache_point_ahead_of_per_call_content(self, model):
        """The reusable prefix ends where per-call content begins, so the cache point precedes it."""
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        messages = [{"role": "user", "content": [{"text": "durable ask"}, {"text": "per-call"}]}]

        request = model.format_request(messages, dynamic_trailing_blocks=1)

        blocks = request["messages"][0]["content"]
        assert [("cache_control" in block, block["text"]) for block in blocks] == [
            (True, "durable ask"),
            (False, "per-call"),
        ]

    def test_dynamic_trailing_blocks_covers_every_block_of_a_multi_block_tail(self, model):
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        messages = [{"role": "user", "content": [{"text": "durable ask"}, {"text": "injected"}, {"text": "status"}]}]

        request = model.format_request(messages, dynamic_trailing_blocks=2)

        blocks = request["messages"][0]["content"]
        assert [("cache_control" in block, block["text"]) for block in blocks] == [
            (True, "durable ask"),
            (False, "injected"),
            (False, "status"),
        ]

    def test_dynamic_trailing_blocks_skips_the_cache_point_when_nothing_durable_precedes_it(self, model):
        """With no durable prefix there is nothing worth a cache point, so none is emitted."""
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        messages = [{"role": "user", "content": [{"text": "per-call only"}]}]

        request = model.format_request(messages, dynamic_trailing_blocks=1)

        assert self._breakpoints(request) == []

    def test_dynamic_trailing_blocks_carries_the_configured_ttl(self, model):
        model.update_config(cache_config=CacheConfig(strategy="auto", ttl="1h"))
        messages = [{"role": "user", "content": [{"text": "durable ask"}, {"text": "per-call"}]}]

        request = model.format_request(messages, dynamic_trailing_blocks=1)

        assert self._breakpoints(request) == [("messages", 0, {"type": "ephemeral", "ttl": "1h"})]

    def test_no_dynamic_trailing_blocks_places_the_cache_point_on_the_last_block(self, model):
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        messages = [{"role": "user", "content": [{"text": "durable ask"}, {"text": "also durable"}]}]

        request = model.format_request(messages)

        blocks = request["messages"][0]["content"]
        assert [("cache_control" in block, block["text"]) for block in blocks] == [
            (False, "durable ask"),
            (True, "also durable"),
        ]

    def test_dynamic_trailing_blocks_emits_no_cache_point_without_cache_config(self, model):
        """A per-call tail says where a cache point would go, never that one should exist."""
        messages = [{"role": "user", "content": [{"text": "durable ask"}, {"text": "per-call"}]}]

        request = model.format_request(messages, dynamic_trailing_blocks=1)

        assert self._breakpoints(request) == []

    def test_string_system_prompt_is_promoted_to_a_cached_block(self, model, messages):
        """A plain string carries no cache_control, so it is rendered to a block that can."""
        model.update_config(cache_config=CacheConfig(strategy="auto"))

        request = model.format_request(messages, system_prompt="static prompt")

        assert request["system"] == [{"type": "text", "text": "static prompt", "cache_control": {"type": "ephemeral"}}]

    def test_auto_injects_a_system_cache_point_on_the_last_block(self, model, messages):
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        system_prompt_content = [{"text": "Heavy context"}, {"text": "More context"}]

        request = model.format_request(messages, system_prompt_content=system_prompt_content)

        # The default messages section also caches the last user message, so both points are present.
        assert self._breakpoints(request) == [
            ("system", "text", {"type": "ephemeral"}),
            ("messages", 0, {"type": "ephemeral"}),
        ]
        assert "cache_control" not in request["system"][0]
        assert request["system"][1]["cache_control"] == {"type": "ephemeral"}

    def test_auto_injected_system_cache_point_inherits_cache_config_ttl(self, model, messages):
        model.update_config(cache_config=CacheConfig(strategy="auto", ttl="1h"))

        request = model.format_request(messages, system_prompt="static prompt")

        assert request["system"][0]["cache_control"] == {"type": "ephemeral", "ttl": "1h"}

    def test_system_prompt_ttl_false_leaves_the_system_prompt_uncached(self, model, messages):
        model.update_config(cache_config=CacheConfig(strategy="auto", system_prompt_ttl=False))

        request = model.format_request(messages, system_prompt="static prompt")

        assert request["system"] == "static prompt"

    def test_system_prompt_ttl_string_sets_the_section_duration(self, model, messages):
        """A system_prompt_ttl string sets the system section's own duration rather than deriving from shared ttl."""
        model.update_config(cache_config=CacheConfig(strategy="auto", ttl="5m", system_prompt_ttl="1h"))

        request = model.format_request(messages, system_prompt="static prompt")

        assert request["system"][0]["cache_control"] == {"type": "ephemeral", "ttl": "1h"}

    def test_hand_placed_system_cache_point_is_not_doubled(self, model, messages):
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        system_prompt_content = [
            {"text": "Heavy context"},
            {"cachePoint": {"type": "default"}},
            {"text": "Light context"},
        ]

        request = model.format_request(messages, system_prompt_content=system_prompt_content)

        # The placed point on the first block is honored; the last block is not also cached.
        assert self._breakpoints(request) == [
            ("system", "text", {"type": "ephemeral"}),
            ("messages", 0, {"type": "ephemeral"}),
        ]
        assert request["system"][0]["cache_control"] == {"type": "ephemeral"}
        assert "cache_control" not in request["system"][1]

    def test_hand_placed_system_cache_point_inherits_cache_config_ttl(self, model, messages):
        """Parity with the messages path: a placed point with no TTL fills in ``cache_config.ttl``."""
        model.update_config(cache_config=CacheConfig(strategy="auto", ttl="1h"))
        system_prompt_content = [{"text": "Heavy context"}, {"cachePoint": {"type": "default"}}]

        request = model.format_request(messages, system_prompt_content=system_prompt_content)

        assert request["system"][0]["cache_control"] == {"type": "ephemeral", "ttl": "1h"}

    def test_hand_placed_system_cache_point_keeps_its_own_ttl(self, model, messages):
        """A TTL the caller wrote is more specific than the configured one."""
        model.update_config(cache_config=CacheConfig(strategy="auto", ttl="1h"))
        system_prompt_content = [{"text": "Heavy context"}, {"cachePoint": {"type": "default", "ttl": "5m"}}]

        request = model.format_request(messages, system_prompt_content=system_prompt_content)

        assert request["system"][0]["cache_control"] == {"type": "ephemeral", "ttl": "5m"}

    def test_hand_placed_system_cache_point_is_honored_without_cache_config(self, model, messages):
        """Mirrors the messages path: a placed point is honored even with caching unconfigured."""
        system_prompt_content = [{"text": "Heavy context"}, {"cachePoint": {"type": "default"}}]

        request = model.format_request(messages, system_prompt_content=system_prompt_content)

        assert self._breakpoints(request) == [("system", "text", {"type": "ephemeral"})]

    def test_system_prompt_content_without_a_placed_point_is_uncached_without_cache_config(self, model, messages):
        system_prompt_content = [{"text": "Heavy context"}]

        request = model.format_request(messages, system_prompt_content=system_prompt_content)

        assert request["system"] == [{"type": "text", "text": "Heavy context"}]
        assert self._breakpoints(request) == []

    def test_adjacent_system_cache_points_keep_the_first_and_warn(self, model, messages, caplog):
        """First-wins parity with the messages path: a second point on a block already carrying one is
        dropped, not applied over the first. Swapping the two TTLs swaps which value survives."""
        caplog.set_level(logging.WARNING, logger="strands.models.anthropic")

        def system_points(system_prompt_content):
            request = model.format_request(messages, system_prompt_content=system_prompt_content)
            return [point for point in self._breakpoints(request) if point[0] == "system"]

        first_wins = system_points(
            [{"text": "ctx"}, {"cachePoint": {"type": "default", "ttl": "1h"}}, {"cachePoint": {"type": "default"}}]
        )
        swapped = system_points(
            [{"text": "ctx"}, {"cachePoint": {"type": "default"}}, {"cachePoint": {"type": "default", "ttl": "1h"}}]
        )

        assert first_wins == [("system", "text", {"type": "ephemeral", "ttl": "1h"})]
        assert swapped == [("system", "text", {"type": "ephemeral"})]
        assert "stripped an extra system cache point" in caplog.text

    def test_tool_choice_and_dynamic_trailing_blocks_stay_positional(self, model, messages, tool_specs):
        """tool_choice and dynamic_trailing_blocks keep their released positional slots so an existing
        positional call still routes them; only system_prompt_content is keyword-only."""
        request = model.format_request(messages, tool_specs, "SYSTEM", {"any": {}}, 1)

        assert request["tool_choice"] == {"type": "any"}

    def test_system_prompt_content_is_keyword_only(self, model, messages, tool_specs):
        """system_prompt_content is keyword-only so a sixth positional argument fails loudly rather than
        landing silently in it."""
        with pytest.raises(TypeError):
            model.format_request(messages, tool_specs, "SYSTEM", {"any": {}}, 1, [{"text": "ctx"}])

    def test_untimed_cache_tools_inherits_cache_config_ttl(self, model, messages, tool_specs):
        """Mirrors the Bedrock tools point: an untimed cache_tools inherits cache_config.ttl so it is not
        the lone 5m point ahead of the 1h system/messages points, which the API rejects."""
        model.update_config(cache_config=CacheConfig(strategy="anthropic", ttl="1h"), cache_tools="default")

        breakpoints = self._breakpoints(model.format_request(messages, tool_specs))

        assert breakpoints == [
            ("tools", "t2", {"type": "ephemeral", "ttl": "1h"}),
            ("messages", 0, {"type": "ephemeral", "ttl": "1h"}),
        ]

    def test_leading_system_cache_point_falls_through_to_automatic_placement(self, model, messages):
        """A point ahead of every text block cannot attach; auto-injection still caches the last block."""
        model.update_config(cache_config=CacheConfig(strategy="auto"))
        system_prompt_content = [{"cachePoint": {"type": "default"}}, {"text": "ctx"}]

        request = model.format_request(messages, system_prompt_content=system_prompt_content)

        assert request["system"] == [{"type": "text", "text": "ctx", "cache_control": {"type": "ephemeral"}}]

    def test_system_prompt_content_with_no_renderable_blocks_omits_the_system_field(self, model, messages):
        """Blocks carrying neither text nor a cache point render nothing, so no system field is sent."""
        request = model.format_request(messages, system_prompt_content=[{}])

        assert "system" not in request


@pytest.fixture
def tool_spec():
    return {"description": "description", "name": "name", "inputSchema": {"json": {"key": "val"}}}


def web_search_stream_events():
    def event(payload, **attrs):
        return unittest.mock.Mock(model_dump=lambda: payload, **attrs)

    server_tool_use = types.SimpleNamespace(type="server_tool_use", id="srvtoolu_1", name="web_search", input={})
    search_result = types.SimpleNamespace(type="web_search_tool_result", tool_use_id="srvtoolu_1", content=[])
    citation = {
        "type": "web_search_result_location",
        "url": "https://docs.example.com/agents",
        "title": "Agents guide",
        "cited_text": "Agents are autonomous programs.",
    }
    return [
        event({"type": "message_start"}, type="message_start"),
        event(
            {"type": "content_block_start", "index": 0},
            type="content_block_start",
            index=0,
            content_block=server_tool_use,
        ),
        event(
            {"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": "{"}},
            type="content_block_delta",
            index=0,
        ),
        event({"type": "content_block_stop", "index": 0}, type="content_block_stop", index=0),
        event(
            {"type": "content_block_start", "index": 1},
            type="content_block_start",
            index=1,
            content_block=search_result,
        ),
        event({"type": "content_block_stop", "index": 1}, type="content_block_stop", index=1),
        event(
            {"type": "content_block_start", "index": 2, "content_block": {"type": "text", "text": ""}},
            type="content_block_start",
            index=2,
            content_block=types.SimpleNamespace(type="text", text=""),
        ),
        event(
            {
                "type": "content_block_delta",
                "index": 2,
                "delta": {"type": "text_delta", "text": "Agents are autonomous."},
            },
            type="content_block_delta",
            index=2,
        ),
        event(
            {"type": "content_block_delta", "index": 2, "delta": {"type": "citations_delta", "citation": citation}},
            type="content_block_delta",
            index=2,
        ),
        event({"type": "content_block_stop", "index": 2}, type="content_block_stop", index=2),
        event({"type": "message_stop"}, type="message_stop", message=unittest.mock.Mock(stop_reason="end_turn")),
    ]


def test_format_request_with_anthropic_tools(anthropic_client, model_id, max_tokens, messages, tool_spec):
    _ = anthropic_client
    model = AnthropicModel(model_id=model_id, max_tokens=max_tokens, anthropic_tools=[WEB_SEARCH_TOOL])

    request = model.format_request(messages, [tool_spec])

    assert request["tools"] == [
        {"name": "name", "description": "description", "input_schema": {"key": "val"}},
        WEB_SEARCH_TOOL,
    ]


def test_format_request_with_params_tools(anthropic_client, model_id, max_tokens, messages, tool_spec):
    _ = anthropic_client
    model = AnthropicModel(model_id=model_id, max_tokens=max_tokens, params={"tools": [WEB_SEARCH_TOOL]})

    request = model.format_request(messages, [tool_spec])

    assert request["tools"] == [
        {"name": "name", "description": "description", "input_schema": {"key": "val"}},
        WEB_SEARCH_TOOL,
    ]


@pytest.mark.parametrize("tool_choice", [{"any": {}}, {"tool": {"name": "test_tool"}}])
def test_format_request_forced_tool_choice_omits_server_tools(
    anthropic_client, model_id, max_tokens, messages, tool_choice, caplog
):
    caplog.set_level(logging.WARNING, logger="strands.models.anthropic")
    tool_spec = {"description": "d", "name": "test_tool", "inputSchema": {"json": {}}}
    model = AnthropicModel(
        model_id=model_id, max_tokens=max_tokens, anthropic_tools=[WEB_SEARCH_TOOL], params={"tools": [WEB_SEARCH_TOOL]}
    )

    request = model.format_request(messages, [tool_spec], tool_choice=tool_choice)

    assert request["tools"] == [{"name": "test_tool", "description": "d", "input_schema": {}}]
    assert request["tool_choice"]["type"] == next(iter(tool_choice))
    assert "server_tools=<['web_search', 'web_search']> | forced tool call, omitting server tools" in caplog.text


def test_format_request_empty_tool_choice_omits_server_tools(anthropic_client, model_id, max_tokens, messages):
    tool_spec = {"description": "d", "name": "test_tool", "inputSchema": {"json": {}}}
    model = AnthropicModel(model_id=model_id, max_tokens=max_tokens, anthropic_tools=[WEB_SEARCH_TOOL])

    request = model.format_request(messages, [tool_spec], tool_choice={})

    assert request["tools"] == [{"name": "test_tool", "description": "d", "input_schema": {}}]
    assert "tool_choice" not in request


def test_format_request_auto_tool_choice_keeps_server_tools(
    anthropic_client, model_id, max_tokens, messages, tool_spec
):
    model = AnthropicModel(model_id=model_id, max_tokens=max_tokens, anthropic_tools=[WEB_SEARCH_TOOL])

    request = model.format_request(messages, [tool_spec], tool_choice={"auto": {}})

    assert request["tools"][-1] == WEB_SEARCH_TOOL
    assert request["tool_choice"] == {"type": "auto"}


def test_format_request_tools_cache_lands_on_server_tool_without_mutating_config(
    anthropic_client, model_id, max_tokens, messages, tool_spec
):
    _ = anthropic_client
    anthropic_tools = [dict(WEB_SEARCH_TOOL)]
    model = AnthropicModel(
        model_id=model_id,
        max_tokens=max_tokens,
        anthropic_tools=anthropic_tools,
        cache_config=CacheConfig(tools_ttl=True),
    )

    request = model.format_request(messages, [tool_spec])

    assert request["tools"] == [
        {"name": "name", "description": "description", "input_schema": {"key": "val"}},
        {**WEB_SEARCH_TOOL, "cache_control": {"type": "ephemeral"}},
    ]
    assert anthropic_tools == [WEB_SEARCH_TOOL]

    model.update_config(cache_config=CacheConfig(tools_ttl=False))
    request = model.format_request(messages, [tool_spec])

    assert request["tools"][-1] == WEB_SEARCH_TOOL


def test__init__rejects_function_tools_in_anthropic_tools(anthropic_client, model_id, max_tokens):
    _ = anthropic_client
    with pytest.raises(ValueError, match="anthropic_tools should not contain function tool definitions"):
        AnthropicModel(model_id=model_id, max_tokens=max_tokens, anthropic_tools=[{"name": "f", "input_schema": {}}])


def test_update_config_rejects_function_tools_in_anthropic_tools(model):
    with pytest.raises(ValueError, match="anthropic_tools should not contain function tool definitions"):
        model.update_config(anthropic_tools=[{"name": "f", "input_schema": {}}])


@pytest.mark.parametrize(
    ("citation", "exp_citation"),
    [
        (
            {
                "type": "web_search_result_location",
                "url": "https://docs.example.com/agents",
                "title": "Agents guide",
                "cited_text": "Agents are autonomous programs.",
            },
            {
                "title": "Agents guide",
                "sourceContent": [{"text": "Agents are autonomous programs."}],
                "location": {"web": {"url": "https://docs.example.com/agents", "domain": "docs.example.com"}},
            },
        ),
        (
            {"type": "search_result_location", "search_result_index": 1, "start_block_index": 2, "end_block_index": 3},
            {"location": {"searchResultLocation": {"searchResultIndex": 1, "start": 2, "end": 3}}},
        ),
        (
            {
                "type": "char_location",
                "document_index": 0,
                "document_title": "D",
                "start_char_index": 1,
                "end_char_index": 2,
            },
            {"title": "D", "location": {"documentChar": {"documentIndex": 0, "start": 1, "end": 2}}},
        ),
        (
            {"type": "page_location", "document_index": 0, "start_page_number": 1, "end_page_number": 2},
            {"location": {"documentPage": {"documentIndex": 0, "start": 1, "end": 2}}},
        ),
        (
            {"type": "content_block_location", "document_index": 0, "start_block_index": 1, "end_block_index": 2},
            {"location": {"documentChunk": {"documentIndex": 0, "start": 1, "end": 2}}},
        ),
        ({"type": "unknown_location", "title": "T"}, {"title": "T"}),
    ],
)
def test_format_chunk_citations_delta(model, citation, exp_citation):
    event = {"type": "content_block_delta", "index": 0, "delta": {"type": "citations_delta", "citation": citation}}

    chunk = model.format_chunk(event)

    assert chunk == {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"citation": exp_citation}}}


def paused_stream_events(text_index=1):
    def event(payload, **attrs):
        return unittest.mock.Mock(model_dump=lambda: payload, **attrs)

    server_tool_use = types.SimpleNamespace(type="server_tool_use", id="srvtoolu_1", name="web_search", input={})
    return [
        event({"type": "message_start"}, type="message_start"),
        event(
            {"type": "content_block_start", "index": text_index - 1},
            type="content_block_start",
            index=text_index - 1,
            content_block=server_tool_use,
        ),
        event({"type": "content_block_stop", "index": text_index - 1}, type="content_block_stop", index=text_index - 1),
        event(
            {"type": "content_block_start", "index": text_index, "content_block": {"type": "text", "text": ""}},
            type="content_block_start",
            index=text_index,
            content_block=types.SimpleNamespace(type="text", text=""),
        ),
        event(
            {
                "type": "content_block_delta",
                "index": text_index,
                "delta": {"type": "text_delta", "text": "Searching. "},
            },
            type="content_block_delta",
            index=text_index,
        ),
        event({"type": "content_block_stop", "index": text_index}, type="content_block_stop", index=text_index),
        event({"type": "message_stop"}, type="message_stop", message=unittest.mock.Mock(stop_reason="pause_turn")),
    ]


def paused_final_message(content):
    return unittest.mock.Mock(
        content=content,
        usage=unittest.mock.Mock(
            model_dump=lambda: {"input_tokens": 10, "output_tokens": 5, "service_tier": "standard"}
        ),
    )


@pytest.mark.asyncio
async def test_stream_continues_paused_server_tool_turn(anthropic_client, model, agenerator, alist):
    paused_content = [{"type": "server_tool_use", "id": "srvtoolu_1", "name": "web_search", "input": {}}]
    anthropic_client.messages.stream.side_effect = [
        generate_mock_stream_context(paused_stream_events(), final_message=paused_final_message(paused_content)),
        generate_mock_stream_context(web_search_stream_events(), final_message=mock_final_message()),
    ]
    tool_spec = {"description": "d", "name": "calculator", "inputSchema": {"json": {}}}

    chunks = await alist(model.stream([{"role": "user", "content": [{"text": "hi"}]}], [tool_spec]))
    events = await alist(strands.event_loop.streaming.process_stream(agenerator(chunks)))
    stop_reason, message, usage, _ = events[-1]["stop"]

    assert [next(iter(chunk)) for chunk in chunks] == [
        "messageStart",
        "contentBlockStart",
        "contentBlockDelta",
        "contentBlockStop",
        "contentBlockStart",
        "contentBlockDelta",
        "contentBlockDelta",
        "contentBlockStop",
        "messageStop",
        "metadata",
    ]
    assert [chunk["contentBlockStart"]["contentBlockIndex"] for chunk in chunks if "contentBlockStart" in chunk] == [
        1,
        4,
    ]
    assert stop_reason == "end_turn"
    assert message["content"][0] == {"text": "Searching. "}
    assert message["content"][1]["citationsContent"]["content"] == [{"text": "Agents are autonomous."}]
    assert usage == {"inputTokens": 11, "outputTokens": 7, "totalTokens": 18}

    first_request = anthropic_client.messages.stream.call_args_list[0].kwargs
    second_request = anthropic_client.messages.stream.call_args_list[1].kwargs
    assert second_request["messages"] == [*first_request["messages"], {"role": "assistant", "content": paused_content}]
    assert second_request["tools"] == first_request["tools"]
    assert len(first_request["tools"]) == 1


@pytest.mark.asyncio
async def test_stream_pause_turn_continuation_limit(anthropic_client, model, alist):
    anthropic_client.messages.stream.side_effect = [
        generate_mock_stream_context(paused_stream_events(), final_message=paused_final_message([])) for _ in range(11)
    ]

    with pytest.raises(RuntimeError, match="did not complete after 10 continuations"):
        await alist(model.stream([{"role": "user", "content": [{"text": "hi"}]}]))

    assert anthropic_client.messages.stream.call_count == 11


@pytest.mark.asyncio
async def test_stream_pause_turn_without_snapshot_ends_turn(anthropic_client, model, alist, caplog):
    caplog.set_level(logging.WARNING, logger="strands.models.anthropic")
    anthropic_client.messages.stream.return_value = generate_mock_stream_context(
        paused_stream_events(), final_message=AssertionError("message snapshot is not available")
    )

    chunks = await alist(model.stream([{"role": "user", "content": [{"text": "hi"}]}]))

    assert anthropic_client.messages.stream.call_count == 1
    assert chunks[-1] == {"messageStop": {"stopReason": "end_turn"}}
    assert "paused server-side tool turn not resumed" in caplog.text


@pytest.mark.asyncio
async def test_stream_pause_turn_keeps_usage_when_last_snapshot_unavailable(anthropic_client, model, alist):
    anthropic_client.messages.stream.side_effect = [
        generate_mock_stream_context(paused_stream_events(), final_message=paused_final_message([])),
        generate_mock_stream_context(
            web_search_stream_events(), final_message=AssertionError("message snapshot is not available")
        ),
    ]

    chunks = await alist(model.stream([{"role": "user", "content": [{"text": "hi"}]}]))

    assert anthropic_client.messages.stream.call_count == 2
    assert chunks[-2] == {"messageStop": {"stopReason": "end_turn"}}
    assert chunks[-1]["metadata"]["usage"] == {"inputTokens": 10, "outputTokens": 5, "totalTokens": 15}


def test_format_request_with_citations_content(model, model_id, max_tokens):
    messages = [
        {
            "role": "assistant",
            "content": [
                {
                    "citationsContent": {
                        "citations": [{"title": "Agents guide"}],
                        "content": [{"text": "Agents are "}, {"text": "autonomous."}],
                    }
                }
            ],
        }
    ]

    request = model.format_request(messages)

    assert request["messages"] == [
        {"role": "assistant", "content": [{"text": "Agents are autonomous.", "type": "text"}]}
    ]


def mock_final_message():
    return unittest.mock.Mock(usage=unittest.mock.Mock(model_dump=lambda: {"input_tokens": 1, "output_tokens": 2}))


@pytest.mark.asyncio
async def test_stream_skips_server_tool_blocks(anthropic_client, model, agenerator, alist, caplog):
    caplog.set_level(logging.WARNING, logger="strands.event_loop.streaming")
    anthropic_client.messages.stream.return_value = generate_mock_stream_context(
        web_search_stream_events(), final_message=mock_final_message()
    )

    chunks = await alist(model.stream([{"role": "user", "content": [{"text": "hi"}]}]))
    events = await alist(strands.event_loop.streaming.process_stream(agenerator(chunks)))
    stop_reason, message, _, _ = events[-1]["stop"]

    assert [next(iter(chunk)) for chunk in chunks] == [
        "messageStart",
        "contentBlockStart",
        "contentBlockDelta",
        "contentBlockDelta",
        "contentBlockStop",
        "messageStop",
        "metadata",
    ]
    assert stop_reason == "end_turn"
    assert message["content"] == [
        {
            "citationsContent": {
                "citations": [
                    {
                        "title": "Agents guide",
                        "sourceContent": [{"text": "Agents are autonomous programs."}],
                        "location": {"web": {"url": "https://docs.example.com/agents", "domain": "docs.example.com"}},
                    }
                ],
                "content": [{"text": "Agents are autonomous."}],
            }
        }
    ]
    assert "incomplete tool use block" not in caplog.text


@pytest.mark.asyncio
async def test_stream_logs_server_tool_error(anthropic_client, model, alist, caplog):
    caplog.set_level(logging.WARNING, logger="strands.models.anthropic")
    error_block = types.SimpleNamespace(
        type="web_search_tool_result",
        content=types.SimpleNamespace(type="web_search_tool_result_error", error_code="max_uses_exceeded"),
    )
    event = unittest.mock.Mock(type="content_block_start", index=0, content_block=error_block)
    anthropic_client.messages.stream.return_value = generate_mock_stream_context(
        [event], final_message=mock_final_message()
    )

    await alist(model.stream([{"role": "user", "content": [{"text": "hi"}]}]))

    assert "error_code=<max_uses_exceeded>" in caplog.text


def test_format_request_logs_skipped_blocks_once_per_request(model, caplog):
    caplog.set_level(logging.WARNING, logger="strands.models.anthropic")
    s3_image = {"image": {"format": "png", "source": {"location": {"type": "s3", "uri": "s3://bucket/key.png"}}}}
    messages = []
    for turn in range(3):
        messages.append({"role": "user", "content": [{"text": "look"}, s3_image]})
        messages.append({"role": "assistant", "content": [{"text": f"answer {turn}"}]})

    model.format_request(messages)

    messages_logged = [record.getMessage() for record in caplog.records]
    assert len(messages_logged) == 1
    assert "count=<3> | Location sources are not supported by Anthropic" in messages_logged[0]


def _compaction_model(anthropic_client):
    anthropic_client.default_headers = {}
    return AnthropicModel(
        model_id="claude-sonnet-5-5",
        max_tokens=1,
        params={"stop_sequences": ["STOP"]},
    )


def _stored_compaction(text="summary", signature="sig"):
    return {"summary": {"provider": "anthropic", "signature": signature, "text": text}}


def _mock_compaction_response(anthropic_client, response):
    final = unittest.mock.Mock()
    final.to_dict.return_value = response
    stream = unittest.mock.AsyncMock()
    stream.get_final_message.return_value = final
    anthropic_client.beta.messages.stream.return_value.__aenter__.return_value = stream


@pytest.mark.asyncio
async def test_summarize_sends_compaction_request_and_stores_block(anthropic_client):
    model = _compaction_model(anthropic_client)
    _mock_compaction_response(
        anthropic_client,
        {"stop_reason": "compaction", "content": [{"type": "compaction", "content": "the summary", "signature": "s1"}]},
    )
    messages = [{"role": "user", "content": [{"text": "hi"}]}, {"role": "assistant", "content": [{"text": "yo"}]}]

    result = await model.summarize(messages, system_prompt="sys", instructions="keep ids")

    request = anthropic_client.beta.messages.stream.call_args.kwargs
    assert request["extra_body"]["compaction"] == {"type": "summarize", "instructions": "keep ids"}
    assert request["extra_headers"]["anthropic-beta"] == "compact-2026-09-04"
    assert "stop_sequences" not in request
    assert request["system"] == "sys"
    assert len(request["messages"]) == 2
    assert result == SummarizeResult(content=[_stored_compaction("the summary", "s1")])


@pytest.mark.asyncio
async def test_summarize_drops_stale_thinking_in_the_compaction_request(anthropic_client, thinking_messages):
    model = _compaction_model(anthropic_client)
    _mock_compaction_response(
        anthropic_client, {"stop_reason": "compaction", "content": [{"type": "compaction", "content": "summary"}]}
    )
    model._stale_thinking[("claude-sonnet-5-5", "sig")] = None

    await model.summarize(thinking_messages)

    request = anthropic_client.beta.messages.stream.call_args.kwargs
    assert request["thinking"]["block_binding"] == {"prefix_mismatch_behavior": "drop_block"}
    assert "thinking-binding-controls-2026-08-01" in request["extra_headers"]["anthropic-beta"]


_COMPACTION_USAGE = {
    "input_tokens": 100,
    "output_tokens": 20,
    "cache_read_input_tokens": 30,
    "cache_creation_input_tokens": 5,
}


@pytest.mark.asyncio
async def test_summarize_returns_the_compaction_usage(anthropic_client):
    model = _compaction_model(anthropic_client)
    _mock_compaction_response(
        anthropic_client,
        {
            "stop_reason": "compaction",
            "content": [{"type": "compaction", "content": "the summary"}],
            "usage": _COMPACTION_USAGE,
        },
    )

    result = await model.summarize([{"role": "user", "content": [{"text": "hi"}]}])

    assert result == SummarizeResult(
        content=[{"summary": {"provider": "anthropic", "signature": None, "text": "the summary"}}],
        usage={
            "inputTokens": 100,
            "outputTokens": 20,
            "totalTokens": 155,
            "cacheReadInputTokens": 30,
            "cacheWriteInputTokens": 5,
        },
    )


@pytest.mark.asyncio
async def test_summarize_counts_the_compaction_iterations_usage(anthropic_client):
    model = _compaction_model(anthropic_client)
    zero = {"input_tokens": 0, "output_tokens": 0, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}
    _mock_compaction_response(
        anthropic_client,
        {
            "stop_reason": "compaction",
            "content": [{"type": "compaction", "content": "the summary"}],
            "usage": {**zero, "iterations": [{**_COMPACTION_USAGE, "type": "compaction"}]},
        },
    )

    result = await model.summarize([{"role": "user", "content": [{"text": "hi"}]}])

    assert result == SummarizeResult(
        content=[{"summary": {"provider": "anthropic", "signature": None, "text": "the summary"}}],
        usage={
            "inputTokens": 100,
            "outputTokens": 20,
            "totalTokens": 155,
            "cacheReadInputTokens": 30,
            "cacheWriteInputTokens": 5,
        },
    )


_AGENT_METADATA = AgentMetadata(session_id="session")

_BASE_RESULT = SummarizeResult(
    content=[{"summary": {"provider": None, "text": "client-side"}}],
    usage={"inputTokens": 10, "outputTokens": 5, "totalTokens": 15},
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "response",
    [
        pytest.param({"stop_reason": "end_turn", "content": []}, id="no_summary"),
        pytest.param({"stop_reason": "end_turn", "content": [{"type": "text", "text": "x"}]}, id="text_only"),
    ],
)
async def test_summarize_uses_the_base_implementation_without_a_compaction_block(anthropic_client, response):
    model = _compaction_model(anthropic_client)
    _mock_compaction_response(anthropic_client, {**response, "usage": _COMPACTION_USAGE})
    messages = [{"role": "user", "content": [{"text": "hi"}]}]

    with unittest.mock.patch.object(Model, "summarize", return_value=_BASE_RESULT) as base_summarize:
        result = await model.summarize(messages, instructions="keep ids", agent_metadata=_AGENT_METADATA)

    base_summarize.assert_awaited_once_with(
        messages,
        tool_specs=None,
        system_prompt=None,
        system_prompt_content=None,
        instructions="keep ids",
        cancel_signal=None,
        agent_metadata=_AGENT_METADATA,
    )
    assert result == SummarizeResult(
        content=_BASE_RESULT.content,
        usage={
            "inputTokens": 110,
            "outputTokens": 25,
            "totalTokens": 170,
            "cacheReadInputTokens": 30,
            "cacheWriteInputTokens": 5,
        },
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error",
    [
        pytest.param(
            anthropic.BadRequestError(
                "does not support the compaction strategy", response=unittest.mock.Mock(status_code=400), body=None
            ),
            id="rejected",
        ),
        pytest.param(
            anthropic.InternalServerError("overloaded", response=unittest.mock.Mock(status_code=529), body=None),
            id="overloaded",
        ),
        pytest.param(anthropic.APITimeoutError(request=unittest.mock.Mock()), id="timeout"),
        pytest.param(anthropic.APIConnectionError(request=unittest.mock.Mock()), id="connection"),
    ],
)
async def test_summarize_uses_the_base_implementation_when_compaction_fails(anthropic_client, caplog, error):
    model = _compaction_model(anthropic_client)
    anthropic_client.beta.messages.stream.side_effect = error

    with (
        unittest.mock.patch.object(Model, "summarize", return_value=_BASE_RESULT),
        caplog.at_level(logging.WARNING),
    ):
        result = await model.summarize([{"role": "user", "content": [{"text": "hi"}]}])

    assert result == _BASE_RESULT
    assert "compaction request failed | summarizing client-side" in caplog.text


@pytest.mark.asyncio
async def test_summarize_raises_errors_other_than_an_api_error(anthropic_client):
    model = _compaction_model(anthropic_client)
    anthropic_client.beta.messages.stream.side_effect = RuntimeError("overloaded")

    with (
        unittest.mock.patch.object(Model, "summarize") as base_summarize,
        pytest.raises(RuntimeError, match="overloaded"),
    ):
        await model.summarize([{"role": "user", "content": [{"text": "hi"}]}])

    base_summarize.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "config",
    [
        pytest.param({"model_id": "claude-sonnet-4-5"}, id="unlisted"),
        pytest.param(
            {
                "model_id": "claude-sonnet-5-5",
                "model_info": ModelInfo(capabilities=ModelCapabilities(server_side_summary=False)),
            },
            id="turned_off",
        ),
    ],
)
async def test_summarize_without_the_capability_uses_the_base_implementation(anthropic_client, config):
    model = AnthropicModel(max_tokens=1, **config)

    messages = [{"role": "user", "content": [{"text": "hi"}]}]

    base_result = SummarizeResult(content=[{"summary": {"provider": None, "text": "client-side"}}])

    with unittest.mock.patch.object(Model, "summarize", return_value=base_result) as base_summarize:
        result = await model.summarize(
            messages, system_prompt="sys", instructions="keep ids", agent_metadata=_AGENT_METADATA
        )

    assert result is base_result
    base_summarize.assert_awaited_once_with(
        messages,
        tool_specs=None,
        system_prompt="sys",
        system_prompt_content=None,
        instructions="keep ids",
        cancel_signal=None,
        agent_metadata=_AGENT_METADATA,
    )
    anthropic_client.beta.messages.stream.assert_not_called()


def test_format_request_sends_from_last_compaction_block(anthropic_client):
    model = _compaction_model(anthropic_client)
    messages = [
        {"role": "user", "content": [{"text": "first"}]},
        {"role": "assistant", "content": [_stored_compaction("old")]},
        {"role": "user", "content": [{"text": "more"}]},
        {"role": "assistant", "content": [_stored_compaction("new", "s2"), {"text": "after"}]},
        {"role": "user", "content": [{"text": "next"}]},
    ]

    request = model.format_request(messages)

    assert request["messages"] == [
        {
            "role": "assistant",
            "content": [{"type": "compaction", "content": "new", "signature": "s2"}, {"type": "text", "text": "after"}],
        },
        {"role": "user", "content": [{"type": "text", "text": "next"}]},
    ]
    assert request["extra_headers"]["anthropic-beta"] == "compact-2026-09-04"


@pytest.mark.parametrize(
    "model_id",
    [
        "claude-haiku-5-5",
        "claude-sonnet-5-5",
        "claude-opus-5-5",
        "claude-fable-5-1",
        "claude-sonnet-5-5-20260401",
    ],
)
def test_server_side_summary_is_on_by_default_for_listed_models(anthropic_client, model_id):
    assert AnthropicModel(model_id=model_id, max_tokens=1).model_info.capabilities.server_side_summary is True


@pytest.mark.parametrize("model_id", ["claude-sonnet-4-5", "m1"])
def test_server_side_summary_is_unset_for_other_models(anthropic_client, model_id):
    assert AnthropicModel(model_id=model_id, max_tokens=1).model_info.capabilities.server_side_summary is None


def test_format_request_sends_compaction_text_without_capability(model):
    model.update_config(model_info=ModelInfo(capabilities=ModelCapabilities(server_side_summary=False)))
    messages = [
        {"role": "user", "content": [{"text": "first"}]},
        {"role": "assistant", "content": [_stored_compaction("old")]},
    ]

    request = model.format_request(messages)

    assert model.model_info.capabilities.server_side_summary is False

    assert request["messages"][1]["content"] == [{"type": "text", "text": "old"}]
    assert "extra_headers" not in request


@pytest.fixture
def wire():
    """A real client over a fake transport; records the request it receives and answers with a 400."""
    # anthropic 1.0 moved from httpx to httpx2, so the transport comes from whichever the installed SDK uses.
    httpx_module = importlib.import_module("httpx2" if int(anthropic.__version__.split(".")[0]) >= 1 else "httpx")
    recorded = {}

    def handler(request):
        recorded["headers"] = request.headers
        recorded["body"] = json.loads(request.content)
        return httpx_module.Response(
            400, json={"type": "error", "error": {"type": "invalid_request_error", "message": "x"}}
        )

    recorded["client_args"] = {
        "api_key": "test",
        "max_retries": 0,
        "http_client": httpx_module.AsyncClient(transport=httpx_module.MockTransport(handler)),
    }
    return recorded


@pytest.mark.asyncio
async def test_stream_sends_sampling_params_in_request_body(wire, alist, messages):
    model = AnthropicModel(
        client_args={**wire["client_args"], "default_headers": {"anthropic-version": "2023-06-01"}},
        model_id="m1",
        max_tokens=1,
        params={"temperature": 0.2, "top_k": 4, "metadata": {"user_id": "u1"}},
    )

    with pytest.raises(anthropic.BadRequestError):
        await alist(model.stream(messages))

    assert wire["body"]["temperature"] == 0.2
    assert wire["body"]["top_k"] == 4
    assert wire["body"]["metadata"] == {"user_id": "u1"}
    assert wire["headers"]["anthropic-version"] == "2023-06-01"


def test_api_version_reads_the_client_default(wire):
    model = AnthropicModel(client_args=wire["client_args"], model_id="m1", max_tokens=1)

    assert model._api_version() == model.client.default_headers["anthropic-version"]


def test_api_version_prefers_a_user_header_in_any_case(wire):
    client_args = {**wire["client_args"], "default_headers": {"Anthropic-Version": "2023-06-01"}}
    model = AnthropicModel(client_args=client_args, model_id="m1", max_tokens=1)

    assert model._api_version() == "2023-06-01"


@pytest.mark.parametrize("client", [unittest.mock.Mock(), unittest.mock.AsyncMock(), unittest.mock.MagicMock()])
def test_format_request_with_stubbed_client(model, messages, client):
    model.client = client
    model.update_config(params={"temperature": 0.2})

    tru_request = model.format_request(messages)

    assert tru_request["extra_body"] == {"temperature": 0.2}
    assert model._api_version() is None


def _injected(text):
    return {"injected": {"text": text, "source": "test"}}


def _turn_scoped(*texts):
    return {
        "role": "system",
        "content": [{"type": "text", "text": text} for text in texts],
        "clear_at": "next_user_message",
    }


@pytest.mark.parametrize(
    ("model_id", "expected"),
    [
        ("claude-opus-5-5", True),
        ("claude-opus-5-5-20260401", True),
        ("claude-haiku-5-5", False),  # the API takes them, the model rarely uses their text (#6227)
        ("claude-fable-5-1", False),  # the API takes them, the model often ignores their text (#6227)
        ("claude-sonnet-5", False),
        ("claude-sonnet-4-6", False),
    ],
)
def test_model_info_reports_temporary_messages_from_the_shared_model_info(anthropic_client, model_id, expected):
    _ = anthropic_client

    model = AnthropicModel(model_id=model_id, max_tokens=1)

    assert model.model_info.capabilities.temporary_messages is expected


def test_model_info_lets_the_model_info_config_turn_temporary_messages_off(anthropic_client):
    _ = anthropic_client

    model = AnthropicModel(
        model_id="claude-opus-5-5",
        max_tokens=1,
        model_info=ModelInfo(capabilities=ModelCapabilities(temporary_messages=False)),
    )

    assert model.model_info.capabilities.temporary_messages is False


def test_format_request_sends_each_user_message_its_injected_text_as_a_turn_scoped_system_message_after_it(
    anthropic_client,
):
    anthropic_client.default_headers = {"anthropic-beta": "interleaved-thinking-2025-05-14"}
    model = AnthropicModel(model_id="claude-opus-5-5", max_tokens=1, cache_config=CacheConfig(strategy="auto"))
    messages = [
        {"role": "user", "content": [{"text": "first"}, _injected("one")]},
        {"role": "assistant", "content": [{"text": "ok"}]},
        {"role": "user", "content": [{"text": "second"}, _injected("two"), _injected("three")]},
    ]

    request = model.format_request(messages)

    assert request["messages"] == [
        {"role": "user", "content": [{"type": "text", "text": "first"}]},
        _turn_scoped("one"),
        {"role": "assistant", "content": [{"type": "text", "text": "ok"}]},
        {"role": "user", "content": [{"type": "text", "text": "second", "cache_control": {"type": "ephemeral"}}]},
        _turn_scoped("two", "three"),
    ]
    assert request["extra_headers"] == {
        "anthropic-beta": "interleaved-thinking-2025-05-14,mid-conversation-system-clear-at-2026-08-21"
    }


def test_format_request_leaves_out_the_system_message_of_a_user_message_followed_directly_by_another(anthropic_client):
    _ = anthropic_client
    model = AnthropicModel(model_id="claude-opus-5-5", max_tokens=1)
    messages = [
        {"role": "user", "content": [{"text": "first"}, _injected("one")]},
        {"role": "user", "content": [{"text": "second"}, _injected("two")]},
    ]

    request = model.format_request(messages)

    assert request["messages"] == [
        {"role": "user", "content": [{"type": "text", "text": "first"}]},
        {"role": "user", "content": [{"type": "text", "text": "second"}]},
        _turn_scoped("two"),
    ]


def test_format_request_sends_no_injected_text_and_no_beta_to_a_model_without_temporary_messages(anthropic_client):
    _ = anthropic_client
    model = AnthropicModel(model_id="claude-sonnet-4-6", max_tokens=1)
    messages = [{"role": "user", "content": [{"text": "first"}, _injected("one")]}]

    request = model.format_request(messages)

    assert request["messages"] == [{"role": "user", "content": [{"type": "text", "text": "first"}]}]
    assert "extra_headers" not in request


@pytest.mark.asyncio
async def test_count_tokens_leaves_cleared_injected_blocks_out_of_the_token_estimate(anthropic_client):
    _ = anthropic_client
    model = AnthropicModel(model_id="claude-opus-5-5", max_tokens=1)

    def conversation(first):
        return [
            first,
            {"role": "assistant", "content": [{"text": "ok"}]},
            {"role": "user", "content": [{"text": "second"}, _injected("two")]},
        ]

    with_earlier = conversation({"role": "user", "content": [{"text": "first"}, _injected("x" * 400)]})
    without_earlier = conversation({"role": "user", "content": [{"text": "first"}]})

    proxy = ModelProxy(model)
    assert await proxy.count_tokens(with_earlier) == await proxy.count_tokens(without_earlier)


@pytest.mark.asyncio
async def test_count_tokens_counts_the_system_message_natively_with_the_beta(anthropic_client):
    anthropic_client.default_headers = {}
    response = unittest.mock.MagicMock()
    response.input_tokens = 9
    anthropic_client.messages.count_tokens = unittest.mock.AsyncMock(return_value=response)
    model = AnthropicModel(model_id="claude-opus-5-5", max_tokens=1, use_native_token_count=True)
    messages = [{"role": "user", "content": [{"text": "first"}, _injected("one")]}]

    assert await model.count_tokens(messages) == 9
    anthropic_client.messages.count_tokens.assert_awaited_once_with(
        model="claude-opus-5-5",
        messages=[{"role": "user", "content": [{"type": "text", "text": "first"}]}, _turn_scoped("one")],
        tools=[],
        extra_headers={"anthropic-beta": "mid-conversation-system-clear-at-2026-08-21"},
    )


_HI = [{"role": "user", "content": [{"text": "hi"}]}]


@pytest.mark.asyncio
async def test_stream_already_cancelled_sends_no_request(anthropic_client, model, alist):
    signal = threading.Event()
    signal.set()

    assert await alist(model.stream(_HI, cancel_signal=signal)) == []
    anthropic_client.messages.stream.assert_not_called()


@pytest.mark.asyncio
async def test_stream_cancel_while_opening_ends_without_events(anthropic_client, model):
    started = asyncio.Event()

    class _Manager:
        async def __aenter__(self):
            started.set()
            await asyncio.Event().wait()
            raise AssertionError("the request should have been cancelled")

        async def __aexit__(self, *_args):
            raise AssertionError("enter did not complete")

    anthropic_client.messages.stream.return_value = _Manager()
    signal = threading.Event()

    async def collect():
        return [event async for event in model.stream(_HI, cancel_signal=signal)]

    pending = asyncio.create_task(collect())
    await started.wait()
    signal.set()

    assert await asyncio.wait_for(pending, 1) == []


@pytest.mark.asyncio
async def test_stream_cancel_between_events_closes_the_response(anthropic_client, model):
    first = unittest.mock.Mock(type="message_start", model_dump=lambda: {"type": "message_start"})
    exited = False

    class _Stream:
        def __init__(self):
            self._sent = False

        def __aiter__(self):
            return self

        async def __anext__(self):
            if not self._sent:
                self._sent = True
                return first
            await asyncio.Event().wait()
            raise AssertionError("the read should have been cancelled")

        async def get_final_message(self):
            raise AssertionError("the stream should have stopped")

    class _Manager:
        async def __aenter__(self):
            return _Stream()

        async def __aexit__(self, *_args):
            nonlocal exited
            exited = True

    anthropic_client.messages.stream.return_value = _Manager()
    signal = threading.Event()
    generator = model.stream(_HI, cancel_signal=signal)
    event = await generator.__anext__()
    assert "messageStart" in event

    pending = asyncio.create_task(generator.__anext__())
    await asyncio.sleep(0)
    signal.set()
    with pytest.raises(StopAsyncIteration):
        await asyncio.wait_for(pending, 1)
    assert exited


@pytest.mark.asyncio
async def test_stream_cancel_is_reported_as_cancelled(anthropic_client, model, alist):
    started = asyncio.Event()

    class _Manager:
        async def __aenter__(self):
            started.set()
            await asyncio.Event().wait()

        async def __aexit__(self, *_args):
            return None

    anthropic_client.messages.stream.return_value = _Manager()
    signal = threading.Event()

    async def collect():
        return await alist(process_stream(model.stream(_HI, cancel_signal=signal), cancel_signal=signal))

    pending = asyncio.create_task(collect())
    await started.wait()
    signal.set()
    events = await asyncio.wait_for(pending, 1)

    assert events == [
        {
            "stop": (
                "cancelled",
                {"role": "assistant", "content": [{"text": "Cancelled by user"}]},
                {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0},
                {"latencyMs": 0, "timeToFirstByteMs": 0},
            )
        }
    ]


@pytest.mark.asyncio
async def test_summarize_already_cancelled_sends_no_compaction_request(anthropic_client, caplog):
    caplog.set_level(logging.WARNING, logger="strands.models.anthropic")
    model = _compaction_model(anthropic_client)
    signal = threading.Event()
    signal.set()

    result = await model.summarize(_HI, cancel_signal=signal)

    assert result.content == []
    assert "compaction request failed" not in caplog.text
    anthropic_client.beta.messages.stream.assert_not_called()


@pytest.mark.asyncio
async def test_summarize_cancel_during_compaction_is_not_a_failure(anthropic_client, caplog):
    caplog.set_level(logging.WARNING, logger="strands.models.anthropic")
    model = _compaction_model(anthropic_client)
    started = asyncio.Event()

    class _Manager:
        async def __aenter__(self):
            started.set()
            await asyncio.Event().wait()

        async def __aexit__(self, *_args):
            return None

    anthropic_client.beta.messages.stream.return_value = _Manager()
    signal = threading.Event()
    pending = asyncio.create_task(model.summarize(_HI, cancel_signal=signal))
    await started.wait()
    signal.set()
    result = await asyncio.wait_for(pending, 1)

    assert result.content == []
    assert "compaction request failed" not in caplog.text


@pytest.mark.parametrize(
    ("model_id", "expected"),
    [
        ("claude-haiku-4-5-20251001", "native"),
        ("claude-opus-5-5", "native"),
        ("claude-opus-4-1", "stubs"),
        ("claude-3-5-haiku-20241022", "stubs"),
    ],
)
def test_model_info_reports_deferred_tools_from_the_shared_model_info(anthropic_client, model_id, expected):
    _ = anthropic_client

    model = AnthropicModel(model_id=model_id, max_tokens=1)

    assert model.model_info.capabilities.deferred_tool_loading == expected


class TestDeferredTools:
    shell = {"name": "shell", "description": "Run a command", "inputSchema": {"json": {"type": "object"}}}
    read = {"name": "read", "description": "Read a file", "inputSchema": {"json": {"type": "object"}}}
    shell_text = 'shell parameters: {"type":"object"}'

    @pytest.fixture
    def model(self, anthropic_client):
        _ = anthropic_client
        return AnthropicModel(model_id="claude-sonnet-4-6", max_tokens=1)

    @pytest.fixture
    def tool_specs(self):
        return [
            {"description": "tool one", "name": "t1", "inputSchema": {"json": {"type": "object"}}},
            {"description": "tool two", "name": "t2", "inputSchema": {"json": {"type": "object"}}},
        ]

    def _sent_tool_result(self, model, content, deferred_tools=frozenset({"shell"})):
        messages = [
            {"role": "user", "content": [{"toolResult": {"toolUseId": "t1", "status": "success", "content": content}}]}
        ]
        request = model.format_request(messages, [self.shell, self.read], deferred_tools=deferred_tools)
        return request["messages"][0]["content"][0]

    @staticmethod
    def _tool_result(content):
        return {"type": "tool_result", "tool_use_id": "t1", "content": content, "is_error": False}

    def test_sends_references_to_tools_the_request_defers_as_tool_reference_blocks(self, model):
        assert self._sent_tool_result(model, [{"toolReference": {"name": "shell"}}]) == self._tool_result(
            [{"type": "tool_reference", "tool_name": "shell"}]
        )

    def test_sends_a_reference_as_text_when_the_request_does_not_defer_the_tool_as_in_a_server_side_summary(
        self, model
    ):
        assert self._sent_tool_result(model, [{"toolReference": {"name": "shell"}}], frozenset()) == self._tool_result(
            [{"type": "text", "text": self.shell_text}]
        )

    @pytest.mark.parametrize(
        ("other", "sent"),
        [
            ({"text": "note"}, {"type": "text", "text": "note"}),
            ({"toolReference": {"name": "read"}}, {"type": "text", "text": 'read parameters: {"type":"object"}'}),
        ],
        ids=["other content", "a reference to a tool the request does not defer"],
    )
    def test_sends_every_reference_in_a_result_as_text_when_the_result_also_holds(self, model, other, sent):
        assert self._sent_tool_result(model, [{"toolReference": {"name": "shell"}}, other]) == self._tool_result(
            [{"type": "text", "text": self.shell_text}, sent]
        )

    @pytest.mark.asyncio
    async def test_sends_deferred_tools_with_defer_loading_and_caches_the_last_non_deferred_tool(
        self, anthropic_client, model, messages, tool_specs, alist
    ):
        model.update_config(cache_config=CacheConfig(strategy="auto", messages_ttl=False))
        specs = [*tool_specs, {"name": "t3", "description": "tool three", "inputSchema": {"json": {"type": "object"}}}]
        anthropic_client.messages.stream.return_value = generate_mock_stream_context(
            [], final_message=unittest.mock.Mock(usage=unittest.mock.Mock(model_dump=lambda: {}))
        )

        await alist(model.stream(messages, specs, deferred_tools=frozenset({"t1", "t3"})))

        assert anthropic_client.messages.stream.call_args.kwargs["tools"] == [
            {"name": "t1", "description": "tool one", "input_schema": {"type": "object"}, "defer_loading": True},
            {
                "name": "t2",
                "description": "tool two",
                "input_schema": {"type": "object"},
                "cache_control": {"type": "ephemeral"},
            },
            {"name": "t3", "description": "tool three", "input_schema": {"type": "object"}, "defer_loading": True},
        ]

    def test_lists_the_deferred_tools_in_the_load_tools_description_since_the_api_hides_them(
        self, model, messages, tool_specs
    ):
        loader = {"name": "load_tools", "description": "Load tools.", "inputSchema": {"json": {"type": "object"}}}

        request = model.format_request(messages, [loader, *tool_specs], deferred_tools=frozenset({"t1"}))

        assert request["tools"][0]["description"] == "Load tools.\n\nTools you can load:\n- t1: tool one"

    @pytest.mark.parametrize(
        "config",
        [
            {"model_id": "claude-opus-4-1"},
            {
                "model_id": "claude-opus-5-5",
                "model_info": ModelInfo(capabilities=ModelCapabilities(deferred_tool_loading="unsupported")),
            },
        ],
    )
    def test_omits_defer_loading_on_a_model_without_native_deferred_tools(self, model, messages, tool_specs, config):
        model.update_config(**config)

        request = model.format_request(messages, tool_specs[:1], deferred_tools=frozenset({"t1"}))

        assert request["tools"] == [{"name": "t1", "description": "tool one", "input_schema": {"type": "object"}}]

    def test_omits_defer_loading_on_a_tool_the_call_does_not_defer(self, model, messages, tool_specs):
        request = model.format_request(messages, tool_specs[:1], deferred_tools=frozenset({"t2"}))

        assert request["tools"] == [{"name": "t1", "description": "tool one", "input_schema": {"type": "object"}}]

    def test_adds_no_tools_breakpoint_when_every_tool_is_deferred(self, model, messages, tool_specs):
        model.update_config(cache_config=CacheConfig(strategy="auto", messages_ttl=False))

        request = model.format_request(messages, tool_specs, deferred_tools=frozenset({"t1", "t2"}))

        assert TestPromptCaching._breakpoints(request) == []


class _Block(pydantic.BaseModel):
    """A content block of any shape, as the anthropic SDK parses one it may not know."""

    model_config = pydantic.ConfigDict(extra="allow")


class TestToolSearch:
    search_tools = {"name": "search_tools", "description": "Load tools.", "inputSchema": {"json": {"type": "object"}}}
    weather = {"name": "get_weather", "description": "Get the weather.", "inputSchema": {"json": {"type": "object"}}}
    forecast = {"name": "get_forecast", "description": "Get a forecast.", "inputSchema": {"json": {"type": "object"}}}
    tool_specs = [search_tools, weather, forecast]
    bm25 = {"type": "tool_search_tool_bm25_20251119", "name": "tool_search_tool_bm25"}
    call = {
        "type": "server_tool_use",
        "id": "srvtoolu_1",
        "name": "tool_search_tool_bm25",
        "input": {"query": "weather"},
    }
    result = {
        "type": "tool_search_tool_result",
        "tool_use_id": "srvtoolu_1",
        "content": {
            "type": "tool_search_tool_search_result",
            "tool_references": [{"type": "tool_reference", "tool_name": "get_weather"}],
        },
    }

    @pytest.fixture
    def model(self, anthropic_client):
        _ = anthropic_client
        return AnthropicModel(model_id="claude-sonnet-4-6", max_tokens=1)

    @staticmethod
    def user(text: str) -> dict:
        return {"role": "user", "content": [{"text": text}]}

    @staticmethod
    def server_tool(data: dict, loaded_tools: list[str] | None = None, provider: str = "anthropic") -> dict:
        provider_data = {"provider": provider, "modelId": "claude-sonnet-4-6", "data": data}
        return {"serverTool": {"loadedTools": loaded_tools or [], "providerData": provider_data}}

    def request(self, model, messages=None, **options):
        kwargs = {"deferred_tools": frozenset({"get_weather", "get_forecast"}), "tool_search": "auto", **options}
        tool_specs = kwargs.pop("tool_specs", self.tool_specs)
        return model.format_request(messages or [self.user("Hi")], tool_specs, **kwargs)

    @staticmethod
    def names(request: dict) -> list[str]:
        return [tool["name"] for tool in request["tools"]]

    async def aggregated(
        self, model, anthropic_client, alist, agenerator, blocks: list[tuple[dict, list[str]]]
    ) -> list[dict]:
        """The content of the message a stream of these blocks, each with its input deltas, aggregates to."""

        def event(payload, **attrs):
            return unittest.mock.Mock(model_dump=lambda: payload, **attrs)

        events = [event({"type": "message_start"}, type="message_start")]
        for index, (block, partials) in enumerate(blocks):
            content_block = _Block(**block)
            events.append(
                event(
                    {"type": "content_block_start", "index": index, "content_block": block},
                    type="content_block_start",
                    index=index,
                    content_block=content_block,
                )
            )
            for partial in partials:
                delta = {"type": "input_json_delta", "partial_json": partial}
                events.append(
                    event(
                        {"type": "content_block_delta", "index": index, "delta": delta},
                        type="content_block_delta",
                        index=index,
                        delta=types.SimpleNamespace(**delta),
                    )
                )
            events.append(event({"type": "content_block_stop", "index": index}, type="content_block_stop", index=index))
        events.append(unittest.mock.Mock(type="message_stop", message=types.SimpleNamespace(stop_reason="tool_use")))
        anthropic_client.messages.stream.return_value = generate_mock_stream_context(
            events, final_message=mock_final_message()
        )

        chunks = await alist(model.stream([self.user("Hi")], self.tool_specs))
        stream_events = await alist(process_stream(agenerator(chunks)))
        return stream_events[-1]["stop"][1]["content"]

    def test_sends_the_providers_tool_search_in_place_of_search_tools_and_lists_the_deferred_tools_after_the_system_prompt_cache_point(  # noqa: E501
        self, model
    ):
        model.update_config(cache_config=CacheConfig(strategy="auto", messages_ttl=False, tools_ttl=False))

        request = self.request(model, system_prompt="Be brief.")

        assert request["tools"] == [
            {
                "name": "get_weather",
                "description": "Get the weather.",
                "input_schema": {"type": "object"},
                "defer_loading": True,
            },
            {
                "name": "get_forecast",
                "description": "Get a forecast.",
                "input_schema": {"type": "object"},
                "defer_loading": True,
            },
            self.bm25,
        ]
        assert request["system"] == [
            {"type": "text", "text": "Be brief.", "cache_control": {"type": "ephemeral"}},
            {
                "type": "text",
                "text": "Tools you can search for and load:\n"
                "- get_weather: Get the weather.\n- get_forecast: Get a forecast.",
            },
        ]

    def test_sends_the_listing_as_the_system_prompt_when_the_call_has_none(self, model):
        assert self.request(model)["system"] == (
            "Tools you can search for and load:\n- get_weather: Get the weather.\n- get_forecast: Get a forecast."
        )

    def test_caches_on_a_copy_of_the_providers_tool_search_so_a_later_request_without_caching_sends_it_bare(
        self, model
    ):
        model.update_config(cache_config=CacheConfig(strategy="auto", tools_ttl=True))
        assert self.request(model)["tools"][-1] == {**self.bm25, "cache_control": {"type": "ephemeral"}}

        model.update_config(cache_config=CacheConfig(strategy="auto", tools_ttl=False))
        assert self.request(model)["tools"][-1] == self.bm25

    def test_leaves_the_providers_tool_search_out_of_a_forced_turn_without_a_warning(self, model, caplog):
        caplog.set_level(logging.WARNING, logger="strands.models.anthropic")

        request = self.request(model, tool_choice={"any": {}})

        assert self.names(request) == ["get_weather", "get_forecast"]
        assert caplog.records == []

    def test_keeps_a_tool_search_the_caller_configured_and_adds_no_other(self, model):
        regex = {"type": "tool_search_tool_regex_20251119", "name": "tool_search_tool_regex"}
        model.update_config(anthropic_tools=[regex])

        assert self.names(self.request(model)) == ["get_weather", "get_forecast", "tool_search_tool_regex"]

    def test_lists_the_deferred_tools_in_the_search_tools_description_within_1_percent_of_the_context_window(
        self, model
    ):
        model.update_config(model_info=ModelInfo(limits=ModelLimits(context_window=1_000)))

        request = self.request(model, tool_search="client")

        assert request["tools"][0]["description"] == "Load tools.\n\nTools you can load:\nget_weather, get_forecast"

    @pytest.mark.parametrize(
        "options",
        [{"tool_search": "client"}, {"deferred_tools": frozenset()}],
        ids=["with tool_search client", "on a call that defers nothing"],
    )
    def test_sends_search_tools_and_no_providers_tool_search(self, model, options):
        request = self.request(model, system_prompt="Be brief.", **options)

        assert self.names(request) == ["search_tools", "get_weather", "get_forecast"]
        assert request["system"] == "Be brief."

    @pytest.mark.asyncio
    async def test_keeps_each_tool_search_block_whole_and_names_the_tools_its_result_loaded(
        self, model, anthropic_client, alist, agenerator
    ):
        tool_use = {"type": "tool_use", "id": "toolu_1", "name": "get_weather", "input": {}}

        content = await self.aggregated(
            model,
            anthropic_client,
            alist,
            agenerator,
            [
                ({**self.call, "input": {}}, ['{"query":', '"weather"}']),
                (self.result, []),
                (tool_use, ['{"city":"Paris"}']),
            ],
        )

        assert content == [
            self.server_tool(self.call),
            self.server_tool(self.result, ["get_weather"]),
            {"toolUse": {"toolUseId": "toolu_1", "name": "get_weather", "input": {"city": "Paris"}}},
        ]

    @pytest.mark.parametrize(
        ("result_content", "loaded_tools", "warned"),
        [
            (
                {
                    "type": "tool_search_tool_search_result",
                    "tool_references": [
                        {"type": "tool_reference", "tool_name": name} for name in ["get_weather", "get_forecast"]
                    ],
                },
                ["get_weather", "get_forecast"],
                0,
            ),
            ({"type": "tool_search_tool_search_result", "tool_references": []}, [], 0),
            ({"type": "tool_search_tool_future_result"}, [], 1),
        ],
        ids=[
            "every tool its references name",
            "none for a search that matched nothing",
            "none with a warning for a result shape it can not read",
        ],
    )
    @pytest.mark.asyncio
    async def test_names_as_loaded(
        self, model, anthropic_client, alist, agenerator, result_content, loaded_tools, warned
    ):
        result = {"type": "tool_search_tool_result", "tool_use_id": "srvtoolu_1", "content": result_content}

        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            content = await self.aggregated(model, anthropic_client, alist, agenerator, [(result, [])])

        assert content == [self.server_tool(result, loaded_tools)]
        assert len([warning for warning in caught if "tool search result" in str(warning.message)]) == warned

    @pytest.mark.asyncio
    async def test_names_no_loaded_tools_for_a_failed_search(self, model, anthropic_client, alist, agenerator):
        failed = {
            "type": "tool_search_tool_result",
            "tool_use_id": "srvtoolu_1",
            "content": {"type": "tool_search_tool_result_error", "error_code": "unavailable"},
        }

        assert await self.aggregated(model, anthropic_client, alist, agenerator, [(failed, [])]) == [
            self.server_tool(failed)
        ]

    def test_sends_its_own_server_tool_blocks_back_as_they_came_leaves_out_another_providers_and_drops_a_reference_to_a_tool_the_request_doesnt_list(  # noqa: E501
        self, model
    ):
        references = [
            {"type": "tool_reference", "tool_name": "get_weather"},
            {"type": "tool_reference", "tool_name": "removed_tool"},
        ]
        result = {**self.result, "content": {"type": "tool_search_tool_search_result", "tool_references": references}}
        assistant = {
            "role": "assistant",
            "content": [
                self.server_tool(self.call),
                self.server_tool(result, ["get_weather", "removed_tool"]),
                self.server_tool({"type": "tool_search_call"}, provider="openai_responses"),
                {"text": "Done."},
            ],
        }

        request = self.request(model, [self.user("Hi"), assistant, self.user("Thanks")])

        assert request["messages"][1]["content"] == [
            self.call,
            {**result, "content": {**result["content"], "tool_references": [references[0]]}},
            {"type": "text", "text": "Done."},
        ]

    def test_drops_a_nameless_reference_from_a_result_that_loaded_a_tool_the_request_doesnt_list(self, model):
        references = [{"type": "tool_reference"}, {"type": "tool_reference", "tool_name": "removed_tool"}]
        result = {**self.result, "content": {"type": "tool_search_tool_search_result", "tool_references": references}}
        assistant = {
            "role": "assistant",
            "content": [self.server_tool(self.call), self.server_tool(result, ["removed_tool"])],
        }

        request = self.request(model, [self.user("Hi"), assistant, self.user("Thanks")])

        assert request["messages"][1]["content"] == [
            self.call,
            {**result, "content": {**result["content"], "tool_references": []}},
        ]

    def history(self) -> list[dict]:
        return [
            self.user("Hi"),
            {
                "role": "assistant",
                "content": [
                    self.server_tool(self.call),
                    self.server_tool(self.result, ["get_weather"]),
                    {"text": "Found it."},
                ],
            },
            self.user("Answer now."),
        ]

    def test_with_its_tool_search_in_the_history_replays_it_on_a_forced_turn_which_sends_no_tool_search(self, model):
        request = self.request(model, self.history(), tool_choice={"any": {}})

        assert self.names(request) == ["get_weather", "get_forecast"]
        assert request["messages"][1]["content"] == [self.call, self.result, {"type": "text", "text": "Found it."}]

    def test_with_its_tool_search_in_the_history_leaves_it_out_for_a_model_without_tool_search(self, model):
        model.update_config(model_info=ModelInfo(capabilities=ModelCapabilities(deferred_tool_loading="stubs")))

        request = model.format_request(self.history(), self.tool_specs)

        assert request["messages"][1]["content"] == [{"type": "text", "text": "Found it."}]

    @pytest.mark.asyncio
    async def test_counts_natively_with_its_tool_search_in_the_history_as_the_loads_in_text(self, anthropic_client):
        response = unittest.mock.MagicMock(input_tokens=7)
        anthropic_client.messages.count_tokens = unittest.mock.AsyncMock(return_value=response)
        model = AnthropicModel(model_id="claude-sonnet-4-6", max_tokens=1, use_native_token_count=True)
        deferred = frozenset({"get_weather", "get_forecast"})
        city = {"type": "object", "properties": {"city": {"type": "string"}}}
        weather = {**self.weather, "inputSchema": {"json": city}}

        count = await ModelProxy(model).count_tokens(
            self.history(), [self.search_tools, weather, self.forecast], deferred_tools=deferred, tool_search="auto"
        )

        assert count == 7
        request = anthropic_client.messages.count_tokens.call_args.kwargs
        assert request["messages"][1]["content"] == [
            {
                "type": "text",
                "text": 'get_weather parameters: {"type":"object","properties":{"city":{"type":"string"}}}',
            },
            {"type": "text", "text": "Found it."},
        ]
        assert request["tools"] == [
            {"name": "search_tools", "description": "Load tools.", "input_schema": {"type": "object"}},
            {"name": "get_weather", "description": "Get the weather.", "input_schema": city},
            {"name": "get_forecast", "description": "Get a forecast.", "input_schema": {"type": "object"}},
        ]
