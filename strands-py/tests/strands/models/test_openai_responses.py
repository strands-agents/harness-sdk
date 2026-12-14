import copy
import logging
import os
import unittest.mock
from types import SimpleNamespace

import httpx
import openai
import pydantic
import pytest
from openai.types.responses import Response, ResponseErrorEvent, ResponseFailedEvent, ResponseReasoningItem
from openai.types.responses.response_error import ResponseError

import strands
from strands.agent import AgentMetadata
from strands.models import CacheConfig, ModelCapabilities, ModelInfo
from strands.models.openai_responses import _MAX_MEDIA_SIZE_BYTES, OpenAIResponsesModel
from strands.types.exceptions import ContextWindowOverflowException, ModelThrottledException


@pytest.fixture
def openai_client():
    with unittest.mock.patch.object(strands.models.openai_responses.openai, "AsyncOpenAI") as mock_client_cls:
        mock_client = unittest.mock.AsyncMock()
        mock_client_cls.return_value.__aenter__.return_value = mock_client
        yield mock_client


@pytest.fixture
def model_id():
    return "gpt-4o"


@pytest.fixture
def model(openai_client, model_id):
    _ = openai_client
    return OpenAIResponsesModel(model_id=model_id, params={"max_output_tokens": 100})


@pytest.fixture
def tool_specs():
    return [
        {
            "name": "test_tool",
            "description": "A test tool",
            "inputSchema": {
                "json": {
                    "type": "object",
                    "properties": {
                        "input": {"type": "string"},
                    },
                    "required": ["input"],
                },
            },
        },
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


def test__init__(model_id):
    model = OpenAIResponsesModel(model_id=model_id, params={"max_output_tokens": 100})

    tru_config = model.get_config()
    exp_config = {"model_id": "gpt-4o", "params": {"max_output_tokens": 100}, "context_window_limit": 128_000}

    assert tru_config == exp_config


def test__init__auto_populates_context_window_limit():
    model = OpenAIResponsesModel(model_id="gpt-4o")

    assert model.get_config().get("context_window_limit") == 128_000


def test__init__explicit_context_window_limit_not_overridden():
    model = OpenAIResponsesModel(model_id="gpt-4o", context_window_limit=50_000)

    assert model.get_config().get("context_window_limit") == 50_000


def test__init__unknown_model_no_context_window_limit():
    model = OpenAIResponsesModel(model_id="unknown-model")

    assert model.get_config().get("context_window_limit") is None


def test_update_config(model, model_id):
    model.update_config(model_id=model_id)

    tru_model_id = model.get_config().get("model_id")
    exp_model_id = model_id

    assert tru_model_id == exp_model_id


@pytest.mark.parametrize(
    "content, exp_result",
    [
        # Document content goes in file_data with a filename, never file_url (#3572)
        (
            {
                "document": {
                    "format": "pdf",
                    "name": "test doc",
                    "source": {"bytes": b"document"},
                },
            },
            {
                "type": "input_file",
                "filename": "test doc.pdf",
                "file_data": "data:application/pdf;base64,ZG9jdW1lbnQ=",
            },
        ),
        # A name that already ends with the format keeps a single extension
        (
            {
                "document": {
                    "format": "pdf",
                    "name": "test doc.pdf",
                    "source": {"bytes": b"document"},
                },
            },
            {
                "type": "input_file",
                "filename": "test doc.pdf",
                "file_data": "data:application/pdf;base64,ZG9jdW1lbnQ=",
            },
        ),
        # Document without the optional name falls back to a default filename
        (
            {
                "document": {
                    "format": "pdf",
                    "source": {"bytes": b"document"},
                },
            },
            {
                "type": "input_file",
                "filename": "document.pdf",
                "file_data": "data:application/pdf;base64,ZG9jdW1lbnQ=",
            },
        ),
        # Image
        (
            {
                "image": {
                    "format": "jpg",
                    "source": {"bytes": b"image"},
                },
            },
            {
                "type": "input_image",
                "image_url": "data:image/jpeg;base64,aW1hZ2U=",
            },
        ),
        # Image with detail
        (
            {
                "image": {
                    "format": "jpg",
                    "source": {"bytes": b"image"},
                    "detail": "low",
                },
            },
            {
                "type": "input_image",
                "image_url": "data:image/jpeg;base64,aW1hZ2U=",
                "detail": "low",
            },
        ),
        # Image with null detail
        (
            {
                "image": {
                    "format": "jpg",
                    "source": {"bytes": b"image"},
                    "detail": None,
                },
            },
            {
                "type": "input_image",
                "image_url": "data:image/jpeg;base64,aW1hZ2U=",
            },
        ),
        # Text
        (
            {"text": "hello"},
            {"type": "input_text", "text": "hello"},
        ),
    ],
)
def test_format_request_message_content(content, exp_result):
    tru_result = OpenAIResponsesModel._format_request_message_content(content)
    assert tru_result == exp_result


def test_format_request_message_content_unsupported_type():
    content = {"unsupported": {}}

    with pytest.raises(TypeError, match="content_type=<unsupported> | unsupported type"):
        OpenAIResponsesModel._format_request_message_content(content)


@pytest.mark.parametrize(
    "name, document_format, exp_filename",
    [
        ("report", "pdf", "report.pdf"),
        ("report.pdf", "pdf", "report.pdf"),
        ("REPORT.PDF", "pdf", "REPORT.PDF"),
        ("notes.v2", "txt", "notes.v2.txt"),
        ("report.pdf", "txt", "report.pdf"),
        ("chart.png", "pdf", "chart.png.pdf"),
        ("deck.pptx", "txt", "deck.pptx"),
        ("script.py", "x-python", "script.py"),
        ("notes.odt", "vnd.oasis.opendocument.text", "notes.odt"),
        ("script", "x-python", "script.x-python"),
    ],
)
def test_format_request_message_content_document_filename(name, document_format, exp_filename):
    content = {"document": {"format": document_format, "name": name, "source": {"bytes": b"\x01\x02\x03"}}}

    tru_result = OpenAIResponsesModel._format_request_message_content(content)

    assert tru_result["filename"] == exp_filename


def test_format_request_message_tool_call_preserves_non_ascii():
    tool_use = {
        "input": {"query": "東京"},
        "name": "search",
        "toolUseId": "c1",
    }

    tru_result = OpenAIResponsesModel._format_request_message_tool_call(tool_use)
    exp_result = {
        "type": "function_call",
        "call_id": "c1",
        "name": "search",
        "arguments": '{"query": "東京"}',
    }
    assert tru_result == exp_result


def test_format_request_tool_message_preserves_non_ascii():
    tool_result = {
        "content": [{"json": {"city": "東京"}}],
        "status": "success",
        "toolUseId": "c1",
    }

    tru_result = OpenAIResponsesModel._format_request_tool_message(tool_result)
    exp_result = {
        "type": "function_call_output",
        "call_id": "c1",
        "output": '{"city": "東京"}',
    }
    assert tru_result == exp_result


def test_format_request_message_tool_call():
    tool_use = {
        "input": {"expression": "2+2"},
        "name": "calculator",
        "toolUseId": "c1",
    }

    tru_result = OpenAIResponsesModel._format_request_message_tool_call(tool_use)
    exp_result = {
        "type": "function_call",
        "call_id": "c1",
        "name": "calculator",
        "arguments": '{"expression": "2+2"}',
    }
    assert tru_result == exp_result


def test_format_request_tool_message():
    tool_result = {
        "content": [{"text": "4"}, {"json": ["4"]}],
        "status": "success",
        "toolUseId": "c1",
    }

    tru_result = OpenAIResponsesModel._format_request_tool_message(tool_result)
    exp_result = {
        "type": "function_call_output",
        "call_id": "c1",
        "output": '4\n["4"]',
    }
    assert tru_result == exp_result


def test_format_request_tool_message_with_image():
    """Test that tool results with images return an array output."""
    tool_result = {
        "content": [
            {"text": "Here is the image:"},
            {"image": {"format": "png", "source": {"bytes": b"fake_image_data"}}},
        ],
        "status": "success",
        "toolUseId": "c2",
    }

    tru_result = OpenAIResponsesModel._format_request_tool_message(tool_result)

    assert tru_result["type"] == "function_call_output"
    assert tru_result["call_id"] == "c2"
    # When images are present, output should be an array
    assert isinstance(tru_result["output"], list)
    assert len(tru_result["output"]) == 2
    assert tru_result["output"][0]["type"] == "input_text"
    assert tru_result["output"][0]["text"] == "Here is the image:"
    assert tru_result["output"][1]["type"] == "input_image"
    assert "image_url" in tru_result["output"][1]


@pytest.mark.parametrize(
    "image, exp_image_part",
    [
        (
            {"format": "png", "source": {"bytes": b"image"}},
            {"type": "input_image", "image_url": "data:image/png;base64,aW1hZ2U="},
        ),
        (
            {"format": "png", "source": {"bytes": b"image"}, "detail": "high"},
            {"type": "input_image", "image_url": "data:image/png;base64,aW1hZ2U=", "detail": "high"},
        ),
    ],
)
def test_format_request_tool_message_with_image_detail(image, exp_image_part):
    tool_result = {"content": [{"image": image}], "status": "success", "toolUseId": "c2"}

    tru_result = OpenAIResponsesModel._format_request_tool_message(tool_result)
    exp_result = {"type": "function_call_output", "call_id": "c2", "output": [exp_image_part]}
    assert tru_result == exp_result


def test_format_request_tool_message_with_document():
    """Test that tool results with documents return an array output.

    Document content must be sent as ``file_data`` + ``filename``, not ``file_url`` —
    Azure OpenAI treats ``file_url`` as a URL to download and rejects a data URI.
    A document without the optional ``name`` falls back to a default filename.
    See: https://github.com/strands-agents/harness-sdk/issues/3572
    """
    tool_result = {
        "content": [
            {"document": {"format": "pdf", "name": "test.pdf", "source": {"bytes": b"fake_pdf_data"}}},
            {"document": {"format": "pdf", "source": {"bytes": b"fake_pdf_data"}}},
        ],
        "status": "success",
        "toolUseId": "c3",
    }

    tru_result = OpenAIResponsesModel._format_request_tool_message(tool_result)

    assert tru_result["type"] == "function_call_output"
    assert tru_result["call_id"] == "c3"
    # When documents are present, output should be an array
    assert isinstance(tru_result["output"], list)
    assert len(tru_result["output"]) == 2
    assert tru_result["output"][0]["type"] == "input_file"
    assert tru_result["output"][0]["filename"] == "test.pdf"
    assert "file_data" in tru_result["output"][0]
    assert "file_url" not in tru_result["output"][0]
    assert tru_result["output"][1]["filename"] == "document.pdf"


def test_format_request_tool_message_appends_format_extension_to_bare_document_name():
    tool_result = {
        "content": [{"document": {"format": "pdf", "name": "report", "source": {"bytes": b"\x01"}}}],
        "status": "success",
        "toolUseId": "doc_tool",
    }

    tru_result = OpenAIResponsesModel._format_request_tool_message(tool_result)

    assert tru_result["output"] == [
        {"type": "input_file", "filename": "report.pdf", "file_data": "data:application/pdf;base64,AQ=="}
    ]


def test_format_request_tool_message_skips_location_source_document(caplog):
    tool_result = {
        "content": [
            {"text": "see attached"},
            {
                "document": {
                    "format": "pdf",
                    "name": "report",
                    "source": {"location": {"type": "s3", "s3Location": {"uri": "s3://bucket/report.pdf"}}},
                },
            },
        ],
        "status": "success",
        "toolUseId": "c4",
    }

    with caplog.at_level(logging.WARNING, logger="strands.models.openai_responses"):
        tru_result = OpenAIResponsesModel._format_request_tool_message(tool_result)

    assert tru_result["call_id"] == "c4"
    assert tru_result["output"] == "see attached"
    assert "count=<1> | Location sources are not supported by OpenAI Responses" in caplog.text


def test_format_request_logs_skipped_tool_result_blocks_once_per_request(model, caplog):
    caplog.set_level(logging.WARNING, logger="strands.models.openai_responses")
    s3_document = {
        "document": {
            "format": "pdf",
            "name": "report",
            "source": {"location": {"type": "s3", "s3Location": {"uri": "s3://bucket/report.pdf"}}},
        },
    }
    messages = []
    for turn in range(3):
        tool_use_id = f"t{turn}"
        messages.append(
            {"role": "assistant", "content": [{"toolUse": {"toolUseId": tool_use_id, "name": "fetch", "input": {}}}]}
        )
        messages.append(
            {
                "role": "user",
                "content": [
                    {
                        "toolResult": {
                            "toolUseId": tool_use_id,
                            "status": "success",
                            "content": [{"text": "ok"}, s3_document],
                        }
                    }
                ],
            }
        )

    request = model._format_request(messages)

    tru_outputs = [item["output"] for item in request["input"] if item.get("type") == "function_call_output"]
    assert tru_outputs == ["ok", "ok", "ok"]
    messages_logged = [record.getMessage() for record in caplog.records]
    assert len(messages_logged) == 1
    assert "count=<3> | Location sources are not supported by OpenAI Responses" in messages_logged[0]


def test_format_request_messages(system_prompt):
    messages = [
        {
            "content": [],
            "role": "user",
        },
        {
            "content": [{"text": "hello"}],
            "role": "user",
        },
        {
            "content": [
                {"text": "call tool"},
                {
                    "toolUse": {
                        "input": {"expression": "2+2"},
                        "name": "calculator",
                        "toolUseId": "c1",
                    },
                },
            ],
            "role": "assistant",
        },
        {
            "content": [{"toolResult": {"toolUseId": "c1", "status": "success", "content": [{"text": "4"}]}}],
            "role": "user",
        },
    ]

    tru_result = OpenAIResponsesModel._format_request_messages(messages)
    exp_result = [
        {
            "role": "user",
            "content": [{"type": "input_text", "text": "hello"}],
        },
        {
            "role": "assistant",
            "content": "call tool",
        },
        {
            "type": "function_call",
            "call_id": "c1",
            "name": "calculator",
            "arguments": '{"expression": "2+2"}',
        },
        {
            "type": "function_call_output",
            "call_id": "c1",
            "output": "4",
        },
    ]
    assert tru_result == exp_result


def test_format_request_messages_puts_tool_outputs_before_user_text():
    messages = [
        {"role": "assistant", "content": [{"toolUse": {"toolUseId": "c1", "name": "lookup", "input": {}}}]},
        {
            "role": "user",
            "content": [
                {"text": "before"},
                {"toolResult": {"toolUseId": "c1", "status": "success", "content": [{"text": "result"}]}},
                {"text": "after"},
            ],
        },
    ]

    formatted = OpenAIResponsesModel._format_request_messages(messages)

    assert formatted == [
        {"type": "function_call", "call_id": "c1", "name": "lookup", "arguments": "{}"},
        {"type": "function_call_output", "call_id": "c1", "output": "result"},
        {
            "role": "user",
            "content": [{"type": "input_text", "text": "before"}, {"type": "input_text", "text": "after"}],
        },
    ]


def test_format_request_messages_assistant_text_uses_string_content():
    """Assistant history must use the string EasyInputMessage form.

    A bare ``{"role": "assistant", "content": [{"type": "output_text", ...}]}``
    is not a valid Responses API input item (it is neither a string-content
    EasyInputMessage nor a complete ResponseOutputMessage) and is rejected by
    strict backends such as Bedrock Mantle.
    See: https://github.com/strands-agents/harness-sdk/issues/3388
    """
    messages = [
        {
            "content": [{"text": "Say hello"}],
            "role": "user",
        },
        {
            "content": [{"text": "Hello!"}],
            "role": "assistant",
        },
        {
            "content": [{"text": "Say goodbye"}],
            "role": "user",
        },
    ]

    result = OpenAIResponsesModel._format_request_messages(messages)

    assert result[0] == {
        "role": "user",
        "content": [{"type": "input_text", "text": "Say hello"}],
    }
    assert result[1] == {
        "role": "assistant",
        "content": "Hello!",
    }
    assert result[2] == {
        "role": "user",
        "content": [{"type": "input_text", "text": "Say goodbye"}],
    }


def test_format_request_messages_assistant_multiple_text_blocks_join_with_newline():
    """Multiple assistant text blocks collapse into one newline-joined string."""
    messages = [
        {
            "content": [{"text": "First."}, {"text": "Second."}],
            "role": "assistant",
        },
    ]

    result = OpenAIResponsesModel._format_request_messages(messages)

    assert result == [{"role": "assistant", "content": "First.\nSecond."}]


def test_format_request_messages_assistant_non_text_content_dropped(caplog):
    """Assistant media has no valid Responses input shape and is dropped with a warning."""
    messages = [
        {
            "content": [
                {"text": "Here is the image."},
                {"image": {"format": "png", "source": {"bytes": b"fake-image-data"}}},
            ],
            "role": "assistant",
        },
    ]

    with caplog.at_level(logging.WARNING, logger="strands.models.openai_responses"):
        result = OpenAIResponsesModel._format_request_messages(messages)

    assert result == [{"role": "assistant", "content": "Here is the image."}]
    assert "content_type=<input_image>" in caplog.text


def test_format_request_messages_skips_message_cache_point(caplog):
    messages = [{"role": "user", "content": [{"text": "durable prefix"}, {"cachePoint": {"type": "default"}}]}]

    with caplog.at_level(logging.WARNING, logger="strands.models.openai_responses"):
        result = OpenAIResponsesModel._format_request_messages(messages)

    assert result == [{"role": "user", "content": [{"type": "input_text", "text": "durable prefix"}]}]
    assert "cachePoint content block is not supported by OpenAI Responses" in caplog.text


def test_format_request_messages_assistant_only_non_text_content_dropped_entirely(caplog):
    """An assistant turn with only non-text content collapses to nothing and is omitted."""
    messages = [
        {
            "content": [{"image": {"format": "png", "source": {"bytes": b"fake-image-data"}}}],
            "role": "assistant",
        },
    ]

    with caplog.at_level(logging.WARNING, logger="strands.models.openai_responses"):
        result = OpenAIResponsesModel._format_request_messages(messages)

    assert result == []
    assert "content_type=<input_image>" in caplog.text


def test_format_request_messages_assistant_history_items_are_valid_input_items():
    """Formatted assistant history validates against the OpenAI input item schema."""
    import openai

    messages = [
        {"content": [{"text": "What is 2+2?"}], "role": "user"},
        {"content": [{"text": "4"}], "role": "assistant"},
        {"content": [{"text": "What about 3+3?"}], "role": "user"},
    ]

    result = OpenAIResponsesModel._format_request_messages(messages)

    assistant_item = result[1]
    easy_message_fields = set(openai.types.responses.EasyInputMessageParam.__annotations__)
    assert set(assistant_item) <= easy_message_fields
    assert isinstance(assistant_item["content"], str)


def test_format_request_message_content_role_assistant():
    """_format_request_message_content uses output_text for assistant role."""
    content = {"text": "response text"}
    result = OpenAIResponsesModel._format_request_message_content(content, role="assistant")
    assert result == {"type": "output_text", "text": "response text"}


def test_format_request_message_content_role_user():
    """_format_request_message_content uses input_text for user role (default)."""
    content = {"text": "question"}
    result = OpenAIResponsesModel._format_request_message_content(content, role="user")
    assert result == {"type": "input_text", "text": "question"}


def test_format_request(model, messages, tool_specs, system_prompt):
    tru_request = model._format_request(messages, tool_specs, system_prompt)
    exp_request = {
        "model": "gpt-4o",
        "input": [
            {
                "role": "user",
                "content": [{"type": "input_text", "text": "test"}],
            }
        ],
        "stream": True,
        "store": False,
        "include": ["reasoning.encrypted_content"],
        "instructions": system_prompt,
        "tools": [
            {
                "type": "function",
                "name": "test_tool",
                "description": "A test tool",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "input": {"type": "string"},
                    },
                    "required": ["input"],
                },
            },
        ],
        "max_output_tokens": 100,
    }
    assert tru_request == exp_request


@pytest.mark.parametrize(
    "model_config",
    [
        {"model_id": "gpt-4o"},
        {"model_id": "gpt-5.6", "cache_config": CacheConfig()},
    ],
)
def test_format_request_params_none_matches_no_params(model_config, messages, system_prompt):
    """A request built with params=None is the request built without params.

    Guards against https://github.com/strands-agents/harness-sdk/issues/6952.
    """
    tru_request = OpenAIResponsesModel(**model_config, params=None)._format_request(messages, None, system_prompt)
    exp_request = OpenAIResponsesModel(**model_config)._format_request(messages, None, system_prompt)

    assert tru_request == exp_request


def test_format_request_filters_location_source_document(model, caplog):
    """Location-source documents are skipped with a warning instead of raising KeyError.

    Guards against https://github.com/strands-agents/harness-sdk/issues/4016.
    """
    caplog.set_level(logging.WARNING, logger="strands.models.openai_responses")

    messages = [
        {
            "role": "user",
            "content": [
                {"text": "analyze this document"},
                {
                    "document": {
                        "format": "pdf",
                        "name": "report",
                        "source": {"location": {"type": "s3", "s3Location": {"uri": "s3://bucket/report.pdf"}}},
                    }
                },
            ],
        },
    ]

    request = model._format_request(messages)

    formatted_content = request["input"][0]["content"]
    assert formatted_content == [{"type": "input_text", "text": "analyze this document"}]
    assert "Location sources are not supported by OpenAI Responses" in caplog.text


def test_cache_key_maps_to_prompt_cache_key(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIResponsesModel(model_id=model_id, cache_config=CacheConfig(cache_key="tenant-42"))

    assert model._format_request(messages)["prompt_cache_key"] == "tenant-42"


def test_cache_key_absent_when_unset(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIResponsesModel(model_id=model_id, cache_config=CacheConfig())

    assert "prompt_cache_key" not in model._format_request(messages)


def test_cache_key_derived_from_agent_metadata_session(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIResponsesModel(model_id=model_id, cache_config=CacheConfig())

    request = model._format_request(messages, agent_metadata=AgentMetadata(session_id="s1"))

    assert request["prompt_cache_key"] == "strands-s1"


def test_configured_cache_key_wins_over_agent_metadata(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIResponsesModel(model_id=model_id, cache_config=CacheConfig(cache_key="tenant-42"))

    request = model._format_request(messages, agent_metadata=AgentMetadata(session_id="s1"))

    assert request["prompt_cache_key"] == "tenant-42"


def test_false_cache_key_opts_out_of_agent_metadata(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIResponsesModel(model_id=model_id, cache_config=CacheConfig(cache_key=False))

    request = model._format_request(messages, agent_metadata=AgentMetadata(session_id="s1"))

    assert "prompt_cache_key" not in request


def test_agent_metadata_without_session_yields_no_cache_key(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIResponsesModel(model_id=model_id, cache_config=CacheConfig())

    request = model._format_request(messages, agent_metadata=AgentMetadata(session_id=None))

    assert "prompt_cache_key" not in request


@pytest.mark.asyncio
async def test_stream_derives_prompt_cache_key_from_agent_session(openai_client, model_id, agenerator, alist):
    """stream threads agent_metadata so the outbound request carries the derived routing key."""
    model = OpenAIResponsesModel(model_id=model_id, cache_config=CacheConfig())
    mock_complete_event = unittest.mock.Mock(
        type="response.completed",
        response=unittest.mock.Mock(
            usage=unittest.mock.Mock(input_tokens=1, output_tokens=1, total_tokens=2, input_tokens_details=None)
        ),
    )
    openai_client.responses.create = unittest.mock.AsyncMock(return_value=agenerator([mock_complete_event]))

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    await alist(model.stream(messages, agent_metadata=AgentMetadata(session_id="s1")))

    assert openai_client.responses.create.call_args.kwargs["prompt_cache_key"] == "strands-s1"


def test_explicit_prompt_cache_key_in_params_wins(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIResponsesModel(
        model_id=model_id,
        params={"prompt_cache_key": "explicit"},
        cache_config=CacheConfig(cache_key="from-config"),
    )

    assert model._format_request(messages)["prompt_cache_key"] == "explicit"


@pytest.mark.parametrize("retention", ["24h", "in_memory"])
def test_translatable_ttl_maps_to_prompt_cache_retention(openai_client, model_id, messages, retention):
    _ = openai_client
    model = OpenAIResponsesModel(model_id=model_id, cache_config=CacheConfig(cache_key="k", ttl=retention))

    assert model._format_request(messages)["prompt_cache_retention"] == retention


def test_untranslatable_ttl_is_ignored_and_warned(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIResponsesModel(model_id=model_id, cache_config=CacheConfig(cache_key="k", ttl="5m"))

    with pytest.warns(UserWarning, match="not an openai retention value"):
        request = model._format_request(messages)

    assert "prompt_cache_retention" not in request


@pytest.mark.parametrize(
    ("event", "exp_chunk"),
    [
        # Message start
        (
            {"chunk_type": "message_start"},
            {"messageStart": {"role": "assistant"}},
        ),
        # Content Start - Tool Use
        (
            {
                "chunk_type": "content_start",
                "data_type": "tool",
                "data": unittest.mock.Mock(**{"function.name": "calculator", "id": "c1"}),
            },
            {"contentBlockStart": {"start": {"toolUse": {"name": "calculator", "toolUseId": "c1"}}}},
        ),
        # Content Start - Text
        (
            {"chunk_type": "content_start", "data_type": "text"},
            {"contentBlockStart": {"start": {}}},
        ),
        # Content Delta - Tool Use
        (
            {
                "chunk_type": "content_delta",
                "data_type": "tool",
                "data": unittest.mock.Mock(function=unittest.mock.Mock(arguments='{"expression": "2+2"}')),
            },
            {"contentBlockDelta": {"delta": {"toolUse": {"input": '{"expression": "2+2"}'}}}},
        ),
        # Content Delta - Tool Use - None
        (
            {
                "chunk_type": "content_delta",
                "data_type": "tool",
                "data": unittest.mock.Mock(function=unittest.mock.Mock(arguments=None)),
            },
            {"contentBlockDelta": {"delta": {"toolUse": {"input": ""}}}},
        ),
        # Content Delta - Reasoning Text
        (
            {"chunk_type": "content_delta", "data_type": "reasoning_content", "data": "I'm thinking"},
            {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "I'm thinking"}}}},
        ),
        # Content Delta - Citation
        (
            {
                "chunk_type": "content_delta",
                "data_type": "citation",
                "data": {"type": "url_citation", "title": "Example", "url": "https://example.com"},
            },
            {
                "contentBlockDelta": {
                    "delta": {"citation": {"title": "Example", "location": {"web": {"url": "https://example.com"}}}}
                }
            },
        ),
        # Content Delta - Text
        (
            {"chunk_type": "content_delta", "data_type": "text", "data": "hello"},
            {"contentBlockDelta": {"delta": {"text": "hello"}}},
        ),
        # Content Stop
        (
            {"chunk_type": "content_stop"},
            {"contentBlockStop": {}},
        ),
        # Message Stop - Tool Use
        (
            {"chunk_type": "message_stop", "data": "tool_calls"},
            {"messageStop": {"stopReason": "tool_use"}},
        ),
        # Message Stop - Max Tokens
        (
            {"chunk_type": "message_stop", "data": "length"},
            {"messageStop": {"stopReason": "max_tokens"}},
        ),
        # Message Stop - End Turn
        (
            {"chunk_type": "message_stop", "data": "stop"},
            {"messageStop": {"stopReason": "end_turn"}},
        ),
        # Metadata - no cache tokens
        (
            {
                "chunk_type": "metadata",
                "data": unittest.mock.Mock(
                    input_tokens=100, output_tokens=50, total_tokens=150, input_tokens_details=None
                ),
            },
            {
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
            },
        ),
        # Metadata - with cache read tokens
        (
            {
                "chunk_type": "metadata",
                "data": unittest.mock.Mock(
                    input_tokens=100,
                    output_tokens=50,
                    total_tokens=150,
                    input_tokens_details=unittest.mock.Mock(cached_tokens=80),
                ),
            },
            {
                "metadata": {
                    "usage": {
                        "inputTokens": 100,
                        "outputTokens": 50,
                        "totalTokens": 150,
                        "cacheReadInputTokens": 80,
                    },
                    "metrics": {
                        "latencyMs": 0,
                    },
                },
            },
        ),
    ],
)
def test_format_chunk(event, exp_chunk, model):
    tru_chunk = model._format_chunk(event)
    assert tru_chunk == exp_chunk


def test_format_chunk_unknown_type(model):
    event = {"chunk_type": "unknown"}

    with pytest.raises(RuntimeError, match="chunk_type=<unknown> | unknown type"):
        model._format_chunk(event)


@pytest.mark.parametrize(
    ("tokens_details", "exp_cache"),
    [
        ({"cached_tokens": 25, "cache_write_tokens": 40}, {"cacheReadInputTokens": 25, "cacheWriteInputTokens": 40}),
        ({"cached_tokens": 25, "cache_write_tokens": 0}, {"cacheReadInputTokens": 25, "cacheWriteInputTokens": 0}),
        ({"cached_tokens": 0, "cache_write_tokens": 0}, {"cacheReadInputTokens": 0, "cacheWriteInputTokens": 0}),
        ({"cached_tokens": 25}, {"cacheReadInputTokens": 25}),
        ({"cached_tokens": 0}, {"cacheReadInputTokens": 0}),
        ({"cache_write_tokens": 0}, {"cacheWriteInputTokens": 0}),
        ({"cached_tokens": None, "cache_write_tokens": None}, {}),
        ({"cached_tokens": "25", "cache_write_tokens": "10"}, {}),
        ({}, {}),
    ],
)
def test_format_chunk_metadata_with_cache_tokens(tokens_details, exp_cache, model):
    usage = SimpleNamespace(
        input_tokens=100,
        output_tokens=50,
        total_tokens=150,
        input_tokens_details=SimpleNamespace(**tokens_details),
    )
    tru_chunk = model._format_chunk({"chunk_type": "metadata", "data": usage})
    exp_chunk = {
        "metadata": {
            "usage": {"inputTokens": 100, "outputTokens": 50, "totalTokens": 150, **exp_cache},
            "metrics": {"latencyMs": 0},
        },
    }
    assert tru_chunk == exp_chunk


def test_format_chunk_metadata_without_token_details(model):
    """Test _format_chunk for metadata when input token details are absent."""
    mock_usage = unittest.mock.Mock()
    mock_usage.input_tokens = 100
    mock_usage.output_tokens = 50
    mock_usage.total_tokens = 150
    mock_usage.input_tokens_details = None

    event = {"chunk_type": "metadata", "data": mock_usage}

    assert model._format_chunk(event) == {
        "metadata": {
            "usage": {
                "inputTokens": 100,
                "outputTokens": 50,
                "totalTokens": 150,
            },
            "metrics": {"latencyMs": 0},
        },
    }


@pytest.mark.asyncio
async def test_stream(openai_client, model_id, model, agenerator, alist):
    # Mock response events
    mock_text_event = unittest.mock.Mock(type="response.output_text.delta", delta="Hello")
    mock_complete_event = unittest.mock.Mock(
        type="response.completed",
        response=unittest.mock.Mock(
            usage=unittest.mock.Mock(input_tokens=10, output_tokens=5, total_tokens=15, input_tokens_details=None)
        ),
    )

    openai_client.responses.create = unittest.mock.AsyncMock(
        return_value=agenerator([mock_text_event, mock_complete_event])
    )

    messages = [{"role": "user", "content": [{"text": "test"}]}]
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
                "usage": {"inputTokens": 10, "outputTokens": 5, "totalTokens": 15},
                "metrics": {"latencyMs": 0},
            }
        },
    ]

    assert len(tru_events) == len(exp_events)
    expected_request = {
        "model": model_id,
        "input": [{"role": "user", "content": [{"type": "input_text", "text": "test"}]}],
        "stream": True,
        "store": False,
        "include": ["reasoning.encrypted_content"],
        "max_output_tokens": 100,
    }
    openai_client.responses.create.assert_called_once_with(**expected_request)


@pytest.mark.asyncio
async def test_stream_cache_tokens_propagated(openai_client, model, agenerator, alist):
    """Cache read tokens from input_tokens_details are surfaced in the metadata event."""
    mock_text_event = unittest.mock.Mock(type="response.output_text.delta", delta="Hi")
    mock_complete_event = unittest.mock.Mock(
        type="response.completed",
        response=unittest.mock.Mock(
            usage=unittest.mock.Mock(
                input_tokens=100,
                output_tokens=10,
                total_tokens=110,
                input_tokens_details=unittest.mock.Mock(cached_tokens=80),
            )
        ),
    )

    openai_client.responses.create = unittest.mock.AsyncMock(
        return_value=agenerator([mock_text_event, mock_complete_event])
    )

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    tru_events = await alist(model.stream(messages))

    metadata_events = [e for e in tru_events if "metadata" in e]
    assert len(metadata_events) == 1
    usage = metadata_events[0]["metadata"]["usage"]
    assert usage["inputTokens"] == 100
    assert usage["outputTokens"] == 10
    assert usage["totalTokens"] == 110
    assert usage["cacheReadInputTokens"] == 80


@pytest.mark.asyncio
async def test_stream_no_cache_tokens_when_absent(openai_client, model, agenerator, alist):
    """cacheReadInputTokens is omitted from metadata when input_tokens_details is absent."""
    mock_text_event = unittest.mock.Mock(type="response.output_text.delta", delta="Hi")
    mock_complete_event = unittest.mock.Mock(
        type="response.completed",
        response=unittest.mock.Mock(
            usage=unittest.mock.Mock(
                input_tokens=100,
                output_tokens=10,
                total_tokens=110,
                input_tokens_details=None,
            )
        ),
    )

    openai_client.responses.create = unittest.mock.AsyncMock(
        return_value=agenerator([mock_text_event, mock_complete_event])
    )

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    tru_events = await alist(model.stream(messages))

    metadata_events = [e for e in tru_events if "metadata" in e]
    assert len(metadata_events) == 1
    usage = metadata_events[0]["metadata"]["usage"]
    assert "cacheReadInputTokens" not in usage


@pytest.mark.asyncio
async def test_stream_with_tool_calls(openai_client, model, agenerator, alist):
    # Mock tool call events
    mock_tool_event = unittest.mock.Mock(
        type="response.output_item.added",
        item=unittest.mock.Mock(type="function_call", call_id="call_123", name="calculator", id="item_456"),
    )
    mock_args_event = unittest.mock.Mock(
        type="response.function_call_arguments.delta", delta='{"expression": "2+2"}', item_id="item_456"
    )
    mock_complete_event = unittest.mock.Mock(
        type="response.completed",
        response=unittest.mock.Mock(
            usage=unittest.mock.Mock(input_tokens=10, output_tokens=5, total_tokens=15, input_tokens_details=None)
        ),
    )

    openai_client.responses.create = unittest.mock.AsyncMock(
        return_value=agenerator([mock_tool_event, mock_args_event, mock_complete_event])
    )

    messages = [{"role": "user", "content": [{"text": "calculate 2+2"}]}]
    response = model.stream(messages)
    tru_events = await alist(response)

    # Should include tool call events
    assert any("toolUse" in str(event) for event in tru_events)
    assert {"messageStop": {"stopReason": "tool_use"}} in tru_events


@pytest.mark.asyncio
async def test_stream_with_tool_calls_done_event(openai_client, model, agenerator, alist):
    """Test that response.function_call_arguments.done overwrites accumulated deltas."""
    mock_tool_event = unittest.mock.Mock(
        type="response.output_item.added",
        item=unittest.mock.Mock(type="function_call", call_id="call_1", name="calculator", id="item_1"),
    )
    # Simulate partial delta that would produce incomplete JSON
    mock_args_delta = unittest.mock.Mock(
        type="response.function_call_arguments.delta", delta='{"expr', item_id="item_1"
    )
    # The done event provides the complete, correct arguments
    mock_args_done = unittest.mock.Mock(
        type="response.function_call_arguments.done", arguments='{"expression": "2+2"}', item_id="item_1"
    )
    mock_complete_event = unittest.mock.Mock(
        type="response.completed",
        response=unittest.mock.Mock(
            usage=unittest.mock.Mock(input_tokens=10, output_tokens=5, total_tokens=15, input_tokens_details=None)
        ),
    )

    openai_client.responses.create = unittest.mock.AsyncMock(
        return_value=agenerator([mock_tool_event, mock_args_delta, mock_args_done, mock_complete_event])
    )

    messages = [{"role": "user", "content": [{"text": "calculate 2+2"}]}]
    tru_events = await alist(model.stream(messages))

    # Find the tool use delta event and verify it has the final (done) arguments, not the partial delta
    tool_deltas = [e for e in tru_events if "contentBlockDelta" in e and "toolUse" in e["contentBlockDelta"]["delta"]]
    assert len(tool_deltas) == 1
    assert tool_deltas[0]["contentBlockDelta"]["delta"]["toolUse"]["input"] == '{"expression": "2+2"}'


@pytest.mark.asyncio
async def test_stream_response_incomplete(openai_client, model, agenerator, alist):
    """Test that response.incomplete sets stop_reason to length when max_output_tokens is reached."""
    mock_text_event = unittest.mock.Mock(type="response.output_text.delta", delta="Truncated resp")
    mock_incomplete_event = unittest.mock.Mock(
        type="response.incomplete",
        response=unittest.mock.Mock(
            usage=unittest.mock.Mock(input_tokens=10, output_tokens=100, total_tokens=110, input_tokens_details=None),
            incomplete_details=unittest.mock.Mock(reason="max_output_tokens"),
        ),
    )

    openai_client.responses.create = unittest.mock.AsyncMock(
        return_value=agenerator([mock_text_event, mock_incomplete_event])
    )

    messages = [{"role": "user", "content": [{"text": "write a long essay"}]}]
    tru_events = await alist(model.stream(messages))

    assert {"messageStop": {"stopReason": "max_tokens"}} in tru_events
    # Verify usage was still captured
    metadata_events = [e for e in tru_events if "metadata" in e]
    assert len(metadata_events) == 1
    assert metadata_events[0]["metadata"]["usage"]["inputTokens"] == 10
    assert metadata_events[0]["metadata"]["usage"]["outputTokens"] == 100


@pytest.mark.asyncio
async def test_stream_response_incomplete_with_truncated_tool_call(openai_client, model, agenerator, alist):
    """Test that max_tokens takes precedence over tool_use when a function call is cut off."""
    mock_item_added_event = unittest.mock.Mock(
        type="response.output_item.added",
        item=unittest.mock.Mock(type="function_call", call_id="call_1", name="write_file", id="fc_1"),
    )
    mock_args_event = unittest.mock.Mock(
        type="response.function_call_arguments.delta", item_id="fc_1", delta='{"path": "notes.md", "content": "Lorem'
    )
    mock_incomplete_event = unittest.mock.Mock(
        type="response.incomplete",
        response=unittest.mock.Mock(
            usage=unittest.mock.Mock(input_tokens=10, output_tokens=50, total_tokens=60, input_tokens_details=None),
            incomplete_details=unittest.mock.Mock(reason="max_output_tokens"),
        ),
    )

    openai_client.responses.create = unittest.mock.AsyncMock(
        return_value=agenerator([mock_item_added_event, mock_args_event, mock_incomplete_event])
    )

    messages = [{"role": "user", "content": [{"text": "save my notes"}]}]
    tru_events = await alist(model.stream(messages))

    assert {"messageStop": {"stopReason": "max_tokens"}} in tru_events
    assert {"messageStop": {"stopReason": "tool_use"}} not in tru_events


@pytest.mark.asyncio
async def test_stream_response_incomplete_content_filter(openai_client, model, agenerator, alist):
    """Test that response.incomplete with reason content_filter surfaces as content_filtered."""
    mock_text_event = unittest.mock.Mock(type="response.output_text.delta", delta="Partial resp")
    mock_incomplete_event = unittest.mock.Mock(
        type="response.incomplete",
        response=unittest.mock.Mock(
            usage=unittest.mock.Mock(input_tokens=10, output_tokens=5, total_tokens=15, input_tokens_details=None),
            incomplete_details=unittest.mock.Mock(reason="content_filter"),
        ),
    )

    openai_client.responses.create = unittest.mock.AsyncMock(
        return_value=agenerator([mock_text_event, mock_incomplete_event])
    )

    messages = [{"role": "user", "content": [{"text": "hello"}]}]
    tru_events = await alist(model.stream(messages))

    assert {"messageStop": {"stopReason": "content_filtered"}} in tru_events
    assert {"messageStop": {"stopReason": "end_turn"}} not in tru_events


@pytest.mark.asyncio
async def test_stream_response_incomplete_content_filter_with_tool_call(openai_client, model, agenerator, alist):
    """Test that a function call cut off by the content filter is not reported as tool_use."""
    mock_item_added_event = unittest.mock.Mock(
        type="response.output_item.added",
        item=unittest.mock.Mock(type="function_call", call_id="call_1", name="write_file", id="fc_1"),
    )
    mock_args_event = unittest.mock.Mock(
        type="response.function_call_arguments.delta", item_id="fc_1", delta='{"path": "notes.md"}'
    )
    mock_incomplete_event = unittest.mock.Mock(
        type="response.incomplete",
        response=unittest.mock.Mock(
            usage=unittest.mock.Mock(input_tokens=10, output_tokens=5, total_tokens=15, input_tokens_details=None),
            incomplete_details=unittest.mock.Mock(reason="content_filter"),
        ),
    )

    openai_client.responses.create = unittest.mock.AsyncMock(
        return_value=agenerator([mock_item_added_event, mock_args_event, mock_incomplete_event])
    )

    messages = [{"role": "user", "content": [{"text": "save my notes"}]}]
    tru_events = await alist(model.stream(messages))

    assert {"messageStop": {"stopReason": "content_filtered"}} in tru_events
    assert {"messageStop": {"stopReason": "tool_use"}} not in tru_events


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "event_type",
    [
        "response.reasoning_text.delta",
        "response.reasoning_summary_text.delta",
        "response.reasoning.delta",
    ],
)
async def test_stream_reasoning_content(openai_client, model, agenerator, alist, event_type):
    """Test that reasoning content is streamed correctly for both full and summary reasoning events."""
    mock_reasoning_event = unittest.mock.Mock(type=event_type, delta="Let me think...")
    mock_text_event = unittest.mock.Mock(type="response.output_text.delta", delta="The answer is 42")
    mock_complete_event = unittest.mock.Mock(
        type="response.completed",
        response=unittest.mock.Mock(
            usage=unittest.mock.Mock(input_tokens=10, output_tokens=20, total_tokens=30, input_tokens_details=None)
        ),
    )

    openai_client.responses.create = unittest.mock.AsyncMock(
        return_value=agenerator([mock_reasoning_event, mock_text_event, mock_complete_event])
    )

    messages = [{"role": "user", "content": [{"text": "think step by step"}]}]
    tru_events = await alist(model.stream(messages))

    # Verify reasoning content block was emitted
    reasoning_deltas = [
        e for e in tru_events if "contentBlockDelta" in e and "reasoningContent" in e["contentBlockDelta"]["delta"]
    ]
    assert len(reasoning_deltas) == 1
    assert reasoning_deltas[0]["contentBlockDelta"]["delta"]["reasoningContent"]["text"] == "Let me think..."

    # Verify text content block was also emitted
    text_deltas = [e for e in tru_events if "contentBlockDelta" in e and "text" in e["contentBlockDelta"]["delta"]]
    assert len(text_deltas) == 1
    assert text_deltas[0]["contentBlockDelta"]["delta"]["text"] == "The answer is 42"

    # Verify content blocks were properly opened and closed (reasoning start/stop, then text start/stop)
    content_starts = [e for e in tru_events if "contentBlockStart" in e]
    content_stops = [e for e in tru_events if "contentBlockStop" in e]
    assert len(content_starts) == 2  # one for reasoning, one for text
    assert len(content_stops) == 2


@pytest.mark.asyncio
async def test_stream_citation_annotations(openai_client, model, agenerator, alist):
    """Test that web search citation annotations are streamed as CitationsDelta events."""
    mock_text_event1 = unittest.mock.Mock(type="response.output_text.delta", delta="The answer is here. ")
    mock_text_event2 = unittest.mock.Mock(type="response.output_text.delta", delta="(example.com)")
    mock_annotation_event = unittest.mock.Mock(
        type="response.output_text.annotation.added",
        annotation={
            "type": "url_citation",
            "title": "Example Source",
            "url": "https://example.com/article",
        },
    )
    mock_complete_event = unittest.mock.Mock(
        type="response.completed",
        response=unittest.mock.Mock(
            usage=unittest.mock.Mock(input_tokens=10, output_tokens=5, total_tokens=15, input_tokens_details=None)
        ),
    )

    openai_client.responses.create = unittest.mock.AsyncMock(
        return_value=agenerator([mock_text_event1, mock_text_event2, mock_annotation_event, mock_complete_event])
    )

    messages = [{"role": "user", "content": [{"text": "search something"}]}]
    tru_events = await alist(model.stream(messages))

    citation_deltas = [
        e for e in tru_events if "contentBlockDelta" in e and "citation" in e["contentBlockDelta"]["delta"]
    ]
    assert len(citation_deltas) == 1
    assert citation_deltas[0] == {
        "contentBlockDelta": {
            "delta": {
                "citation": {
                    "title": "Example Source",
                    "location": {"web": {"url": "https://example.com/article"}},
                }
            }
        }
    }


@pytest.mark.asyncio
async def test_stream_unsupported_annotation_type(openai_client, model, agenerator, alist, caplog):
    """Test that unsupported annotation types log a warning and are not emitted."""
    mock_text_event = unittest.mock.Mock(type="response.output_text.delta", delta="Some text")
    mock_annotation_event = unittest.mock.Mock(
        type="response.output_text.annotation.added",
        annotation={"type": "file_citation", "file_id": "file-123", "filename": "doc.pdf"},
    )
    mock_complete_event = unittest.mock.Mock(
        type="response.completed",
        response=unittest.mock.Mock(
            usage=unittest.mock.Mock(input_tokens=10, output_tokens=5, total_tokens=15, input_tokens_details=None)
        ),
    )

    openai_client.responses.create = unittest.mock.AsyncMock(
        return_value=agenerator([mock_text_event, mock_annotation_event, mock_complete_event])
    )

    messages = [{"role": "user", "content": [{"text": "search files"}]}]
    tru_events = await alist(model.stream(messages))

    citation_deltas = [
        e for e in tru_events if "contentBlockDelta" in e and "citation" in e["contentBlockDelta"]["delta"]
    ]
    assert len(citation_deltas) == 0
    assert "annotation_type=<file_citation> | unsupported annotation type" in caplog.text


@pytest.mark.asyncio
async def test_structured_output(openai_client, model, test_output_model_cls, alist):
    messages = [{"role": "user", "content": [{"text": "Generate a person"}]}]

    mock_parsed_instance = test_output_model_cls(name="John", age=30)
    mock_response = unittest.mock.Mock(output_parsed=mock_parsed_instance)

    openai_client.responses.parse = unittest.mock.AsyncMock(return_value=mock_response)

    stream = model.structured_output(test_output_model_cls, messages)
    events = await alist(stream)

    tru_result = events[-1]
    exp_result = {"output": test_output_model_cls(name="John", age=30)}
    assert tru_result == exp_result


@pytest.mark.asyncio
async def test_structured_output_forwards_request_params(openai_client, model_id, test_output_model_cls, alist):
    messages = [{"role": "user", "content": [{"text": "Generate a person"}]}]
    model = OpenAIResponsesModel(
        model_id=model_id,
        params={"max_output_tokens": 100, "reasoning": {"effort": "low"}},
    )

    mock_parsed_instance = test_output_model_cls(name="John", age=30)
    mock_response = unittest.mock.Mock(output_parsed=mock_parsed_instance)
    openai_client.responses.parse = unittest.mock.AsyncMock(return_value=mock_response)

    events = await alist(model.structured_output(test_output_model_cls, messages, system_prompt="Be precise."))

    assert events[-1] == {"output": mock_parsed_instance}
    parse_kwargs = openai_client.responses.parse.call_args.kwargs
    assert parse_kwargs["model"] == model_id
    assert parse_kwargs["max_output_tokens"] == 100
    assert parse_kwargs["reasoning"] == {"effort": "low"}
    assert parse_kwargs["instructions"] == "Be precise."
    assert parse_kwargs["store"] is False
    assert parse_kwargs["text_format"] is test_output_model_cls
    assert "stream" not in parse_kwargs


class _RecordingStream:
    """Async iterator that records ``close()``, matching ``openai.AsyncStream``.

    A plain async generator never records that call, so it cannot show the provider stream was closed.
    """

    def __init__(self, events: list[object]) -> None:
        self._events = iter(events)
        self.close_calls = 0
        self.aclose_calls = 0

    def __aiter__(self) -> "_RecordingStream":
        return self

    async def __anext__(self) -> object:
        try:
            return next(self._events)
        except StopIteration as stop:
            raise StopAsyncIteration from stop

    async def close(self) -> None:
        self.close_calls += 1

    async def aclose(self) -> None:
        self.aclose_calls += 1


def _terminal_response_event(event_type: str) -> unittest.mock.Mock:
    usage = unittest.mock.Mock(input_tokens=10, output_tokens=5, total_tokens=15, input_tokens_details=None)
    if event_type == "response.incomplete":
        return unittest.mock.Mock(
            type=event_type,
            response=unittest.mock.Mock(
                usage=usage,
                incomplete_details=unittest.mock.Mock(reason="max_output_tokens"),
            ),
        )
    return unittest.mock.Mock(type=event_type, response=unittest.mock.Mock(usage=usage))


@pytest.mark.asyncio
@pytest.mark.parametrize("event_type", ["response.completed", "response.incomplete"])
async def test_stream_closes_provider_stream_on_terminal_event(openai_client, model, alist, event_type):
    """The provider stream is closed after a terminal Responses event (#6160)."""
    text_event = unittest.mock.Mock(type="response.output_text.delta", delta="Hello")
    trailing_event = unittest.mock.Mock(type="response.output_text.delta", delta="not read")
    stream = _RecordingStream([text_event, _terminal_response_event(event_type), trailing_event])
    openai_client.responses.create = unittest.mock.AsyncMock(return_value=stream)

    messages = [{"role": "user", "content": [{"text": "hello"}]}]
    tru_events = await alist(model.stream(messages))

    exp_stop = "max_tokens" if event_type == "response.incomplete" else "end_turn"
    assert {"messageStop": {"stopReason": exp_stop}} in tru_events
    assert stream.close_calls == 1
    assert not any(
        event.get("contentBlockDelta", {}).get("delta", {}).get("text") == "not read" for event in tru_events
    )


@pytest.mark.asyncio
async def test_stream_closes_provider_stream_on_stream_error(openai_client, model, messages):
    """A stream error still closes the provider stream (#6160)."""
    error = ResponseError(message="The model failed while processing the request.", code="server_error")
    failed_event = ResponseFailedEvent.model_construct(
        type="response.failed", sequence_number=1, response=Response.model_construct(error=error)
    )
    stream = _RecordingStream([failed_event])
    openai_client.responses.create = unittest.mock.AsyncMock(return_value=stream)

    with pytest.raises(RuntimeError, match="The model failed while processing the request"):
        async for _ in model.stream(messages):
            pass

    assert stream.close_calls == 1


@pytest.mark.asyncio
async def test_stream_response_failed_raises_provider_error(openai_client, model, messages, agenerator):
    error = ResponseError(message="The model failed while processing the request.", code="server_error")
    failed_event = ResponseFailedEvent.model_construct(
        type="response.failed", sequence_number=1, response=Response.model_construct(error=error)
    )
    openai_client.responses.create = unittest.mock.AsyncMock(return_value=agenerator([failed_event]))

    with pytest.raises(RuntimeError, match="The model failed while processing the request") as exc_info:
        async for _ in model.stream(messages):
            pass

    assert exc_info.value.code == "server_error"


@pytest.mark.asyncio
async def test_stream_response_failed_context_overflow(openai_client, model, messages, agenerator):
    message = "prompt tokens (320666) exceed customer model maximum (278528) for model-id"
    error = ResponseError(message=message, code="invalid_prompt")
    failed_event = ResponseFailedEvent.model_construct(
        type="response.failed", sequence_number=1, response=Response.model_construct(error=error)
    )
    openai_client.responses.create = unittest.mock.AsyncMock(return_value=agenerator([failed_event]))

    with pytest.raises(ContextWindowOverflowException, match="exceed customer model maximum") as exc_info:
        async for _ in model.stream(messages):
            pass

    assert exc_info.value.__cause__.code == "invalid_prompt"


@pytest.mark.asyncio
async def test_stream_response_failed_existing_context_pattern(openai_client, model, messages, agenerator):
    error = ResponseError(message="This model's maximum context length is 4096 tokens.", code="invalid_prompt")
    failed_event = ResponseFailedEvent.model_construct(
        type="response.failed", sequence_number=1, response=Response.model_construct(error=error)
    )
    openai_client.responses.create = unittest.mock.AsyncMock(return_value=agenerator([failed_event]))

    with pytest.raises(ContextWindowOverflowException, match="maximum context length"):
        async for _ in model.stream(messages):
            pass


@pytest.mark.asyncio
async def test_stream_response_failed_without_error_details(openai_client, model, messages, agenerator):
    failed_event = ResponseFailedEvent.model_construct(
        type="response.failed", sequence_number=1, response=Response.model_construct(error=None)
    )
    openai_client.responses.create = unittest.mock.AsyncMock(return_value=agenerator([failed_event]))

    with pytest.raises(RuntimeError, match="OpenAI Responses API response failed"):
        async for _ in model.stream(messages):
            pass


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["rate_limit_exceeded", None])
async def test_stream_error_event_as_throttle(openai_client, model, messages, agenerator, code):
    error_event = ResponseErrorEvent(
        type="error", sequence_number=1, code=code, message="Rate limit exceeded while streaming."
    )
    openai_client.responses.create = unittest.mock.AsyncMock(return_value=agenerator([error_event]))

    with pytest.raises(ModelThrottledException, match="Rate limit exceeded while streaming") as exc_info:
        async for _ in model.stream(messages):
            pass

    assert exc_info.value.__cause__.code == code


@pytest.mark.asyncio
async def test_stream_throttle_precedes_context_overflow(openai_client, model, messages, agenerator):
    error_event = ResponseErrorEvent(
        type="error",
        sequence_number=1,
        code="rate_limit_exceeded",
        message="prompt tokens exceed customer model maximum",
    )
    openai_client.responses.create = unittest.mock.AsyncMock(return_value=agenerator([error_event]))

    with pytest.raises(ModelThrottledException, match="exceed customer model maximum"):
        async for _ in model.stream(messages):
            pass


@pytest.mark.asyncio
async def test_stream_context_overflow_exception(openai_client, model, messages):
    """Test that OpenAI context overflow errors are properly converted to ContextWindowOverflowException."""
    mock_error = openai.BadRequestError(
        message="This model's maximum context length is 4096 tokens.",
        response=unittest.mock.MagicMock(),
        body={"error": {"code": "context_length_exceeded"}},
    )
    mock_error.code = "context_length_exceeded"

    openai_client.responses.create.side_effect = mock_error

    with pytest.raises(ContextWindowOverflowException) as exc_info:
        async for _ in model.stream(messages):
            pass

    assert "maximum context length" in str(exc_info.value)
    assert exc_info.value.__cause__ == mock_error


@pytest.mark.asyncio
async def test_stream_context_overflow_exception_api_error_type(openai_client, model, messages):
    """Test that OpenAI context overflow errors are properly converted to ContextWindowOverflowException."""
    mock_error = openai.APIError(
        message="This model's maximum context length is 4096 tokens.",
        request=unittest.mock.MagicMock(),
        body={"error": {"code": "context_length_exceeded"}},
    )
    mock_error.code = "context_length_exceeded"

    openai_client.responses.create.side_effect = mock_error

    with pytest.raises(ContextWindowOverflowException) as exc_info:
        async for _ in model.stream(messages):
            pass

    assert "maximum context length" in str(exc_info.value)
    assert exc_info.value.__cause__ == mock_error


@pytest.mark.asyncio
async def test_stream_http_429_as_throttle(openai_client, model, messages):
    request = httpx.Request("POST", "https://api.openai.com/v1/responses")
    response = httpx.Response(429, request=request)
    error = openai.APIStatusError("opaque provider failure", response=response, body=None)
    openai_client.responses.create.side_effect = error

    with pytest.raises(ModelThrottledException, match="opaque provider failure") as exc_info:
        async for _ in model.stream(messages):
            pass

    assert exc_info.value.__cause__ is error


@pytest.mark.asyncio
async def test_stream_rate_limit_as_throttle(openai_client, model, messages):
    """Test that rate limit errors are converted to ModelThrottledException."""
    mock_error = openai.RateLimitError(
        message="Rate limit exceeded",
        response=unittest.mock.MagicMock(),
        body={"error": {"code": "rate_limit_exceeded"}},
    )
    mock_error.code = "rate_limit_exceeded"

    openai_client.responses.create.side_effect = mock_error

    with pytest.raises(ModelThrottledException) as exc_info:
        async for _ in model.stream(messages):
            pass

    assert "Rate limit exceeded" in str(exc_info.value)


@pytest.mark.asyncio
async def test_stream_bad_request_non_context_overflow(openai_client, model, messages):
    """Test that non-context-overflow BadRequestErrors are re-raised."""
    mock_error = openai.BadRequestError(
        message="Invalid request format",
        response=unittest.mock.MagicMock(),
        body={"error": {"code": "invalid_request"}},
    )
    mock_error.code = "invalid_request"

    openai_client.responses.create.side_effect = mock_error

    with pytest.raises(openai.BadRequestError) as exc_info:
        async for _ in model.stream(messages):
            pass

    assert exc_info.value == mock_error


@pytest.mark.asyncio
async def test_stream_error_during_iteration(openai_client, model, messages, agenerator):
    """Test that errors during streaming iteration are properly handled."""
    mock_text_event = unittest.mock.Mock(type="response.output_text.delta", delta="Hello")

    async def error_generator():
        yield mock_text_event
        raise openai.RateLimitError(
            message="Rate limit during stream",
            response=unittest.mock.MagicMock(),
            body={"error": {"code": "rate_limit_exceeded"}},
        )

    openai_client.responses.create = unittest.mock.AsyncMock(return_value=error_generator())

    with pytest.raises(ModelThrottledException) as exc_info:
        async for _ in model.stream(messages):
            pass

    assert "Rate limit during stream" in str(exc_info.value)


@pytest.mark.asyncio
async def test_stream_context_overflow_during_iteration(openai_client, model, messages):
    """Test that context overflow during streaming iteration is properly handled."""
    mock_text_event = unittest.mock.Mock(type="response.output_text.delta", delta="Hello")

    async def error_generator():
        yield mock_text_event
        error = openai.BadRequestError(
            message="Context length exceeded during stream",
            response=unittest.mock.MagicMock(),
            body={"error": {"code": "context_length_exceeded"}},
        )
        error.code = "context_length_exceeded"
        raise error

    openai_client.responses.create = unittest.mock.AsyncMock(return_value=error_generator())

    with pytest.raises(ContextWindowOverflowException) as exc_info:
        async for _ in model.stream(messages):
            pass

    assert "Context length exceeded" in str(exc_info.value)


@pytest.mark.asyncio
async def test_structured_output_context_overflow_exception(openai_client, model, messages, test_output_model_cls):
    """Test that structured output handles context overflow properly."""
    mock_error = openai.BadRequestError(
        message="This model's maximum context length is 4096 tokens.",
        response=unittest.mock.MagicMock(),
        body={"error": {"code": "context_length_exceeded"}},
    )
    mock_error.code = "context_length_exceeded"

    openai_client.responses.parse.side_effect = mock_error

    with pytest.raises(ContextWindowOverflowException) as exc_info:
        async for _ in model.structured_output(test_output_model_cls, messages):
            pass

    assert "maximum context length" in str(exc_info.value)
    assert exc_info.value.__cause__ == mock_error


@pytest.mark.asyncio
async def test_structured_output_context_overflow_message(openai_client, model, messages, test_output_model_cls):
    message = "prompt tokens exceed customer model maximum"
    mock_error = openai.APIError(
        message=message,
        request=unittest.mock.MagicMock(),
        body={"error": {"message": message}},
    )
    openai_client.responses.parse.side_effect = mock_error

    with pytest.raises(ContextWindowOverflowException, match="exceed customer model maximum") as exc_info:
        async for _ in model.structured_output(test_output_model_cls, messages):
            pass

    assert exc_info.value.__cause__ is mock_error


@pytest.mark.asyncio
async def test_structured_output_rate_limit_message(openai_client, model, messages, test_output_model_cls):
    mock_error = openai.APIError(
        message="Too many requests from provider",
        request=unittest.mock.MagicMock(),
        body={"error": {"message": "Too many requests from provider"}},
    )
    openai_client.responses.parse.side_effect = mock_error

    with pytest.raises(ModelThrottledException, match="Too many requests") as exc_info:
        async for _ in model.structured_output(test_output_model_cls, messages):
            pass

    assert exc_info.value.__cause__ is mock_error


@pytest.mark.asyncio
async def test_structured_output_rate_limit_as_throttle(openai_client, model, messages, test_output_model_cls):
    """Test that structured output handles rate limit errors properly."""
    mock_error = openai.RateLimitError(
        message="Rate limit exceeded",
        response=unittest.mock.MagicMock(),
        body={"error": {"code": "rate_limit_exceeded"}},
    )
    mock_error.code = "rate_limit_exceeded"

    openai_client.responses.parse.side_effect = mock_error

    with pytest.raises(ModelThrottledException) as exc_info:
        async for _ in model.structured_output(test_output_model_cls, messages):
            pass

    assert "Rate limit exceeded" in str(exc_info.value)
    assert exc_info.value.__cause__ == mock_error


@pytest.mark.asyncio
async def test_structured_output_bad_request_non_context_overflow(
    openai_client, model, messages, test_output_model_cls
):
    """Test that structured output re-raises non-context-overflow BadRequestErrors."""
    mock_error = openai.BadRequestError(
        message="Invalid request format",
        response=unittest.mock.MagicMock(),
        body={"error": {"code": "invalid_request"}},
    )
    mock_error.code = "invalid_request"

    openai_client.responses.parse.side_effect = mock_error

    with pytest.raises(openai.BadRequestError) as exc_info:
        async for _ in model.structured_output(test_output_model_cls, messages):
            pass

    assert exc_info.value == mock_error


@pytest.mark.asyncio
async def test_structured_output_no_parsed_output(openai_client, model, messages, test_output_model_cls, alist):
    """Test that structured output raises ValueError when output_parsed is None."""
    mock_response = unittest.mock.Mock(output_parsed=None)
    openai_client.responses.parse = unittest.mock.AsyncMock(return_value=mock_response)

    with pytest.raises(ValueError, match="No valid parsed output"):
        await alist(model.structured_output(test_output_model_cls, messages))


@pytest.mark.asyncio
async def test_stream_with_empty_tool_result_content(model):
    """Test formatting tool result with empty content list."""
    tool_result = {
        "content": [],
        "status": "success",
        "toolUseId": "c1",
    }

    result = OpenAIResponsesModel._format_request_tool_message(tool_result)
    assert result["output"] == ""


def test_config_validation_warns_on_unknown_keys(openai_client, captured_warnings):
    """Test that unknown config keys emit a warning."""
    OpenAIResponsesModel({"api_key": "test"}, model_id="test-model", invalid_param="test")

    assert len(captured_warnings) == 1
    assert "Invalid configuration parameters" in str(captured_warnings[0].message)
    assert "invalid_param" in str(captured_warnings[0].message)


def test_update_config_validation_warns_on_unknown_keys(model, captured_warnings):
    """Test that update_config warns on unknown keys."""
    model.update_config(wrong_param="test")

    assert len(captured_warnings) == 1
    assert "Invalid configuration parameters" in str(captured_warnings[0].message)
    assert "wrong_param" in str(captured_warnings[0].message)


@pytest.mark.parametrize(
    ("tool_choice", "expected"),
    [
        (None, {}),
        ({"auto": {}}, {"tool_choice": "auto"}),
        ({"any": {}}, {"tool_choice": "required"}),
        ({"tool": {"name": "calculator"}}, {"tool_choice": {"type": "function", "name": "calculator"}}),
        ({"unknown": {}}, {"tool_choice": "auto"}),  # Test default fallback
    ],
)
def test_format_request_tool_choice(tool_choice, expected):
    """Test that tool_choice is properly formatted for the Responses API."""
    result = OpenAIResponsesModel._format_request_tool_choice(tool_choice)
    assert result == expected


def test_format_request_with_tool_choice(model, messages, tool_specs):
    """Test that tool_choice is properly included in the request."""
    tool_choice = {"tool": {"name": "test_tool"}}
    request = model._format_request(messages, tool_specs, tool_choice=tool_choice)

    assert "tool_choice" in request
    assert request["tool_choice"] == {"type": "function", "name": "test_tool"}


def test_format_request_merges_builtin_tools_with_function_tools(messages, tool_specs):
    """Test that built-in tools from params are merged with function tools."""
    model = OpenAIResponsesModel(
        model_id="gpt-4o",
        params={"tools": [{"type": "web_search"}]},
    )
    request = model._format_request(messages, tool_specs)

    assert request["tools"] == [
        {"type": "web_search"},
        {
            "type": "function",
            "name": "test_tool",
            "description": "A test tool",
            "parameters": {
                "type": "object",
                "properties": {"input": {"type": "string"}},
                "required": ["input"],
            },
        },
    ]


def test_format_request_does_not_mutate_params_tools_across_calls(messages, tool_specs):
    """Repeated _format_request calls must not mutate self.config["params"]["tools"]."""
    model = OpenAIResponsesModel(
        model_id="gpt-4o",
        params={"tools": [{"type": "web_search"}]},
    )

    first = model._format_request(messages, tool_specs)
    second = model._format_request(messages, tool_specs)

    assert second["tools"] == first["tools"]
    assert model.config["params"]["tools"] == [{"type": "web_search"}]


def test_format_request_builtin_tools_without_function_tools(messages):
    """Test that built-in tools from params are preserved when no function tools are provided."""
    model = OpenAIResponsesModel(
        model_id="gpt-4o",
        params={"tools": [{"type": "web_search"}]},
    )
    request = model._format_request(messages)

    assert request["tools"] == [{"type": "web_search"}]


def test_format_request_messages_with_citations_content():
    """Test that citationsContent blocks are converted to text in the request."""
    messages = [
        {"role": "user", "content": [{"text": "search something"}]},
        {
            "role": "assistant",
            "content": [
                {
                    "citationsContent": {
                        "citations": [
                            {
                                "title": "Example",
                                "location": {"web": {"url": "https://example.com", "domain": "example.com"}},
                                "sourceContent": [{"text": "cited text"}],
                            }
                        ],
                        "content": [{"text": "The answer with citations."}],
                    }
                }
            ],
        },
    ]
    formatted = OpenAIResponsesModel._format_request_messages(messages)

    assistant_msg = [m for m in formatted if m.get("role") == "assistant"][0]
    assert assistant_msg == {
        "role": "assistant",
        "content": "The answer with citations.",
    }


def test_format_request_message_content_image_size_limit():
    """Test that oversized images raise ValueError."""
    oversized_data = b"x" * (_MAX_MEDIA_SIZE_BYTES + 1)
    content = {"image": {"format": "png", "source": {"bytes": oversized_data}}}

    with pytest.raises(ValueError, match="Image size .* exceeds maximum"):
        OpenAIResponsesModel._format_request_message_content(content)


def test_format_request_message_content_document_size_limit():
    """Test that oversized documents raise ValueError."""
    oversized_data = b"x" * (_MAX_MEDIA_SIZE_BYTES + 1)
    content = {"document": {"format": "pdf", "name": "large.pdf", "source": {"bytes": oversized_data}}}

    with pytest.raises(ValueError, match="Document size .* exceeds maximum"):
        OpenAIResponsesModel._format_request_message_content(content)


def test_format_request_tool_message_image_size_limit():
    """Test that oversized images in tool results raise ValueError."""
    oversized_data = b"x" * (_MAX_MEDIA_SIZE_BYTES + 1)
    tool_result = {
        "content": [{"image": {"format": "png", "source": {"bytes": oversized_data}}}],
        "status": "success",
        "toolUseId": "c1",
    }

    with pytest.raises(ValueError, match="Image size .* exceeds maximum"):
        OpenAIResponsesModel._format_request_tool_message(tool_result)


def test_format_request_tool_message_document_size_limit():
    """Test that oversized documents in tool results raise ValueError."""
    oversized_data = b"x" * (_MAX_MEDIA_SIZE_BYTES + 1)
    tool_result = {
        "content": [{"document": {"format": "pdf", "name": "large.pdf", "source": {"bytes": oversized_data}}}],
        "status": "success",
        "toolUseId": "c1",
    }

    with pytest.raises(ValueError, match="Document size .* exceeds maximum"):
        OpenAIResponsesModel._format_request_tool_message(tool_result)


def test_openai_version_check():
    """Test that module import fails with old OpenAI SDK version."""
    import importlib

    import strands.models.openai_responses as openai_responses_module

    def mock_old_version(package_name: str) -> str:
        if package_name == "openai":
            return "1.99.0"
        from importlib.metadata import version

        return version(package_name)

    def mock_valid_version(package_name: str) -> str:
        if package_name == "openai":
            return "2.0.0"
        from importlib.metadata import version

        return version(package_name)

    with unittest.mock.patch("importlib.metadata.version", mock_old_version):
        with pytest.raises(ImportError, match="OpenAIResponsesModel requires openai>=2.0.0"):
            importlib.reload(openai_responses_module)

    # Reload with valid version to restore module state
    with unittest.mock.patch("importlib.metadata.version", mock_valid_version):
        importlib.reload(openai_responses_module)


@pytest.mark.parametrize("stateful", [True, False])
def test_stateful(model_id, stateful):
    """Model.stateful reflects the stateful config option."""
    model = OpenAIResponsesModel(model_id=model_id, stateful=stateful)
    assert model.stateful is stateful
    assert model.model_info.capabilities.stateful is stateful


@pytest.mark.parametrize("stateful", [True, False])
def test_stateful_model_info_override_wins_over_the_config_option(model_id, stateful):
    model = OpenAIResponsesModel(
        model_id=model_id,
        stateful=not stateful,
        model_info=ModelInfo(capabilities=ModelCapabilities(stateful=stateful)),
    )

    assert model.stateful is stateful


@pytest.mark.asyncio
async def test_stream_resolves_stateful_once_per_stream_not_once_per_event(openai_client, model_id, agenerator, alist):
    """Resolving the record walks the config, so the stream must not re-read it per event."""
    model = OpenAIResponsesModel(model_id=model_id, stateful=True)
    mock_events = [
        unittest.mock.Mock(type="response.created", response=unittest.mock.Mock(id="resp_abc")),
        *[unittest.mock.Mock(type="response.output_text.delta", delta="x") for _ in range(50)],
        unittest.mock.Mock(type="response.completed", response=unittest.mock.Mock(usage=None)),
    ]
    openai_client.responses.create = unittest.mock.AsyncMock(return_value=agenerator(mock_events))

    with unittest.mock.patch.object(
        OpenAIResponsesModel, "get_config", side_effect=model.config.copy
    ) as mock_get_config:
        await alist(
            model.stream([{"role": "user", "content": [{"text": "hi"}]}], model_state={"response_id": "resp_0"})
        )

    assert mock_get_config.call_count == 1


@pytest.mark.asyncio
async def test_stream_stateful(openai_client, model_id, agenerator, alist):
    """When stateful is enabled, model writes response_id to model_state from response.created."""
    model = OpenAIResponsesModel(model_id=model_id, stateful=True)
    mock_events = [
        unittest.mock.Mock(
            type="response.created",
            response=unittest.mock.Mock(id="resp_abc123"),
        ),
        unittest.mock.Mock(type="response.output_text.delta", delta="Hi"),
        unittest.mock.Mock(
            type="response.completed",
            response=unittest.mock.Mock(
                id="resp_abc123",
                usage=unittest.mock.Mock(input_tokens=10, output_tokens=5, total_tokens=15, input_tokens_details=None),
            ),
        ),
    ]

    openai_client.responses.create = unittest.mock.AsyncMock(return_value=agenerator(mock_events))

    model_state = {"response_id": "resp_previous"}
    events = await alist(
        model.stream(
            [{"role": "user", "content": [{"text": "Hello"}]}],
            model_state=model_state,
        )
    )

    call_kwargs = openai_client.responses.create.call_args[1]
    assert call_kwargs["previous_response_id"] == "resp_previous"

    assert model_state["response_id"] == "resp_abc123"

    metadata_events = [e for e in events if "metadata" in e]
    assert len(metadata_events) == 1
    assert metadata_events[0]["metadata"] == {
        "usage": {"inputTokens": 10, "outputTokens": 5, "totalTokens": 15},
        "metrics": {"latencyMs": 0},
    }


def test_format_request_messages_excludes_reasoning_content(caplog):
    """Test that reasoningContent blocks are filtered from messages with a warning."""
    messages = [
        {
            "content": [{"text": "Hello"}],
            "role": "user",
        },
        {
            "content": [
                {"reasoningContent": {"reasoningText": {"text": "Let me think..."}}},
                {"text": "The answer is 42"},
            ],
            "role": "assistant",
        },
        {
            "content": [{"text": "Thanks"}],
            "role": "user",
        },
    ]

    with caplog.at_level("WARNING"):
        result = OpenAIResponsesModel._format_request_messages(messages)

    assert result == [
        {"role": "user", "content": [{"type": "input_text", "text": "Hello"}]},
        {"role": "assistant", "content": "The answer is 42"},
        {"role": "user", "content": [{"type": "input_text", "text": "Thanks"}]},
    ]
    assert "reasoningContent from another provider or model" in caplog.text


class TestCountTokens:
    """Tests for OpenAIResponsesModel.count_tokens native token counting."""

    @pytest.fixture
    def openai_client(self):
        with unittest.mock.patch.object(strands.models.openai_responses.openai, "AsyncOpenAI") as mock_client_cls:
            mock_client = unittest.mock.AsyncMock()
            mock_client_cls.return_value.__aenter__.return_value = mock_client
            yield mock_client

    @pytest.fixture
    def model(self, openai_client):
        _ = openai_client
        return OpenAIResponsesModel(model_id="gpt-4o", use_native_token_count=True)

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
    async def test_native_count_tokens_success(self, model, openai_client, messages):
        mock_response = unittest.mock.AsyncMock()
        mock_response.input_tokens = 42
        openai_client.responses.input_tokens.count.return_value = mock_response

        result = await model.count_tokens(messages=messages)

        assert result == 42
        openai_client.responses.input_tokens.count.assert_called_once()

    @pytest.mark.asyncio
    async def test_native_count_tokens_with_system_prompt(self, model, openai_client, messages):
        mock_response = unittest.mock.AsyncMock()
        mock_response.input_tokens = 55
        openai_client.responses.input_tokens.count.return_value = mock_response

        result = await model.count_tokens(messages=messages, system_prompt="Be helpful.")

        assert result == 55
        call_kwargs = openai_client.responses.input_tokens.count.call_args[1]
        assert call_kwargs["instructions"] == "Be helpful."

    @pytest.mark.asyncio
    async def test_native_count_tokens_with_tool_specs(self, model, openai_client, messages, tool_specs):
        mock_response = unittest.mock.AsyncMock()
        mock_response.input_tokens = 100
        openai_client.responses.input_tokens.count.return_value = mock_response

        result = await model.count_tokens(messages=messages, tool_specs=tool_specs)

        assert result == 100
        call_kwargs = openai_client.responses.input_tokens.count.call_args[1]
        assert "tools" in call_kwargs

    @pytest.mark.asyncio
    async def test_stream_and_store_stripped(self, model, openai_client, messages):
        mock_response = unittest.mock.AsyncMock()
        mock_response.input_tokens = 10
        openai_client.responses.input_tokens.count.return_value = mock_response

        await model.count_tokens(messages=messages)

        call_kwargs = openai_client.responses.input_tokens.count.call_args[1]
        assert "stream" not in call_kwargs
        assert "store" not in call_kwargs

    @pytest.mark.asyncio
    async def test_fallback_on_api_error(self, model, openai_client, messages):
        openai_client.responses.input_tokens.count.side_effect = openai.APIError(
            message="Unsupported", request=unittest.mock.MagicMock(), body=None
        )

        result = await model.count_tokens(messages=messages)

        assert isinstance(result, int)
        assert result >= 0

    @pytest.mark.asyncio
    async def test_fallback_on_generic_exception(self, model, openai_client, messages):
        openai_client.responses.input_tokens.count.side_effect = RuntimeError("Connection failed")

        result = await model.count_tokens(messages=messages)

        assert isinstance(result, int)
        assert result >= 0

    @pytest.mark.asyncio
    async def test_fallback_logs_debug(self, model, openai_client, messages, caplog):
        import logging

        openai_client.responses.input_tokens.count.side_effect = RuntimeError("API down")

        with caplog.at_level(logging.DEBUG, logger="strands.models.openai_responses"):
            await model.count_tokens(messages=messages)

        assert any("native token counting failed" in record.message for record in caplog.records)

    @pytest.mark.asyncio
    async def test_skip_native_api_when_use_native_token_count_false(self, openai_client, messages):
        _ = openai_client
        model = OpenAIResponsesModel(model_id="gpt-4o", use_native_token_count=False)

        result = await model.count_tokens(messages=messages)

        openai_client.responses.input_tokens.count.assert_not_called()
        assert isinstance(result, int)
        assert result >= 0

    @pytest.mark.asyncio
    async def test_skip_native_api_by_default(self, openai_client, messages):
        _ = openai_client
        model = OpenAIResponsesModel(model_id="gpt-4o")

        result = await model.count_tokens(messages=messages)

        openai_client.responses.input_tokens.count.assert_not_called()
        assert isinstance(result, int)
        assert result >= 0


# =============================================================================
# Bedrock Mantle (bedrock_mantle_config) integration with OpenAIResponsesModel
# =============================================================================


class TestOpenAIResponsesModelBedrockMantleConfig:
    @pytest.fixture
    def mock_provide_token(self):
        with unittest.mock.patch("aws_bedrock_token_generator.provide_token") as mock:
            mock.return_value = "bedrock-api-key-deadbeef&Version=1"
            yield mock

    def test_bedrock_mantle_config_sets_base_url_and_api_key(self, openai_client, mock_provide_token):
        _ = openai_client
        model = OpenAIResponsesModel(model_id="openai.gpt-oss-120b", bedrock_mantle_config={"region": "us-east-1"})
        resolved = model._resolve_client_args()
        assert resolved["base_url"] == "https://bedrock-mantle.us-east-1.api.aws/v1"
        assert resolved["api_key"] == "bedrock-api-key-deadbeef&Version=1"
        mock_provide_token.assert_called_once_with(region="us-east-1")

    def test_bedrock_mantle_config_uses_openai_path_for_gpt5(self, openai_client, mock_provide_token):
        """gpt-5.* models are routed through the /openai/v1 Mantle path."""
        _ = openai_client
        _ = mock_provide_token
        model = OpenAIResponsesModel(model_id="openai.gpt-5.4", bedrock_mantle_config={"region": "us-east-1"})
        resolved = model._resolve_client_args()
        assert resolved["base_url"] == "https://bedrock-mantle.us-east-1.api.aws/openai/v1"

    @pytest.mark.parametrize(
        ("model_id", "expected_path"),
        [
            # Regression for #3654: Mantle rejects the wrong base path with HTTP 400
            # validation_error. The affected ids use /openai/v1; controls below pin /v1.
            ("xai.grok-4.3", "/openai/v1"),
            ("google.gemma-4-31b", "/openai/v1"),
            ("openai.gpt-5.6-terra", "/openai/v1"),
            ("openai.gpt-6-astra", "/openai/v1"),
            ("openai.gpt-6.1-sol", "/openai/v1"),
            # Gemma 3 is served from /v1 while Gemma 4 is not, so `google.` cannot be a prefix.
            ("google.gemma-3-27b-it", "/v1"),
            ("openai.gpt-oss-120b", "/v1"),
        ],
    )
    def test_bedrock_mantle_config_base_path_per_model(
        self, model_id, expected_path, openai_client, mock_provide_token
    ):
        """Each Mantle model resolves to the base path it is actually served from."""
        _ = openai_client
        _ = mock_provide_token
        model = OpenAIResponsesModel(model_id=model_id, bedrock_mantle_config={"region": "us-east-1"})

        resolved = model._resolve_client_args()
        assert resolved["base_url"] == f"https://bedrock-mantle.us-east-1.api.aws{expected_path}"

    @pytest.mark.parametrize(
        ("model_id", "expected_path"),
        [
            # Point releases within a verified line, beyond the verified catalog.
            ("xai.grok-4.9", "/openai/v1"),
            ("openai.gpt-5.9-unreleased", "/openai/v1"),
            ("openai.gpt-6-nova", "/openai/v1"),
            ("openai.gpt-6.1-sol", "/openai/v1"),
            # New lines the prefixes deliberately do not cover.
            ("xai.grok-5", "/v1"),
            ("xai.grok-5-preview", "/v1"),
            ("openai.gpt-6oss-20b", "/v1"),
        ],
    )
    def test_bedrock_mantle_config_unverified_ids(self, model_id, expected_path, openai_client, mock_provide_token):
        """Ids beyond the verified catalog, through the Responses model (shares _resolve_mantle_base_path)."""
        _ = openai_client
        _ = mock_provide_token
        model = OpenAIResponsesModel(model_id=model_id, bedrock_mantle_config={"region": "us-east-1"})

        resolved = model._resolve_client_args()
        assert resolved["base_url"] == f"https://bedrock-mantle.us-east-1.api.aws{expected_path}"

    def test_bedrock_mantle_config_forwards_credentials_provider_and_expiry(self, openai_client, mock_provide_token):
        _ = openai_client
        from datetime import timedelta

        provider = unittest.mock.Mock()
        model = OpenAIResponsesModel(
            model_id="openai.gpt-oss-120b",
            bedrock_mantle_config={
                "region": "us-west-2",
                "credentials_provider": provider,
                "expiry": timedelta(minutes=15),
            },
        )
        model._resolve_client_args()
        mock_provide_token.assert_called_once_with(
            region="us-west-2",
            aws_credentials_provider=provider,
            expiry=timedelta(minutes=15),
        )

    def test_bedrock_mantle_config_mints_token_per_request(self, openai_client, mock_provide_token):
        _ = openai_client
        model = OpenAIResponsesModel(model_id="openai.gpt-oss-120b", bedrock_mantle_config={"region": "us-east-1"})
        model._resolve_client_args()
        model._resolve_client_args()
        assert mock_provide_token.call_count == 2

    def test_bedrock_mantle_config_merges_with_client_args(self, openai_client, mock_provide_token):
        """bedrock_mantle_config composes with client_args; transport options are preserved."""
        _ = openai_client
        sentinel_http_client = unittest.mock.Mock()
        model = OpenAIResponsesModel(
            model_id="openai.gpt-oss-120b",
            client_args={
                "timeout": 42,
                "http_client": sentinel_http_client,
            },
            bedrock_mantle_config={"region": "us-east-1"},
        )
        resolved = model._resolve_client_args()
        assert resolved["base_url"] == "https://bedrock-mantle.us-east-1.api.aws/v1"
        assert resolved["api_key"] == "bedrock-api-key-deadbeef&Version=1"
        assert resolved["timeout"] == 42
        assert resolved["http_client"] is sentinel_http_client

    def test_bedrock_mantle_config_rejects_base_url_in_client_args(self, openai_client):
        """client_args must not contain base_url or api_key when bedrock_mantle_config is set."""
        _ = openai_client
        with pytest.raises(ValueError, match="client_args must not contain"):
            OpenAIResponsesModel(
                model_id="openai.gpt-oss-120b",
                client_args={"api_key": "should-not-be-here"},
                bedrock_mantle_config={"region": "us-east-1"},
            )

    def test_bedrock_mantle_config_requires_region(self, openai_client):
        """bedrock_mantle_config raises when no region can be resolved from config, session, or env."""
        _ = openai_client
        with (
            unittest.mock.patch("boto3.Session") as mock_session_cls,
            unittest.mock.patch.dict(os.environ, {}, clear=True),
        ):
            mock_session_cls.return_value.region_name = None
            model = OpenAIResponsesModel(model_id="openai.gpt-oss-120b", bedrock_mantle_config={})
            with pytest.raises(ValueError, match="Could not resolve an AWS region"):
                model._resolve_client_args()

    def test_bedrock_mantle_config_region_resolved_from_boto3_default(self, openai_client, mock_provide_token):
        """When region is omitted, the default boto3 session chain resolves it."""
        _ = openai_client
        with unittest.mock.patch("boto3.Session") as mock_session_cls:
            mock_session_cls.return_value.region_name = "eu-west-1"
            model = OpenAIResponsesModel(model_id="openai.gpt-oss-120b", bedrock_mantle_config={})
            resolved = model._resolve_client_args()

        assert resolved["base_url"] == "https://bedrock-mantle.eu-west-1.api.aws/v1"
        mock_provide_token.assert_called_once_with(region="eu-west-1")

    def test_bedrock_mantle_config_region_resolved_from_boto_session(self, openai_client, mock_provide_token):
        """An explicit ``boto_session`` supplies the region when ``region`` is omitted."""
        _ = openai_client
        session = unittest.mock.Mock()
        session.region_name = "ap-southeast-2"
        model = OpenAIResponsesModel(
            model_id="openai.gpt-oss-120b",
            bedrock_mantle_config={"boto_session": session},
        )

        resolved = model._resolve_client_args()

        assert resolved["base_url"] == "https://bedrock-mantle.ap-southeast-2.api.aws/v1"
        mock_provide_token.assert_called_once_with(region="ap-southeast-2")

    @pytest.mark.parametrize("region", ["x@attacker.com:443/#", "us-east-1\n", "us-east-1/"])
    def test_bedrock_mantle_config_rejects_malformed_region(self, openai_client, mock_provide_token, region):
        """A malformed region is rejected before a token is minted or a URL is built."""
        _ = openai_client
        model = OpenAIResponsesModel(model_id="openai.gpt-oss-120b", bedrock_mantle_config={"region": region})
        with pytest.raises(ValueError, match="invalid AWS region"):
            model._resolve_client_args()
        # Validation must precede token minting so no bearer token is ever sent toward the host.
        mock_provide_token.assert_not_called()

    def test_bedrock_mantle_config_wraps_token_failures_with_context(self, openai_client, mock_provide_token):
        """provide_token failures are wrapped in a RuntimeError with actionable context."""
        _ = openai_client
        mock_provide_token.side_effect = RuntimeError("no credentials in chain")
        model = OpenAIResponsesModel(model_id="openai.gpt-oss-120b", bedrock_mantle_config={"region": "us-east-1"})
        with pytest.raises(RuntimeError, match="Amazon Bedrock bearer token.*us-east-1"):
            model._resolve_client_args()

    @pytest.mark.parametrize(
        "model_id",
        [
            # Cross-Region inference profile ids.
            "global.openai.gpt-5.6-luna",
            "us.openai.gpt-5.6-sol",
            "us-gov.openai.gpt-5.6-terra",
            # A foundation-model id resolves to the same fixed path.
            "openai.gpt-oss-120b",
        ],
    )
    def test_bedrock_mantle_config_endpoint_runtime_base_url(self, model_id, openai_client, mock_provide_token):
        """endpoint='bedrock-runtime' resolves to the fixed /openai/v1 base path."""
        _ = openai_client
        model = OpenAIResponsesModel(
            model_id=model_id,
            bedrock_mantle_config={"endpoint": "bedrock-runtime", "region": "ap-northeast-1"},
        )

        resolved = model._resolve_client_args()

        assert resolved["base_url"] == "https://bedrock-runtime.ap-northeast-1.amazonaws.com/openai/v1"
        assert resolved["api_key"] == "bedrock-api-key-deadbeef&Version=1"
        mock_provide_token.assert_called_once_with(region="ap-northeast-1")

    @pytest.mark.parametrize(
        ("model_id", "expected_url"),
        [
            ("openai.gpt-oss-120b", "https://bedrock-mantle.us-east-1.api.aws/v1"),
            ("openai.gpt-5.6-luna", "https://bedrock-mantle.us-east-1.api.aws/openai/v1"),
        ],
    )
    def test_bedrock_mantle_config_endpoint_mantle_is_the_default(
        self, model_id, expected_url, openai_client, mock_provide_token
    ):
        """An explicit endpoint='bedrock-mantle' resolves exactly like omitting the key."""
        _ = openai_client
        _ = mock_provide_token
        explicit = OpenAIResponsesModel(
            model_id=model_id, bedrock_mantle_config={"endpoint": "bedrock-mantle", "region": "us-east-1"}
        )
        default = OpenAIResponsesModel(model_id=model_id, bedrock_mantle_config={"region": "us-east-1"})

        assert explicit._resolve_client_args()["base_url"] == expected_url
        assert default._resolve_client_args()["base_url"] == expected_url

    @pytest.mark.parametrize("endpoint", ["bedrock-runtime ", "runtime", "Bedrock-Runtime", "", None])
    def test_bedrock_mantle_config_endpoint_rejects_unknown_value(self, endpoint, openai_client, mock_provide_token):
        """An unknown endpoint fails loudly, before a token is minted."""
        _ = openai_client
        model = OpenAIResponsesModel(
            model_id="openai.gpt-oss-120b",
            bedrock_mantle_config={"endpoint": endpoint, "region": "us-east-1"},
        )

        with pytest.raises(ValueError, match="Unknown Bedrock endpoint"):
            model._resolve_client_args()
        mock_provide_token.assert_not_called()

    def test_bedrock_mantle_config_endpoint_runtime_merges_with_client_args(self, openai_client, mock_provide_token):
        """endpoint='bedrock-runtime' composes with client_args the same way Mantle does."""
        _ = openai_client
        _ = mock_provide_token
        model = OpenAIResponsesModel(
            model_id="global.openai.gpt-5.6-luna",
            client_args={"timeout": 42},
            bedrock_mantle_config={"endpoint": "bedrock-runtime", "region": "us-west-2"},
        )

        resolved = model._resolve_client_args()

        assert resolved["base_url"] == "https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1"
        assert resolved["timeout"] == 42

    def test_bedrock_mantle_config_endpoint_runtime_requires_region(self, openai_client, mock_provide_token):
        """A missing region is rejected on bedrock-runtime too, before a token is minted."""
        _ = openai_client
        with (
            unittest.mock.patch("boto3.Session") as mock_session_cls,
            unittest.mock.patch.dict(os.environ, {}, clear=True),
        ):
            mock_session_cls.return_value.region_name = None
            model = OpenAIResponsesModel(
                model_id="global.openai.gpt-5.6-luna", bedrock_mantle_config={"endpoint": "bedrock-runtime"}
            )
            # The Region lists differ per endpoint, so the message points at the right one.
            with pytest.raises(ValueError, match="Could not resolve an AWS region.*endpoints-region-availability"):
                model._resolve_client_args()
        mock_provide_token.assert_not_called()


def test_format_request_logs_skipped_blocks_once_per_request(model, caplog):
    caplog.set_level(logging.WARNING, logger="strands.models.openai_responses")
    s3_image = {"image": {"format": "png", "source": {"location": {"type": "s3", "uri": "s3://bucket/key.png"}}}}
    messages = []
    for turn in range(3):
        messages.append({"role": "user", "content": [{"text": "look"}, s3_image, {"cachePoint": {"type": "default"}}]})
        messages.append({"role": "assistant", "content": [{"text": f"answer {turn}"}]})

    model._format_request(messages)

    messages_logged = [record.getMessage() for record in caplog.records]
    assert len(messages_logged) == 2
    assert "count=<3> | Location sources are not supported by OpenAI Responses" in messages_logged[0]
    assert "count=<3> | cachePoint content block is not supported by OpenAI Responses" in messages_logged[1]


def test_format_request_logs_skipped_blocks_once_per_request_with_message_cache_checkpoints(caplog):
    caplog.set_level(logging.WARNING, logger="strands.models.openai_responses")
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig())
    s3_image = {"image": {"format": "png", "source": {"location": {"type": "s3", "uri": "s3://bucket/key.png"}}}}
    messages = []
    for turn in range(3):
        messages.append({"role": "user", "content": [{"text": "look"}, s3_image]})
        messages.append({"role": "assistant", "content": [{"text": f"answer {turn}"}]})

    request = model._format_request(messages)

    assert request["prompt_cache_options"] == {"mode": "explicit"}
    messages_logged = [record.getMessage() for record in caplog.records]
    assert len(messages_logged) == 1
    assert "count=<3> | Location sources are not supported by OpenAI Responses" in messages_logged[0]


@pytest.mark.parametrize(
    ("model_id", "prompt_caching", "enabled"),
    [
        # Listed with promptCaching "cachePoints".
        ("gpt-5.6", None, True),
        ("gpt-6.1-terra", None, True),
        ("openai.gpt-6.1-sol", None, True),
        # Listed without cache points, or not listed at all: no id-based inference.
        ("gpt-5.5", None, False),
        ("openai.gpt-6.1-terra", None, False),
        ("gpt-7-nova", None, False),
        # A model_info override wins over the data.
        ("gpt-6-sol", "auto", False),
        ("gpt-6-sol", "unsupported", False),
        ("my-finetune", "cache_points", True),
    ],
)
def test_message_cache_follows_model_info(model_id, prompt_caching, enabled, messages):
    model_info = ModelInfo(capabilities=ModelCapabilities(prompt_caching=prompt_caching)) if prompt_caching else None
    model = OpenAIResponsesModel(model_id=model_id, cache_config=CacheConfig(), model_info=model_info)
    request = model._format_request(messages)

    checkpoint = {"mode": "explicit"} if enabled else None
    assert request["input"] == _text_input("test", checkpoint)
    assert request.get("prompt_cache_options") == ({"mode": "explicit"} if enabled else None)


@pytest.mark.parametrize("cache_config", [None, CacheConfig(messages_ttl=False)])
def test_message_cache_opt_out_keeps_original_shape(cache_config, captured_warnings):
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=cache_config)
    messages = [
        {
            "role": "user",
            "content": [
                {"toolResult": {"toolUseId": "c1", "status": "success", "content": [{"text": "result"}]}},
                {"text": "temporary"},
            ],
        }
    ]
    request = model._format_request(messages, dynamic_trailing_blocks=1)

    assert request["input"] == OpenAIResponsesModel._format_request_messages(messages)
    assert "prompt_cache_options" not in request
    # messages_ttl gates checkpoints on this model, so it is not reported as having no effect.
    assert not captured_warnings


@pytest.mark.parametrize("options", [{"mode": "implicit", "ttl": "30m"}, {"mode": "explicit"}, {"ttl": "30m"}])
def test_message_cache_preserves_native_options(options, messages):
    params = {"prompt_cache_options": options}
    original = copy.deepcopy(params)
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig(), params=params)

    request = model._format_request(messages)

    assert request["prompt_cache_options"] == {"mode": "explicit", **options}
    assert params == original
    assert model.config["params"] == original


def _text_input(text, checkpoint=None):
    """Expected input for a one-text user message, with ``checkpoint`` as its breakpoint when given."""
    part = {"type": "input_text", "text": text}
    if checkpoint is not None:
        part["prompt_cache_breakpoint"] = checkpoint
    return [{"role": "user", "content": [part]}]


@pytest.mark.parametrize(
    ("cache_config", "params", "checkpoint", "options"),
    [
        (CacheConfig(messages_ttl="12h"), {}, {"mode": "explicit", "ttl": "12h"}, {"mode": "explicit"}),
        (CacheConfig(ttl="12h"), {}, {"mode": "explicit"}, {"mode": "explicit", "ttl": "12h"}),
        (
            CacheConfig(ttl="12h", messages_ttl="30m"),
            {},
            {"mode": "explicit", "ttl": "30m"},
            {"mode": "explicit", "ttl": "12h"},
        ),
        # A caller-supplied lifetime wins over the configured one.
        (
            CacheConfig(ttl="12h"),
            {"prompt_cache_options": {"ttl": "30m"}},
            {"mode": "explicit"},
            {"mode": "explicit", "ttl": "30m"},
        ),
    ],
)
def test_message_cache_maps_cache_lifetimes(cache_config, params, checkpoint, options, messages, captured_warnings):
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=cache_config, params=params)
    request = model._format_request(messages)

    assert request["input"] == _text_input("test", checkpoint)
    assert request["prompt_cache_options"] == options
    assert "prompt_cache_retention" not in request
    assert not captured_warnings


def test_message_cache_lifetime_ttl_applies_without_checkpoints(messages, captured_warnings):
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig(ttl="12h", messages_ttl=False))
    request = model._format_request(messages)

    assert request["input"] == _text_input("test")
    assert request["prompt_cache_options"] == {"ttl": "12h"}
    assert not captured_warnings


def test_message_cache_ignores_and_warns_on_invalid_messages_ttl(messages):
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig(messages_ttl="1h"))

    with pytest.warns(UserWarning, match="not an openai cache lifetime"):
        request = model._format_request(messages)

    assert request["input"] == _text_input("test", {"mode": "explicit"})
    assert request["prompt_cache_options"] == {"mode": "explicit"}


def test_message_cache_keeps_retention_literal_ttl(messages, captured_warnings):
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig(ttl="24h"))
    request = model._format_request(messages)

    assert request["prompt_cache_retention"] == "24h"
    assert request["prompt_cache_options"] == {"mode": "explicit"}
    assert not captured_warnings


def test_cache_lifetime_ttl_is_ignored_and_warned_without_cache_points(messages):
    model = OpenAIResponsesModel(model_id="gpt-5.5", cache_config=CacheConfig(ttl="12h", messages_ttl="12h"))

    with pytest.warns(UserWarning, match="not an openai retention value") as record:
        request = model._format_request(messages)

    assert request["input"] == _text_input("test")
    assert "prompt_cache_options" not in request
    assert "prompt_cache_retention" not in request
    # Without cache points, messages_ttl is reported as having no effect.
    assert any("messages_ttl" in str(warning.message) for warning in record)


@pytest.mark.parametrize(
    "cache_config",
    [
        CacheConfig(),
        # "anthropic" means SDK-placed cache points, the same mechanism as these checkpoints.
        CacheConfig(strategy="anthropic"),
        CacheConfig(messages_ttl=True),
        CacheConfig(cache_key=False),
    ],
)
def test_message_cache_places_checkpoints_without_warnings(cache_config, captured_warnings):
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=cache_config)
    request = model._format_request([{"role": "user", "content": [{"text": "durable"}]}])

    assert request["prompt_cache_options"] == {"mode": "explicit"}
    assert request["input"] == _text_input("durable", {"mode": "explicit"})
    assert not captured_warnings


def test_message_cache_excludes_multiple_temporary_blocks_without_mutation():
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig())
    messages = [
        {
            "role": "user",
            "content": [
                {"text": "durable"},
                {"text": "temporary one"},
                {"text": "temporary two"},
            ],
        }
    ]
    original = copy.deepcopy(messages)
    request = model._format_request(messages, dynamic_trailing_blocks=2)

    assert request["input"] == [
        {
            "role": "user",
            "content": [
                {"type": "input_text", "text": "durable", "prompt_cache_breakpoint": {"mode": "explicit"}},
                {"type": "input_text", "text": "temporary one"},
                {"type": "input_text", "text": "temporary two"},
            ],
        }
    ]
    assert messages == original
    assert model._format_request(messages, dynamic_trailing_blocks=2) == request


def test_message_cache_retains_stable_prefix_after_user_turn_becomes_history():
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig())
    first = model._format_request(
        [{"role": "user", "content": [{"text": "durable one"}, {"text": "temporary one"}]}],
        dynamic_trailing_blocks=1,
    )
    second = model._format_request(
        [
            {"role": "user", "content": [{"text": "durable one"}]},
            {"role": "assistant", "content": [{"text": "answer"}]},
            {"role": "user", "content": [{"text": "durable two"}, {"text": "temporary two"}]},
        ],
        dynamic_trailing_blocks=1,
    )

    checkpoint = {"mode": "explicit"}
    assert first["input"] == [
        {
            "role": "user",
            "content": [
                {"type": "input_text", "text": "durable one", "prompt_cache_breakpoint": checkpoint},
                {"type": "input_text", "text": "temporary one"},
            ],
        }
    ]
    assert second["input"] == [
        *_text_input("durable one", checkpoint),
        {"role": "assistant", "content": "answer"},
        {
            "role": "user",
            "content": [
                {"type": "input_text", "text": "durable two", "prompt_cache_breakpoint": checkpoint},
                {"type": "input_text", "text": "temporary two"},
            ],
        },
    ]


def test_message_cache_tool_result_prefix_survives_replay_with_multiple_tools():
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig())
    durable = [
        {
            "role": "user",
            "content": [
                {"toolResult": {"toolUseId": "c1", "status": "success", "content": [{"json": {"value": "一"}}]}},
                {"text": "durable explanation"},
                {"toolResult": {"toolUseId": "c2", "status": "success", "content": [{"text": "second result"}]}},
            ],
        }
    ]
    injected = copy.deepcopy(durable)
    injected[0]["content"].extend([{"text": "temporary one"}, {"text": "temporary two"}])
    original = copy.deepcopy(injected)
    first = model._format_request(injected, dynamic_trailing_blocks=2)
    second = model._format_request(
        durable
        + [
            {"role": "assistant", "content": [{"text": "answer"}]},
            {"role": "user", "content": [{"text": "next"}]},
        ]
    )

    checkpoint = {"mode": "explicit"}
    assert first["input"][:2] == second["input"][:2]
    assert first["input"][2]["content"][0] == second["input"][2]["content"][0]
    assert first["input"] == [
        {
            "type": "function_call_output",
            "call_id": "c1",
            "output": [{"type": "input_text", "text": '{"value": "一"}'}],
        },
        {
            "type": "function_call_output",
            "call_id": "c2",
            "output": [{"type": "input_text", "text": "second result"}],
        },
        {
            "role": "user",
            "content": [
                {"type": "input_text", "text": "durable explanation", "prompt_cache_breakpoint": checkpoint},
                {"type": "input_text", "text": "temporary one"},
                {"type": "input_text", "text": "temporary two"},
            ],
        },
    ]
    assert injected == original


def test_message_cache_retains_all_historical_durable_endpoints():
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig())
    messages = []
    for index in range(6):
        messages.extend(
            [
                {"role": "user", "content": [{"text": f"user {index}"}]},
                {"role": "assistant", "content": [{"text": f"assistant {index}"}]},
            ]
        )
    earlier = model._format_request(messages[:6])
    request = model._format_request(messages)

    tru_checkpoints = [
        item["content"][0]["text"]
        for item in request["input"]
        if item["role"] == "user" and "prompt_cache_breakpoint" in item["content"][0]
    ]
    exp_checkpoints = [f"user {index}" for index in range(6)]
    assert tru_checkpoints == exp_checkpoints
    assert request["input"][: len(earlier["input"])] == earlier["input"]


@pytest.mark.parametrize("dynamic_trailing_blocks", [1, 5])
def test_message_cache_temporary_only_turn_has_no_checkpoint(dynamic_trailing_blocks):
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig())
    request = model._format_request(
        [{"role": "user", "content": [{"text": "temporary"}]}],
        dynamic_trailing_blocks=dynamic_trailing_blocks,
    )
    assert request["input"] == [{"role": "user", "content": [{"type": "input_text", "text": "temporary"}]}]
    # No checkpoint must not fall back to implicitly caching an entirely temporary request.
    assert request["prompt_cache_options"] == {"mode": "explicit"}


def test_message_cache_marks_trailing_durable_media_and_skips_cache_points(caplog):
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig())
    request = model._format_request(
        [
            {
                "role": "user",
                "content": [
                    {"text": "durable"},
                    {"cachePoint": {"type": "default"}},
                    {"image": {"format": "png", "source": {"bytes": b"image"}}},
                    {"text": "temporary"},
                ],
            }
        ],
        dynamic_trailing_blocks=1,
    )

    assert request["input"][0]["content"] == [
        {"type": "input_text", "text": "durable"},
        {
            "type": "input_image",
            "image_url": "data:image/png;base64,aW1hZ2U=",
            "prompt_cache_breakpoint": {"mode": "explicit"},
        },
        {"type": "input_text", "text": "temporary"},
    ]
    assert "cachePoint content block is not supported" in caplog.text


def test_message_cache_marks_media_only_tool_output_and_empty_history_has_no_checkpoints():
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig())
    request = model._format_request(
        [
            {"role": "assistant", "content": [{"text": "calling tool"}]},
            {
                "role": "user",
                "content": [
                    {
                        "toolResult": {
                            "toolUseId": "c1",
                            "status": "success",
                            "content": [{"image": {"format": "png", "source": {"bytes": b"image"}}}],
                        }
                    },
                    {"text": "temporary"},
                ],
            },
        ],
        dynamic_trailing_blocks=1,
    )

    assert request["prompt_cache_options"] == {"mode": "explicit"}
    assert request["input"][1]["output"] == [
        {
            "type": "input_image",
            "image_url": "data:image/png;base64,aW1hZ2U=",
            "prompt_cache_breakpoint": {"mode": "explicit"},
        }
    ]
    assert request["input"][2] == {"role": "user", "content": [{"type": "input_text", "text": "temporary"}]}
    assert model._format_request([])["input"] == []


def test_message_cache_preserves_stateful_response_chaining():
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig(), stateful=True)
    model_state = {"response_id": "previous"}
    request = model._format_request(
        [{"role": "user", "content": [{"text": "durable"}, {"text": "temporary"}]}],
        model_state=model_state,
        dynamic_trailing_blocks=1,
    )

    assert request["store"] is True
    assert request["previous_response_id"] == "previous"
    assert model_state == {"response_id": "previous"}
    assert request["input"] == [
        {
            "role": "user",
            "content": [
                {"type": "input_text", "text": "durable", "prompt_cache_breakpoint": {"mode": "explicit"}},
                {"type": "input_text", "text": "temporary"},
            ],
        }
    ]


@pytest.mark.parametrize(
    ("block", "part"),
    [
        (
            {"image": {"format": "png", "source": {"bytes": b"image"}}},
            {"type": "input_image", "image_url": "data:image/png;base64,aW1hZ2U="},
        ),
        (
            {"document": {"format": "pdf", "name": "doc", "source": {"bytes": b"pdf"}}},
            {"type": "input_file", "filename": "doc.pdf", "file_data": "data:application/pdf;base64,cGRm"},
        ),
    ],
)
def test_message_cache_marks_durable_media_only_input(block, part):
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig())
    request = model._format_request([{"role": "user", "content": [block]}])

    assert request["prompt_cache_options"] == {"mode": "explicit"}
    assert request["input"] == [
        {"role": "user", "content": [{**part, "prompt_cache_breakpoint": {"mode": "explicit"}}]}
    ]


def test_message_cache_without_input_parts_preserves_implicit_caching():
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig())
    messages = [{"role": "assistant", "content": [{"text": "hello"}]}]
    request = model._format_request(messages)

    assert "prompt_cache_options" not in request
    assert "prompt_cache_breakpoint" not in str(request)
    assert request["input"] == model._format_request_messages(messages)


def test_message_cache_dynamic_tail_skips_unsupported_blocks(caplog):
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig())
    request = model._format_request(
        [
            {
                "role": "user",
                "content": [
                    {"text": "durable"},
                    {"text": "temporary"},
                    {"cachePoint": {"type": "default"}},
                    {"reasoningContent": {"reasoningText": {"text": "thinking"}}},
                ],
            }
        ],
        dynamic_trailing_blocks=3,
    )

    assert request["input"] == [
        {
            "role": "user",
            "content": [
                {"type": "input_text", "text": "durable", "prompt_cache_breakpoint": {"mode": "explicit"}},
                {"type": "input_text", "text": "temporary"},
            ],
        }
    ]
    assert "cachePoint content block is not supported" in caplog.text
    assert "reasoningContent from another provider or model" in caplog.text


_DEVELOPER_PROMPT = {"role": "developer", "content": [{"type": "input_text", "text": "Be precise."}]}


_INSTRUCTIONS = {"instructions": "Be precise."}


@pytest.mark.parametrize(
    ("model_id", "config", "exp_leading_input", "exp_fields"),
    [
        ("gpt-6.2-sol", {}, [_DEVELOPER_PROMPT], {}),
        ("openai.gpt-6.2-astra", {"cache_config": CacheConfig()}, [_DEVELOPER_PROMPT], {}),
        ("gpt-6.1-sol", {"cache_config": CacheConfig()}, [], _INSTRUCTIONS),
        ("gpt-6.2-sol", {"stateful": True}, [], _INSTRUCTIONS),
        ("gpt-6.2-sol", {"params": {"input": [{"role": "user", "content": "native input"}]}}, [], _INSTRUCTIONS),
    ],
)
def test_format_request_sends_system_prompt_as_developer_message_where_instructions_never_cache(
    model_id, config, exp_leading_input, exp_fields
):
    """Guards against https://github.com/strands-agents/harness-sdk/issues/6367: GPT-6.2 never caches instructions."""
    model = OpenAIResponsesModel(model_id=model_id, **config)
    messages = [{"role": "user", "content": [{"text": "hello"}]}]
    base_request = model._format_request(messages)

    tru_request = model._format_request(messages, system_prompt="Be precise.")
    exp_request = {**base_request, **exp_fields, "input": [*exp_leading_input, *base_request["input"]]}
    assert tru_request == exp_request


def test_message_cache_leaves_native_input_override_under_caller_control():
    params = {"input": [{"role": "user", "content": "native input"}]}
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig(), params=params)
    request = model._format_request([{"role": "user", "content": [{"text": "not sent"}]}])

    assert request["input"] == params["input"]
    assert "prompt_cache_options" not in request
    assert params == {"input": [{"role": "user", "content": "native input"}]}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("extra_body", "expected_extra_body"),
    [
        ({}, {"prompt_cache_options": {"mode": "explicit"}}),
        ({"other": True}, {"prompt_cache_options": {"mode": "explicit"}, "other": True}),
        ({"prompt_cache_options": {"mode": "implicit"}}, {"prompt_cache_options": {"mode": "implicit"}}),
        ({"prompt_cache_options": {"ttl": "12h"}}, {"prompt_cache_options": {"mode": "explicit", "ttl": "12h"}}),
    ],
)
async def test_message_cache_works_with_older_client_create_signature(
    openai_client, alist, extra_body, expected_extra_body
):
    params = {"extra_body": extra_body}
    original = copy.deepcopy(params)
    calls = []

    # Models the pre-prompt_cache_options signature: no catch-all kwargs accepting new fields.
    async def create(*, model, input, stream, store, include, extra_body):
        calls.append({"input": input, "extra_body": extra_body})

        async def events():
            yield SimpleNamespace(type="response.output_text.delta", delta="OK")

        return events()

    openai_client.responses.create.side_effect = create
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig(), params=params)
    await alist(
        model.stream(
            [{"role": "user", "content": [{"text": "durable"}, {"text": "temporary"}]}], dynamic_trailing_blocks=1
        )
    )

    assert calls[0]["extra_body"] == expected_extra_body
    assert calls[0]["input"] == [
        {
            "role": "user",
            "content": [
                {"type": "input_text", "text": "durable", "prompt_cache_breakpoint": {"mode": "explicit"}},
                {"type": "input_text", "text": "temporary"},
            ],
        }
    ]
    assert model.config["params"] == original


@pytest.mark.asyncio
async def test_message_cache_structured_output_works_with_older_client_parse_signature(openai_client, alist):
    calls = []

    class Output(pydantic.BaseModel):
        name: str

    # Models the pre-prompt_cache_options signature: no catch-all kwargs accepting new fields.
    async def parse(*, model, input, store, include, text_format, extra_body=None):
        calls.append({"input": input, "extra_body": extra_body})
        return SimpleNamespace(output_parsed=text_format(name="ok"))

    openai_client.responses.parse.side_effect = parse
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig())
    events = await alist(model.structured_output(Output, [{"role": "user", "content": [{"text": "durable"}]}]))

    assert events[-1]["output"].name == "ok"
    assert calls[0]["extra_body"] == {"prompt_cache_options": {"mode": "explicit"}}
    assert calls[0]["input"] == _text_input("durable", {"mode": "explicit"})


@pytest.mark.parametrize(
    ("content", "dynamic_trailing_blocks", "output"),
    [
        # Durable text outputs join into one checkpointed block.
        (
            [{"text": "one"}, {"json": {"n": 2}}],
            0,
            [{"type": "input_text", "text": 'one\n{"n": 2}', "prompt_cache_breakpoint": {"mode": "explicit"}}],
        ),
        # A temporary tool output uses the same array form, without a checkpoint.
        ([{"text": "out"}], 1, [{"type": "input_text", "text": "out"}]),
        # An empty output stays a string: an empty text block would be a meaningless checkpoint.
        ([], 0, ""),
    ],
)
def test_message_cache_tool_output_form(content, dynamic_trailing_blocks, output):
    model = OpenAIResponsesModel(model_id="gpt-5.6", cache_config=CacheConfig())
    result = {"toolUseId": "c1", "status": "success", "content": content}
    blocks = [{"text": "durable"}, {"toolResult": result}] if dynamic_trailing_blocks else [{"toolResult": result}]
    request = model._format_request(
        [{"role": "user", "content": blocks}], dynamic_trailing_blocks=dynamic_trailing_blocks
    )

    assert request["input"][-1] == {"type": "function_call_output", "call_id": "c1", "output": output}


@pytest.mark.parametrize(
    ("kwargs", "match"),
    [
        ({"client_args": {"api_key": "k"}}, "Only one of 'client' or 'client_args'"),
        ({"bedrock_mantle_config": {"region": "us-east-1"}}, "'bedrock_mantle_config' cannot be combined"),
    ],
)
def test_init_rejects_client_with_other_client_options(kwargs, match):
    with pytest.raises(ValueError, match=match):
        OpenAIResponsesModel(client=unittest.mock.AsyncMock(), model_id="gpt-4o", **kwargs)


@pytest.mark.asyncio
async def test_injected_client_serves_native_count_tokens():
    client = unittest.mock.AsyncMock()
    client.responses.input_tokens.count.return_value = unittest.mock.Mock(input_tokens=42)
    model = OpenAIResponsesModel(client=client, model_id="gpt-4o", use_native_token_count=True)

    with unittest.mock.patch.object(strands.models.openai_responses.openai, "AsyncOpenAI") as mock_client_cls:
        result = await model.count_tokens(messages=[{"role": "user", "content": [{"text": "hello"}]}])

    assert result == 42
    mock_client_cls.assert_not_called()


@pytest.mark.asyncio
async def test_injected_client_is_reused_and_not_closed(model_id, test_output_model_cls, agenerator, alist):
    client = unittest.mock.AsyncMock()
    client.responses.create = unittest.mock.AsyncMock(
        side_effect=lambda **_: agenerator([unittest.mock.Mock(type="response.output_text.delta", delta="Hi")])
    )
    client.responses.parse = unittest.mock.AsyncMock(
        return_value=unittest.mock.Mock(output_parsed=test_output_model_cls(name="John", age=30))
    )
    model = OpenAIResponsesModel(client=client, model_id=model_id)
    messages = [{"role": "user", "content": [{"text": "test"}]}]

    with unittest.mock.patch.object(strands.models.openai_responses.openai, "AsyncOpenAI") as mock_client_cls:
        await alist(model.stream(messages))
        await alist(model.stream(messages))
        events = await alist(model.structured_output(test_output_model_cls, messages))

    mock_client_cls.assert_not_called()
    assert client.responses.create.await_count == 2
    assert client.responses.create.await_args.kwargs["model"] == model_id
    assert events[-1] == {"output": test_output_model_cls(name="John", age=30)}
    client.close.assert_not_called()
    client.__aexit__.assert_not_called()


def _reasoning_item(item_id, encrypted="enc", summary=(), content=()):
    return ResponseReasoningItem(
        id=item_id,
        type="reasoning",
        summary=[{"type": "summary_text", "text": text} for text in summary],
        content=[{"type": "reasoning_text", "text": text} for text in content],
        encrypted_content=encrypted,
    )


def _reasoning_block(item_id, model_id="gpt-4o", text=None, **data):
    block = {"providerData": {"provider": "openai_responses", "modelId": model_id, "data": {"id": item_id, **data}}}
    if text is not None:
        block["reasoningText"] = {"text": text}
    return {"reasoningContent": block}


_ASTRA = "openai.gpt-6.3-astra"
_TIMING_ITEMS = [
    {"type": "reasoning_deadline", "id": "rd_1", "deadline": "2026-12-08T14:00:00Z", "reason": "activated"},
    {"type": "current_time_reminder", "id": "ctr_1", "current_time": "2026-12-07T14:00:00Z"},
    {"type": "clock_call", "id": "cc_1", "call_id": "call_1"},
    {"type": "clock_call_output", "id": "cco_1", "call_id": "call_1", "output": "2026-12-07T14:20:00Z"},
]


def _timing_block(item, model_id=_ASTRA):
    return {"reasoningContent": {"providerData": {"provider": "openai_responses", "modelId": model_id, "data": item}}}


def _persistent_params():
    return {"reasoning": {"experimental": {"persistent": {"deadline": "24h"}}}, "tools": [{"type": "clock"}]}


def _item_done(item):
    return SimpleNamespace(type="response.output_item.done", item=item)


def _completed(output=None):
    usage = SimpleNamespace(input_tokens=1, output_tokens=1, total_tokens=2, input_tokens_details=None)
    return SimpleNamespace(type="response.completed", response=SimpleNamespace(usage=usage, output=output or []))


async def _stream_message(model, events, agenerator, alist):
    model_stream = None
    with unittest.mock.patch.object(model, "_get_client") as get_client:
        client = unittest.mock.AsyncMock()
        client.responses.create = unittest.mock.AsyncMock(return_value=agenerator(events))
        get_client.return_value.__aenter__.return_value = client
        model_stream = model.stream([{"role": "user", "content": [{"text": "go"}]}])
        stream_events = await alist(strands.event_loop.streaming.process_stream(model_stream))
    return stream_events[-1]["stop"][1], client.responses.create.call_args.kwargs


@pytest.mark.parametrize(
    ("params", "include"),
    [
        ({}, ["reasoning.encrypted_content"]),
        ({"include": ["web_search_call.results"]}, ["web_search_call.results", "reasoning.encrypted_content"]),
        ({"include": ["reasoning.encrypted_content"]}, ["reasoning.encrypted_content"]),
    ],
)
def test_format_request_merges_encrypted_reasoning_into_include(params, include):
    model = OpenAIResponsesModel(model_id="gpt-4o", params=params)
    original = copy.deepcopy(params)

    assert model._format_request([{"role": "user", "content": [{"text": "hi"}]}])["include"] == include
    assert model.config["params"] == original


def test_format_request_explicit_null_include_opts_out_of_encrypted_reasoning():
    model = OpenAIResponsesModel(model_id="gpt-4o", params={"include": None})

    assert "include" not in model._format_request([{"role": "user", "content": [{"text": "hi"}]}])


def test_model_info_names_the_reasoning_provider_it_takes_back():
    assert OpenAIResponsesModel(model_id="gpt-4o").model_info.capabilities.reasoning_provider == "openai_responses"


def test_format_request_stateful_neither_includes_nor_replays_reasoning():
    model = OpenAIResponsesModel(model_id="gpt-4o", stateful=True)
    messages = [
        {"role": "user", "content": [{"text": "hi"}]},
        {"role": "assistant", "content": [_reasoning_block("rs_1", summary=[], encrypted_content="enc")]},
    ]

    request = model._format_request(messages, model_state={"response_id": "resp_1"})

    assert request["previous_response_id"] == "resp_1"
    assert "include" not in request
    assert all(item.get("type") != "reasoning" for item in request["input"])


@pytest.mark.asyncio
async def test_stream_captures_each_reasoning_item_as_its_own_block(agenerator, alist):
    model = OpenAIResponsesModel(model_id="gpt-4o")
    events = [
        SimpleNamespace(type="response.reasoning_summary_text.delta", delta="streamed"),
        SimpleNamespace(type="response.output_item.done", item=_reasoning_item("rs_1", summary=["streamed"])),
        SimpleNamespace(type="response.output_item.done", item=_reasoning_item("rs_2", encrypted="enc2")),
        SimpleNamespace(type="response.output_text.delta", delta="answer"),
        _completed([_reasoning_item("rs_1"), _reasoning_item("rs_2")]),
    ]

    message, _ = await _stream_message(model, events, agenerator, alist)

    assert message["content"] == [
        _reasoning_block(
            "rs_1", text="streamed", summary=[{"type": "summary_text", "text": "streamed"}], encrypted_content="enc"
        ),
        _reasoning_block("rs_2", encrypted_content="enc2"),
        {"text": "answer"},
    ]


@pytest.mark.asyncio
async def test_stream_captures_reasoning_only_in_the_terminal_output(agenerator, alist):
    model = OpenAIResponsesModel(model_id="gpt-4o")
    terminal = _reasoning_item("rs_1", encrypted=None, content=["full reasoning"])
    events = [SimpleNamespace(type="response.output_text.delta", delta="answer"), _completed([terminal])]

    message, _ = await _stream_message(model, events, agenerator, alist)

    assert message["content"] == [
        {"text": "answer"},
        _reasoning_block("rs_1", text="full reasoning", content=[{"type": "reasoning_text", "text": "full reasoning"}]),
    ]


@pytest.mark.asyncio
async def test_stream_stateful_keeps_reasoning_items_out_of_the_message(agenerator, alist):
    model = OpenAIResponsesModel(model_id="gpt-4o", stateful=True)
    events = [
        SimpleNamespace(type="response.output_item.done", item=_reasoning_item("rs_1", summary=["plan"])),
        SimpleNamespace(type="response.output_text.delta", delta="answer"),
        _completed([_reasoning_item("rs_1", summary=["plan"])]),
    ]

    message, request = await _stream_message(model, events, agenerator, alist)

    assert message["content"] == [{"text": "answer"}]
    assert "include" not in request


def test_format_request_messages_replays_reasoning_ahead_of_its_turn():
    reasoning = _reasoning_block(
        "rs_1", text="plan", summary=[{"type": "summary_text", "text": "plan"}], encrypted_content="enc"
    )
    messages = [
        {"role": "user", "content": [{"text": "add"}]},
        {
            "role": "assistant",
            "content": [
                {"text": "calling"},
                reasoning,
                {"toolUse": {"toolUseId": "c1", "name": "add", "input": {"a": 1}}},
            ],
        },
        {
            "role": "user",
            "content": [{"toolResult": {"toolUseId": "c1", "status": "success", "content": [{"text": "2"}]}}],
        },
    ]

    items = OpenAIResponsesModel._format_request_messages(messages, reasoning_model_id="gpt-4o")

    assert items[1:] == [
        {
            "type": "reasoning",
            "summary": [{"type": "summary_text", "text": "plan"}],
            "id": "rs_1",
            "encrypted_content": "enc",
        },
        {"role": "assistant", "content": "calling"},
        {"type": "function_call", "call_id": "c1", "name": "add", "arguments": '{"a": 1}'},
        {"type": "function_call_output", "call_id": "c1", "output": "2"},
    ]
    assert list(items[1]) == ["type", "summary", "id", "encrypted_content"]


@pytest.mark.parametrize(
    "block",
    [
        _reasoning_block("rs_1", model_id="gpt-5", summary=[], encrypted_content="enc"),
        {"reasoningContent": {"providerData": {"provider": "other", "modelId": "gpt-4o", "data": {"id": "rs_1"}}}},
        {"reasoningContent": {"reasoningText": {"text": "plain", "signature": "sig"}}},
        {"reasoningContent": {"redactedContent": b"opaque"}},
        _timing_block(_TIMING_ITEMS[0], model_id="gpt-5"),
    ],
)
def test_format_request_messages_drops_reasoning_it_did_not_capture_from_this_model(block, caplog):
    messages = [{"role": "assistant", "content": [block, {"text": "answer"}]}]

    with caplog.at_level("WARNING"):
        items = OpenAIResponsesModel._format_request_messages(messages, reasoning_model_id="gpt-4o")

    assert items == [{"role": "assistant", "content": "answer"}]
    assert "reasoningContent from another provider or model" in caplog.text


@pytest.mark.asyncio
async def test_agent_replays_captured_reasoning_on_the_next_tool_turn(openai_client, agenerator):
    def add(a: int) -> int:
        """Add one.

        Args:
            a: The number.
        """
        return a + 1

    first = [
        SimpleNamespace(type="response.output_item.done", item=_reasoning_item("rs_1", summary=["plan"])),
        SimpleNamespace(
            type="response.output_item.added",
            item=SimpleNamespace(type="function_call", call_id="c1", name="add", id="fc_1"),
        ),
        SimpleNamespace(type="response.function_call_arguments.done", item_id="fc_1", arguments='{"a": 1}'),
        _completed(),
    ]
    second = [SimpleNamespace(type="response.output_text.delta", delta="2"), _completed()]
    openai_client.responses.create = unittest.mock.AsyncMock(side_effect=[agenerator(first), agenerator(second)])

    agent = strands.Agent(
        model=OpenAIResponsesModel(model_id="gpt-4o"), tools=[strands.tool(add)], callback_handler=None
    )
    agent("add one to 1")

    replayed = openai_client.responses.create.call_args_list[1].kwargs["input"]
    assert [item.get("type") for item in replayed[1:]] == ["reasoning", "function_call", "function_call_output"]
    assert replayed[1] == {
        "type": "reasoning",
        "summary": [{"type": "summary_text", "text": "plan"}],
        "id": "rs_1",
        "encrypted_content": "enc",
    }


def _bad_request(message):
    response = httpx.Response(400, request=httpx.Request("POST", "https://api.openai.com/v1/responses"))
    return openai.BadRequestError(message, response=response, body=None)


_REPLAY_HISTORY = [
    {"role": "user", "content": [{"text": "go"}]},
    {"role": "assistant", "content": [_reasoning_block("rs_1", summary=[], encrypted_content="enc"), {"text": "ok"}]},
    {"role": "user", "content": [{"text": "next"}]},
]


@pytest.mark.asyncio
async def test_stream_retries_once_without_reasoning_the_endpoint_rejects(openai_client, agenerator, alist):
    rejection = _bad_request("The encrypted content for item rs_1 could not be verified.")
    openai_client.responses.create = unittest.mock.AsyncMock(
        side_effect=[rejection, agenerator([_completed()]), agenerator([_completed()])]
    )
    model = OpenAIResponsesModel(model_id="gpt-4o")

    await alist(model.stream(_REPLAY_HISTORY))
    await alist(model.stream(_REPLAY_HISTORY))

    first, second, third = (call.kwargs["input"] for call in openai_client.responses.create.call_args_list)
    assert [item.get("type") for item in first].count("reasoning") == 1
    assert all(item.get("type") != "reasoning" for item in second + third)


@pytest.mark.asyncio
@pytest.mark.parametrize("history", [_REPLAY_HISTORY[2:], _REPLAY_HISTORY])
async def test_stream_raises_a_bad_request_that_is_not_about_replayed_reasoning(openai_client, alist, history):
    message = "Invalid value for temperature." if history is _REPLAY_HISTORY else "Invalid reasoning effort."
    openai_client.responses.create = unittest.mock.AsyncMock(side_effect=_bad_request(message))
    model = OpenAIResponsesModel(model_id="gpt-4o")

    with pytest.raises(openai.BadRequestError):
        await alist(model.stream(history))
    assert openai_client.responses.create.call_count == 1


def test_format_request_messages_drops_reasoning_from_a_turn_with_nothing_after_it(caplog):
    messages = [
        {"role": "user", "content": [{"text": "go"}]},
        {"role": "assistant", "content": [_reasoning_block("rs_1", summary=[], encrypted_content="enc")]},
        {"role": "user", "content": [{"text": "next"}]},
    ]

    with caplog.at_level("WARNING"):
        items = OpenAIResponsesModel._format_request_messages(messages, reasoning_model_id="gpt-4o")

    assert all(item.get("type") != "reasoning" for item in items)
    assert "reasoningContent without a message or tool call" in caplog.text


@pytest.mark.asyncio
async def test_stream_captures_reasoning_from_an_incomplete_response_and_skips_empty_items(agenerator, alist):
    model = OpenAIResponsesModel(model_id="gpt-4o")
    output = [ResponseReasoningItem(id="rs_0", type="reasoning", summary=[]), _reasoning_item("rs_1")]
    incomplete = SimpleNamespace(
        type="response.incomplete",
        response=SimpleNamespace(
            usage=None, incomplete_details=SimpleNamespace(reason="max_output_tokens"), output=output
        ),
    )

    message, _ = await _stream_message(model, [incomplete], agenerator, alist)

    assert message["content"] == [_reasoning_block("rs_1", encrypted_content="enc")]


@pytest.mark.asyncio
async def test_stream_captures_persistent_reasoning_timing_items_in_output_order(agenerator, alist):
    model = OpenAIResponsesModel(model_id=_ASTRA, params=_persistent_params())
    reasoning = _reasoning_item("rs_1")
    events = [
        *(_item_done(item) for item in _TIMING_ITEMS[:2]),
        SimpleNamespace(type="response.output_text.delta", delta="checking the time"),
        *(_item_done(item) for item in _TIMING_ITEMS[2:]),
        _item_done(reasoning),
        SimpleNamespace(type="response.output_text.delta", delta="done"),
        _completed([*_TIMING_ITEMS, reasoning]),
    ]

    message, request = await _stream_message(model, events, agenerator, alist)

    assert message["content"] == [
        *(_timing_block(item) for item in _TIMING_ITEMS[:2]),
        {"text": "checking the time"},
        *(_timing_block(item) for item in _TIMING_ITEMS[2:]),
        _reasoning_block("rs_1", model_id=_ASTRA, encrypted_content="enc"),
        {"text": "done"},
    ]
    assert request["tools"] == [{"type": "clock"}]
    assert request["reasoning"] == {"experimental": {"persistent": {"deadline": "24h"}}}


@pytest.mark.asyncio
async def test_stream_captures_timing_items_only_in_the_terminal_output(agenerator, alist):
    model = OpenAIResponsesModel(model_id=_ASTRA, params=_persistent_params())
    events = [SimpleNamespace(type="response.output_text.delta", delta="done"), _completed(_TIMING_ITEMS[2:])]

    message, _ = await _stream_message(model, events, agenerator, alist)

    assert message["content"] == [{"text": "done"}, *(_timing_block(item) for item in _TIMING_ITEMS[2:])]


@pytest.mark.asyncio
async def test_stream_stateful_keeps_timing_items_out_of_the_message(agenerator, alist):
    model = OpenAIResponsesModel(model_id=_ASTRA, stateful=True, params=_persistent_params())
    events = [
        *(_item_done(item) for item in _TIMING_ITEMS),
        SimpleNamespace(type="response.output_text.delta", delta="done"),
        _completed(_TIMING_ITEMS),
    ]

    message, _ = await _stream_message(model, events, agenerator, alist)

    assert message["content"] == [{"text": "done"}]


def test_format_request_messages_replays_timing_items_in_order_ahead_of_their_turn():
    messages = [
        {"role": "user", "content": [{"text": "migrate"}]},
        {
            "role": "assistant",
            "content": [
                *(_timing_block(item) for item in _TIMING_ITEMS),
                _reasoning_block("rs_1", model_id=_ASTRA, encrypted_content="enc"),
                {"toolUse": {"toolUseId": "c1", "name": "run", "input": {}}},
            ],
        },
        {
            "role": "user",
            "content": [{"toolResult": {"toolUseId": "c1", "status": "success", "content": [{"text": "ok"}]}}],
        },
    ]

    items = OpenAIResponsesModel._format_request_messages(messages, reasoning_model_id=_ASTRA)

    assert items[1:] == [
        *_TIMING_ITEMS,
        {"type": "reasoning", "summary": [], "id": "rs_1", "encrypted_content": "enc"},
        {"type": "function_call", "call_id": "c1", "name": "run", "arguments": "{}"},
        {"type": "function_call_output", "call_id": "c1", "output": "ok"},
    ]
    assert [list(item) for item in items[1:5]] == [list(item) for item in _TIMING_ITEMS]


def test_format_request_messages_replays_only_the_fields_of_a_timing_item():
    stored = {**_TIMING_ITEMS[3], "status": "completed"}
    messages = [{"role": "assistant", "content": [_timing_block(stored), {"text": "done"}]}]

    items = OpenAIResponsesModel._format_request_messages(messages, reasoning_model_id=_ASTRA)

    assert items == [_TIMING_ITEMS[3], {"role": "assistant", "content": "done"}]


@pytest.mark.asyncio
async def test_stream_raises_when_the_persistent_reasoning_deadline_passes(agenerator, alist):
    model = OpenAIResponsesModel(model_id=_ASTRA, params=_persistent_params())
    incomplete = SimpleNamespace(
        type="response.incomplete",
        response=SimpleNamespace(
            usage=None, incomplete_details=SimpleNamespace(reason="reasoning_deadline_exceeded"), output=[]
        ),
    )

    with pytest.raises(RuntimeError, match="persistent reasoning deadline passed") as raised:
        await _stream_message(model, [incomplete], agenerator, alist)

    assert raised.value.code == "reasoning_deadline_exceeded"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("replayed", "message"),
    [
        (
            [_timing_block(_TIMING_ITEMS[0], model_id="gpt-4o"), _reasoning_block("rs_1", encrypted_content="enc")],
            "The encrypted content for item rs_1 could not be verified.",
        ),
        ([_timing_block(_TIMING_ITEMS[0], model_id="gpt-4o")], "Unsupported input item type: reasoning_deadline."),
    ],
)
async def test_stream_retries_without_timing_items_when_the_endpoint_rejects_replayed_reasoning(
    openai_client, agenerator, alist, replayed, message
):
    history = [
        {"role": "user", "content": [{"text": "go"}]},
        {"role": "assistant", "content": [*replayed, {"text": "ok"}]},
        {"role": "user", "content": [{"text": "next"}]},
    ]
    openai_client.responses.create = unittest.mock.AsyncMock(
        side_effect=[_bad_request(message), agenerator([_completed()])]
    )

    await alist(OpenAIResponsesModel(model_id="gpt-4o").stream(history))

    calls = openai_client.responses.create.call_args_list
    first, retry = ({item.get("type") for item in call.kwargs["input"]} for call in calls)
    assert "reasoning_deadline" in first
    assert not retry & {"reasoning", "reasoning_deadline"}


@pytest.mark.asyncio
async def test_agent_replays_persistent_reasoning_timing_items_on_the_next_tool_turn(openai_client, agenerator):
    def run(command: str) -> str:
        """Run a command.

        Args:
            command: The command.
        """
        return "ok"

    first = [
        *(_item_done(item) for item in _TIMING_ITEMS),
        SimpleNamespace(
            type="response.output_item.added",
            item=SimpleNamespace(type="function_call", call_id="c1", name="run", id="fc_1"),
        ),
        SimpleNamespace(type="response.function_call_arguments.done", item_id="fc_1", arguments='{"command": "ls"}'),
        _completed(),
    ]
    second = [SimpleNamespace(type="response.output_text.delta", delta="done"), _completed()]
    openai_client.responses.create = unittest.mock.AsyncMock(side_effect=[agenerator(first), agenerator(second)])
    model = OpenAIResponsesModel(model_id=_ASTRA, params=_persistent_params())

    strands.Agent(model=model, tools=[strands.tool(run)], callback_handler=None)("migrate the repo")

    replayed = openai_client.responses.create.call_args_list[1].kwargs
    assert replayed["input"][1:] == [
        *_TIMING_ITEMS,
        {"type": "function_call", "call_id": "c1", "name": "run", "arguments": '{"command": "ls"}'},
        {"type": "function_call_output", "call_id": "c1", "output": "ok"},
    ]
    assert replayed["tools"][0] == {"type": "clock"}
    assert replayed["reasoning"] == {"experimental": {"persistent": {"deadline": "24h"}}}
