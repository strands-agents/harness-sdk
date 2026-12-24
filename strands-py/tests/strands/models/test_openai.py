import json
import logging
import os
import unittest.mock
from types import SimpleNamespace
from typing import Any

import httpx
import openai
import pydantic
import pytest

import strands
from strands.agent import AgentMetadata
from strands.models import CacheConfig
from strands.models.litellm import LiteLLMModel
from strands.models.openai import OpenAIModel
from strands.types.exceptions import ContextWindowOverflowException, ModelThrottledException


@pytest.fixture
def openai_client():
    with unittest.mock.patch.object(strands.models.openai.openai, "AsyncOpenAI") as mock_client_cls:
        mock_client = unittest.mock.AsyncMock()
        # Make the mock client work as an async context manager
        mock_client.__aenter__ = unittest.mock.AsyncMock(return_value=mock_client)
        mock_client.__aexit__ = unittest.mock.AsyncMock(return_value=None)
        mock_client_cls.return_value = mock_client
        yield mock_client


@pytest.fixture
def model_id():
    return "m1"


@pytest.fixture
def model(openai_client, model_id):
    _ = openai_client

    return OpenAIModel(model_id=model_id, params={"max_tokens": 1})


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
    model = OpenAIModel(model_id=model_id, params={"max_tokens": 1})

    tru_config = model.get_config()
    exp_config = {"model_id": "m1", "params": {"max_tokens": 1}}

    assert tru_config == exp_config


def test_update_config(model, model_id):
    model.update_config(model_id=model_id)

    tru_model_id = model.get_config().get("model_id")
    exp_model_id = model_id

    assert tru_model_id == exp_model_id


def test__init__context_window_limit(openai_client):
    _ = openai_client

    model = OpenAIModel(model_id="gpt-4o", context_window_limit=128_000)

    assert model.get_config().get("context_window_limit") == 128_000
    assert model.context_window_limit == 128_000


def test__init__auto_populates_context_window_limit(openai_client):
    _ = openai_client

    model = OpenAIModel(model_id="gpt-4o")

    assert model.get_config().get("context_window_limit") == 128_000


def test__init__explicit_context_window_limit_not_overridden(openai_client):
    _ = openai_client

    model = OpenAIModel(model_id="gpt-4o", context_window_limit=50_000)

    assert model.get_config().get("context_window_limit") == 50_000


def test__init__unknown_model_no_context_window_limit(openai_client):
    _ = openai_client

    model = OpenAIModel(model_id="unknown-model")

    assert model.get_config().get("context_window_limit") is None


@pytest.mark.parametrize(
    "content, exp_result",
    [
        # Document
        (
            {
                "document": {
                    "format": "pdf",
                    "name": "test doc",
                    "source": {"bytes": b"document"},
                },
            },
            {
                "file": {
                    "file_data": "data:application/pdf;base64,ZG9jdW1lbnQ=",
                    "filename": "test doc.pdf",
                },
                "type": "file",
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
                "image_url": {
                    "detail": "auto",
                    "format": "image/jpeg",
                    "url": "data:image/jpeg;base64,aW1hZ2U=",
                },
                "type": "image_url",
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
                "image_url": {
                    "detail": "low",
                    "format": "image/jpeg",
                    "url": "data:image/jpeg;base64,aW1hZ2U=",
                },
                "type": "image_url",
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
                "image_url": {
                    "detail": "auto",
                    "format": "image/jpeg",
                    "url": "data:image/jpeg;base64,aW1hZ2U=",
                },
                "type": "image_url",
            },
        ),
        # Text
        (
            {"text": "hello"},
            {"type": "text", "text": "hello"},
        ),
    ],
)
def test_format_request_message_content(content, exp_result):
    tru_result = OpenAIModel.format_request_message_content(content)
    assert tru_result == exp_result


def test_format_request_message_content_unsupported_type():
    content = {"unsupported": {}}

    with pytest.raises(TypeError, match="content_type=<unsupported> | unsupported type"):
        OpenAIModel.format_request_message_content(content)


def test_format_request_message_tool_call_preserves_non_ascii():
    tool_use = {
        "input": {"query": "東京"},
        "name": "search",
        "toolUseId": "c1",
    }

    tru_result = OpenAIModel.format_request_message_tool_call(tool_use)
    exp_result = {
        "function": {
            "arguments": '{"query": "東京"}',
            "name": "search",
        },
        "id": "c1",
        "type": "function",
    }
    assert tru_result == exp_result


def test_format_request_tool_message_preserves_non_ascii():
    tool_result = {
        "content": [{"json": {"city": "東京"}}],
        "status": "success",
        "toolUseId": "c1",
    }

    tru_result = OpenAIModel.format_request_tool_message(tool_result)
    exp_result = {
        "content": '{"city": "東京"}',
        "role": "tool",
        "tool_call_id": "c1",
    }
    assert tru_result == exp_result


def test_format_request_message_tool_call():
    tool_use = {
        "input": {"expression": "2+2"},
        "name": "calculator",
        "toolUseId": "c1",
    }

    tru_result = OpenAIModel.format_request_message_tool_call(tool_use)
    exp_result = {
        "function": {
            "arguments": '{"expression": "2+2"}',
            "name": "calculator",
        },
        "id": "c1",
        "type": "function",
    }
    assert tru_result == exp_result


def test_format_request_tool_message():
    tool_result = {
        "content": [{"text": "4"}, {"json": ["4"]}],
        "status": "success",
        "toolUseId": "c1",
    }

    tru_result = OpenAIModel.format_request_tool_message(tool_result)
    exp_result = {
        "content": '4\n["4"]',
        "role": "tool",
        "tool_call_id": "c1",
    }
    assert tru_result == exp_result


def test_format_request_tool_message_single_text_returns_string():
    """Test that single text content is returned as string for model compatibility."""
    tool_result = {
        "content": [{"text": '{"result": "success"}'}],
        "status": "success",
        "toolUseId": "c1",
    }

    tru_result = OpenAIModel.format_request_tool_message(tool_result)
    exp_result = {
        "content": '{"result": "success"}',
        "role": "tool",
        "tool_call_id": "c1",
    }
    assert tru_result == exp_result


def test_format_request_tool_message_multi_text_returns_joined_string():
    """Test that multi-content text results are joined into a single string.

    Regression test for https://github.com/strands-agents/harness-sdk/issues/1696.
    OpenAI-compatible endpoints (e.g., Kimi K2.5, vLLM, Ollama) only correctly
    parse string content for tool messages; array format causes hallucinated results.
    """
    tool_result = {
        "content": [
            {"text": "Temperature: 72°F"},
            {"json": {"humidity": 45, "unit": "%"}},
            {"text": "Wind: 5 mph"},
        ],
        "status": "success",
        "toolUseId": "c1",
    }

    tru_result = OpenAIModel.format_request_tool_message(tool_result)
    exp_result = {
        "content": 'Temperature: 72°F\n{"humidity": 45, "unit": "%"}\nWind: 5 mph',
        "role": "tool",
        "tool_call_id": "c1",
    }
    assert tru_result == exp_result


def test_format_request_tool_message_mixed_text_image_preserves_order():
    """Test that text and image content blocks preserve their original order."""
    tool_result = {
        "content": [
            {"text": "Before image"},
            {"image": {"format": "png", "source": {"bytes": b"PNG"}}},
            {"text": "After image"},
        ],
        "status": "success",
        "toolUseId": "c1",
    }

    tru_result = OpenAIModel.format_request_tool_message(tool_result)
    content = tru_result["content"]
    # Array format since images are present
    assert isinstance(content, list)
    assert len(content) == 3
    # Order preserved: text, image, text
    assert content[0] == {"type": "text", "text": "Before image"}
    assert content[1]["type"] == "image_url"
    assert content[2] == {"type": "text", "text": "After image"}


def test_format_request_tool_message_merges_adjacent_text():
    """Test that adjacent text blocks are merged while non-text order is preserved."""
    tool_result = {
        "content": [
            {"text": "Line 1"},
            {"text": "Line 2"},
            {"image": {"format": "png", "source": {"bytes": b"PNG"}}},
            {"text": "Line 3"},
        ],
        "status": "success",
        "toolUseId": "c1",
    }

    tru_result = OpenAIModel.format_request_tool_message(tool_result)
    content = tru_result["content"]
    assert isinstance(content, list)
    assert len(content) == 3
    # Adjacent text merged, image order preserved
    assert content[0] == {"type": "text", "text": "Line 1\nLine 2"}
    assert content[1]["type"] == "image_url"
    assert content[2] == {"type": "text", "text": "Line 3"}


def test_format_request_tool_message_image_only():
    """Test tool message with only non-text content."""
    tool_result = {
        "content": [
            {"image": {"format": "png", "source": {"bytes": b"PNG"}}},
        ],
        "status": "success",
        "toolUseId": "c1",
    }

    tru_result = OpenAIModel.format_request_tool_message(tool_result)
    content = tru_result["content"]
    assert isinstance(content, list)
    assert len(content) == 1
    assert content[0]["type"] == "image_url"


def test_format_request_tool_message_document_mixed():
    """Test tool message with document content mixed with text."""
    tool_result = {
        "content": [
            {"text": "Summary"},
            {"document": {"format": "pdf", "name": "report.pdf", "source": {"bytes": b"PDF"}}},
            {"text": "Footer"},
        ],
        "status": "success",
        "toolUseId": "c1",
    }

    tru_result = OpenAIModel.format_request_tool_message(tool_result)
    content = tru_result["content"]
    assert isinstance(content, list)
    assert len(content) == 3
    assert content[0] == {"type": "text", "text": "Summary"}
    assert content[1]["type"] == "file"
    assert content[2] == {"type": "text", "text": "Footer"}


def test_format_request_skips_location_sources_in_tool_results(model, caplog):
    # guards against a KeyError on a location-source block in a tool result (#4018)
    caplog.set_level(logging.WARNING, logger="strands.models.openai")
    s3_document = {
        "document": {
            "format": "pdf",
            "name": "report",
            "source": {"location": {"type": "s3", "uri": "s3://bucket/report.pdf"}},
        }
    }
    s3_image = {"image": {"format": "png", "source": {"location": {"type": "s3", "uri": "s3://bucket/key.png"}}}}
    messages = [
        {"role": "assistant", "content": [{"toolUse": {"toolUseId": "c4", "name": "fetch", "input": {}}}]},
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "c4",
                        "status": "success",
                        "content": [{"text": "see attached"}, s3_document, s3_image],
                    }
                },
                s3_image,
            ],
        },
    ]

    request = model.format_request(messages)

    tru_tool_messages = [message for message in request["messages"] if message["role"] == "tool"]
    assert tru_tool_messages == [{"role": "tool", "tool_call_id": "c4", "content": "see attached"}]
    tru_logged = [record.getMessage() for record in caplog.records]
    exp_logged = ["count=<3> | Location sources are not supported by OpenAI | skipping content block"]
    assert tru_logged == exp_logged


def test_format_request_tool_message_logs_skipped_location_source_without_counter(caplog):
    # guards against a KeyError on a location-source block in a tool result (#4018)
    caplog.set_level(logging.WARNING, logger="strands.models.openai")
    tool_result = {
        "content": [
            {"text": "see attached"},
            {"image": {"format": "png", "source": {"location": {"type": "s3", "uri": "s3://bucket/key.png"}}}},
        ],
        "status": "success",
        "toolUseId": "c4",
    }

    tru_result = OpenAIModel.format_request_tool_message(tool_result)

    exp_result = {"role": "tool", "tool_call_id": "c4", "content": "see attached"}
    assert tru_result == exp_result
    assert "count=<1> | Location sources are not supported by OpenAI" in caplog.text


def test_format_request_moves_tool_document_into_user_message(model):
    """A PDF a tool returns travels in a user message; the tool message stays text-only."""
    messages = [
        {"role": "user", "content": [{"text": "read the report"}]},
        {
            "role": "assistant",
            "content": [{"toolUse": {"input": {}, "name": "read_pdf", "toolUseId": "c1"}}],
        },
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "c1",
                        "status": "success",
                        "content": [
                            {"text": "Summary"},
                            {"document": {"format": "pdf", "name": "report.pdf", "source": {"bytes": b"%PDF-1.4"}}},
                        ],
                    }
                }
            ],
        },
    ]

    request = model.format_request(messages)

    tool_messages = [m for m in request["messages"] if m["role"] == "tool"]
    assert len(tool_messages) == 1
    assert all(part.get("type") == "text" for part in tool_messages[0]["content"])

    file_parts = [
        part
        for message in request["messages"]
        if message["role"] == "user" and isinstance(message.get("content"), list)
        for part in message["content"]
        if isinstance(part, dict) and part.get("type") == "file"
    ]
    assert len(file_parts) == 1
    assert file_parts[0]["file"]["filename"] == "report.pdf"
    assert file_parts[0]["file"]["file_data"].startswith("data:application/pdf;base64,")


def test_format_request_tool_message_empty_content():
    """Test tool message with empty content list returns empty string."""
    tool_result = {
        "content": [],
        "status": "success",
        "toolUseId": "c1",
    }

    tru_result = OpenAIModel.format_request_tool_message(tool_result)
    assert tru_result["content"] == ""
    assert tru_result["role"] == "tool"
    assert tru_result["tool_call_id"] == "c1"


def test_split_tool_message_media_with_image():
    """Test that images are extracted from tool messages."""
    tool_message = {
        "role": "tool",
        "tool_call_id": "c1",
        "content": [
            {"type": "text", "text": "Result"},
            {
                "type": "image_url",
                "image_url": {"url": "data:image/png;base64,iVBORw0KGgo=", "detail": "auto", "format": "image/png"},
            },
        ],
    }

    tool_clean, user_with_image = OpenAIModel._split_tool_message_media(tool_message)

    # Tool message should now have the original text plus the appended informational text
    assert tool_clean["role"] == "tool"
    assert tool_clean["tool_call_id"] == "c1"
    assert len(tool_clean["content"]) == 2
    assert tool_clean["content"][0]["type"] == "text"
    assert tool_clean["content"][0]["text"] == "Result"
    assert "Tool successfully returned an image" in tool_clean["content"][1]["text"]

    # User message should have the image
    assert user_with_image is not None
    assert user_with_image["role"] == "user"
    assert len(user_with_image["content"]) == 1
    assert user_with_image["content"][0]["type"] == "image_url"


def test_split_tool_message_media_with_document():
    """Test that documents are extracted from tool messages like images."""
    file_part = {"type": "file", "file": {"file_data": "data:application/pdf;base64,UERG", "filename": "report.pdf"}}
    tool_message = {
        "role": "tool",
        "tool_call_id": "c1",
        "content": [{"type": "text", "text": "Result"}, dict(file_part)],
    }

    tool_clean, user_with_media = OpenAIModel._split_tool_message_media(tool_message)

    # The tool message keeps its text and gains only an explanatory text part
    assert tool_clean["role"] == "tool"
    assert tool_clean["content"][0] == {"type": "text", "text": "Result"}
    assert len(tool_clean["content"]) == 2
    assert "Tool successfully returned a document" in tool_clean["content"][1]["text"]
    assert all(item["type"] != "file" for item in tool_clean["content"])

    # The document travels in a user message
    assert user_with_media is not None
    assert user_with_media["role"] == "user"
    assert user_with_media["content"] == [file_part]


def test_split_tool_message_media_keeps_a_non_pdf_document():
    """A non-PDF document stays in the tool message: only PDF is valid in a user message.

    LiteLLM turns a ``file`` part inside a tool message into a native tool-result document,
    so moving a text or CSV document out of the tool message breaks that path without
    making the OpenAI request any more valid.
    """
    txt_part = {"type": "file", "file": {"file_data": "data:text/plain;base64,aGk=", "filename": "notes.txt"}}
    tool_message = {
        "role": "tool",
        "tool_call_id": "c1",
        "content": [{"type": "text", "text": "Result"}, dict(txt_part)],
    }

    tool_clean, user_with_media = OpenAIModel._split_tool_message_media(tool_message)

    assert tool_clean is tool_message
    assert user_with_media is None


def test_split_tool_message_media_without_image():
    """Test that tool messages without images are unchanged."""
    tool_message = {"role": "tool", "tool_call_id": "c1", "content": [{"type": "text", "text": "Result"}]}

    tool_clean, user_with_image = OpenAIModel._split_tool_message_media(tool_message)

    assert tool_clean == tool_message
    assert user_with_image is None


def test_split_tool_message_media_only_image():
    """Test tool message with only image content."""
    tool_message = {
        "role": "tool",
        "tool_call_id": "c1",
        "content": [{"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0KGgo="}}],
    }

    tool_clean, user_with_image = OpenAIModel._split_tool_message_media(tool_message)

    # Tool message should have default text
    assert tool_clean["role"] == "tool"
    assert len(tool_clean["content"]) == 1
    assert "successfully" in tool_clean["content"][0]["text"].lower()

    # User message should have the image
    assert user_with_image is not None
    assert user_with_image["role"] == "user"
    assert len(user_with_image["content"]) == 1


def test_split_tool_message_media_non_tool_role():
    """Test that messages with roles other than 'tool' are ignored."""
    user_msg = {"role": "user", "content": [{"type": "text", "text": "hello"}]}
    clean, extra = OpenAIModel._split_tool_message_media(user_msg)
    assert clean == user_msg
    assert extra is None


def test_split_tool_message_media_invalid_content_type():
    """Test that messages with non-list content are ignored."""
    invalid_msg = {"role": "tool", "content": "not a list"}
    clean, extra = OpenAIModel._split_tool_message_media(invalid_msg)
    assert clean == invalid_msg
    assert extra is None


def test_format_request_messages_with_tool_result_containing_image():
    """Test that tool results with images are properly split into tool and user messages."""
    messages = [
        {
            "content": [{"text": "Run the tool"}],
            "role": "user",
        },
        {
            "content": [
                {
                    "toolUse": {
                        "input": {},
                        "name": "image_tool",
                        "toolUseId": "t1",
                    },
                },
            ],
            "role": "assistant",
        },
        {
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "t1",
                        "status": "success",
                        "content": [
                            {"text": "Image generated"},
                            {
                                "image": {
                                    "format": "png",
                                    "source": {"bytes": b"fake_image_data"},
                                }
                            },
                        ],
                    }
                }
            ],
            "role": "user",
        },
    ]

    formatted = OpenAIModel.format_request_messages(messages)

    # Find the tool message
    tool_messages = [msg for msg in formatted if msg.get("role") == "tool"]
    assert len(tool_messages) == 1

    # Tool message should only have text content
    tool_msg = tool_messages[0]
    assert all(c.get("type") != "image_url" for c in tool_msg["content"])

    # There should be a user message right after the tool message with the image
    tool_msg_idx = formatted.index(tool_msg)
    assert tool_msg_idx + 1 < len(formatted)
    user_msg = formatted[tool_msg_idx + 1]
    assert user_msg["role"] == "user"
    assert any(c.get("type") == "image_url" for c in user_msg["content"])


def test_format_request_messages_with_multiple_images_in_tool_result():
    """Test tool result with multiple images."""
    messages = [
        {
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "t1",
                        "status": "success",
                        "content": [
                            {"text": "Two images generated"},
                            {
                                "image": {
                                    "format": "png",
                                    "source": {"bytes": b"image1"},
                                }
                            },
                            {
                                "image": {
                                    "format": "jpg",
                                    "source": {"bytes": b"image2"},
                                }
                            },
                        ],
                    }
                }
            ],
            "role": "user",
        },
    ]

    formatted = OpenAIModel.format_request_messages(messages)

    # Find user message with images
    user_image_msgs = [
        msg
        for msg in formatted
        if msg.get("role") == "user" and any(c.get("type") == "image_url" for c in msg.get("content", []))
    ]
    assert len(user_image_msgs) == 1

    # Should have both images
    image_contents = [c for c in user_image_msgs[0]["content"] if c.get("type") == "image_url"]
    assert len(image_contents) == 2


def test_format_request_tool_choice_auto():
    tool_choice = {"auto": {}}

    tru_result = OpenAIModel._format_request_tool_choice(tool_choice)
    exp_result = {"tool_choice": "auto"}
    assert tru_result == exp_result


def test_format_request_tool_choice_any():
    tool_choice = {"any": {}}

    tru_result = OpenAIModel._format_request_tool_choice(tool_choice)
    exp_result = {"tool_choice": "required"}
    assert tru_result == exp_result


def test_format_request_tool_choice_tool():
    tool_choice = {"tool": {"name": "test_tool"}}

    tru_result = OpenAIModel._format_request_tool_choice(tool_choice)
    exp_result = {"tool_choice": {"type": "function", "function": {"name": "test_tool"}}}
    assert tru_result == exp_result


@pytest.mark.parametrize("model_class", [OpenAIModel, LiteLLMModel])
@pytest.mark.parametrize("text_position", [None, "before", "after"])
def test_format_request_messages(system_prompt, model_class, text_position):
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

    if text_position is not None:
        position = 0 if text_position == "before" else len(messages[-1]["content"])
        messages[-1]["content"].insert(position, {"text": "Injected context"})

    tru_result = model_class.format_request_messages(messages, system_prompt)
    exp_result = [
        {
            "content": system_prompt,
            "role": "system",
        },
        {
            "content": [{"text": "hello", "type": "text"}],
            "role": "user",
        },
        {
            "content": [{"text": "call tool", "type": "text"}],
            "role": "assistant",
            "tool_calls": [
                {
                    "function": {
                        "name": "calculator",
                        "arguments": '{"expression": "2+2"}',
                    },
                    "id": "c1",
                    "type": "function",
                }
            ],
        },
        {
            "content": "4",
            "role": "tool",
            "tool_call_id": "c1",
        },
    ]
    if model_class is LiteLLMModel:
        exp_result[0]["content"] = [{"type": "text", "text": system_prompt}]
    if text_position is not None:
        exp_result.append({"role": "user", "content": [{"type": "text", "text": "Injected context"}]})
    assert tru_result == exp_result


@pytest.mark.parametrize("model_class", [OpenAIModel, LiteLLMModel])
def test_format_request_messages_groups_tool_results_before_text_and_images(model_class):
    messages = [
        {
            "role": "assistant",
            "content": [
                {"toolUse": {"toolUseId": tool_id, "name": "image_tool", "input": {}}} for tool_id in ["t1", "t2"]
            ],
        },
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "t1",
                        "status": "success",
                        "content": [
                            {"text": "Image generated"},
                            {"image": {"format": "png", "source": {"bytes": b"image"}}},
                        ],
                    }
                },
                {"text": "Injected context"},
                {"toolResult": {"toolUseId": "t2", "status": "success", "content": [{"text": "done"}]}},
            ],
        },
    ]

    tru_result = model_class.format_request_messages(messages)
    exp_result = [
        {
            "role": "assistant",
            "tool_calls": [
                {"id": tool_id, "type": "function", "function": {"name": "image_tool", "arguments": "{}"}}
                for tool_id in ["t1", "t2"]
            ],
        },
        {
            "role": "tool",
            "tool_call_id": "t1",
            "content": [
                {"type": "text", "text": "Image generated"},
                {
                    "type": "text",
                    "text": (
                        "Tool successfully returned an image. "
                        "The image is being provided in the following user message."
                    ),
                },
            ],
        },
        {"role": "tool", "tool_call_id": "t2", "content": "done"},
        {
            "role": "user",
            "content": [
                {
                    "type": "image_url",
                    "image_url": {"url": "data:image/png;base64,aW1hZ2U=", "detail": "auto", "format": "image/png"},
                }
            ],
        },
        {"role": "user", "content": [{"type": "text", "text": "Injected context"}]},
    ]
    assert tru_result == exp_result


def test_format_request(model, messages, tool_specs, system_prompt):
    tru_request = model.format_request(messages, tool_specs, system_prompt)
    exp_request = {
        "messages": [
            {
                "content": system_prompt,
                "role": "system",
            },
            {
                "content": [{"text": "test", "type": "text"}],
                "role": "user",
            },
        ],
        "model": "m1",
        "stream": True,
        "stream_options": {"include_usage": True},
        "tools": [
            {
                "function": {
                    "description": "A test tool",
                    "name": "test_tool",
                    "parameters": {
                        "properties": {
                            "input": {"type": "string"},
                        },
                        "required": ["input"],
                        "type": "object",
                    },
                },
                "type": "function",
            },
        ],
        "max_tokens": 1,
    }
    assert tru_request == exp_request


def test_format_request_can_disable_stream(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIModel(model_id=model_id, stream=False, params={"max_tokens": 1})

    tru_request = model.format_request(messages)
    exp_request = {
        "messages": [{"role": "user", "content": [{"text": "test", "type": "text"}]}],
        "model": model_id,
        "stream": False,
        "tools": [],
        "max_tokens": 1,
    }
    assert tru_request == exp_request


def test_format_request_respects_legacy_stream_param(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIModel(model_id=model_id, params={"max_tokens": 1, "stream": False})

    tru_request = model.format_request(messages)

    assert tru_request["stream"] is False
    assert "stream_options" not in tru_request


def test_format_request_passes_stream_options_param_through(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIModel(model_id=model_id, params={"stream_options": {"include_usage": False}})

    tru_request = model.format_request(messages)
    exp_request = {
        "messages": [{"role": "user", "content": [{"text": "test", "type": "text"}]}],
        "model": model_id,
        "stream": True,
        "stream_options": {"include_usage": False},
        "tools": [],
    }

    assert tru_request == exp_request


def test_format_request_omits_params_set_to_none(openai_client, model_id, messages, tool_specs):
    _ = openai_client
    model = OpenAIModel(
        model_id=model_id,
        params={
            "model": None,
            "messages": None,
            "stream": None,
            "tools": None,
            "tool_choice": None,
            "seed": None,
            "top_p": 0.8,
            "prompt_cache_key": None,
            "stream_options": None,
        },
        cache_config=CacheConfig(cache_key="tenant-42"),
    )

    tru_request = model.format_request(messages, tool_specs, tool_choice={"auto": {}})
    exp_request = {
        "messages": [{"role": "user", "content": [{"text": "test", "type": "text"}]}],
        "model": model_id,
        "stream": True,
        "tools": [
            {
                "type": "function",
                "function": {
                    "name": "test_tool",
                    "description": "A test tool",
                    "parameters": tool_specs[0]["inputSchema"]["json"],
                },
            },
        ],
        "tool_choice": "auto",
        "top_p": 0.8,
    }

    assert tru_request == exp_request


def test_format_request_stream_config_wins_over_stream_param_set_to_none(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIModel(model_id=model_id, stream=False, params={"stream": None})

    tru_request = model.format_request(messages)
    exp_request = {
        "messages": [{"role": "user", "content": [{"text": "test", "type": "text"}]}],
        "model": model_id,
        "stream": False,
        "tools": [],
    }

    assert tru_request == exp_request


def test_cache_key_maps_to_prompt_cache_key(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIModel(model_id=model_id, cache_config=CacheConfig(cache_key="tenant-42"))

    assert model.format_request(messages)["prompt_cache_key"] == "tenant-42"


def test_cache_key_absent_when_unset(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIModel(model_id=model_id, cache_config=CacheConfig())

    assert "prompt_cache_key" not in model.format_request(messages)


def test_cache_key_derived_from_agent_metadata_session(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIModel(model_id=model_id, cache_config=CacheConfig())

    request = model.format_request(messages, agent_metadata=AgentMetadata(session_id="s1"))

    assert request["prompt_cache_key"] == "strands-s1"


def test_configured_cache_key_wins_over_agent_metadata(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIModel(model_id=model_id, cache_config=CacheConfig(cache_key="tenant-42"))

    request = model.format_request(messages, agent_metadata=AgentMetadata(session_id="s1"))

    assert request["prompt_cache_key"] == "tenant-42"


def test_false_cache_key_opts_out_of_agent_metadata(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIModel(model_id=model_id, cache_config=CacheConfig(cache_key=False))

    request = model.format_request(messages, agent_metadata=AgentMetadata(session_id="s1"))

    assert "prompt_cache_key" not in request


def test_agent_metadata_without_session_yields_no_cache_key(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIModel(model_id=model_id, cache_config=CacheConfig())

    request = model.format_request(messages, agent_metadata=AgentMetadata(session_id=None))

    assert "prompt_cache_key" not in request


@pytest.mark.asyncio
async def test_stream_derives_prompt_cache_key_from_agent_session(openai_client, model_id, agenerator, alist):
    """stream threads agent_metadata so the outbound request carries the derived routing key."""
    model = OpenAIModel(model_id=model_id, cache_config=CacheConfig())
    mock_delta = unittest.mock.Mock(content=None, tool_calls=None, reasoning_content=None)
    mock_event_1 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason="stop", delta=mock_delta)])
    mock_event_2 = unittest.mock.Mock()
    mock_event_3 = unittest.mock.Mock(usage=None)
    openai_client.chat.completions.create = unittest.mock.AsyncMock(
        return_value=agenerator([mock_event_1, mock_event_2, mock_event_3]),
    )

    await alist(model.stream([{"role": "user", "content": []}], agent_metadata=AgentMetadata(session_id="s1")))

    _, call_kwargs = openai_client.chat.completions.create.call_args
    assert call_kwargs["prompt_cache_key"] == "strands-s1"


def test_explicit_prompt_cache_key_in_params_wins(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIModel(
        model_id=model_id,
        params={"prompt_cache_key": "explicit"},
        cache_config=CacheConfig(cache_key="from-config"),
    )

    assert model.format_request(messages)["prompt_cache_key"] == "explicit"


@pytest.mark.parametrize("retention", ["24h", "in_memory"])
def test_translatable_ttl_maps_to_prompt_cache_retention(openai_client, model_id, messages, retention):
    _ = openai_client
    model = OpenAIModel(model_id=model_id, cache_config=CacheConfig(cache_key="k", ttl=retention))

    assert model.format_request(messages)["prompt_cache_retention"] == retention


def test_untranslatable_ttl_is_ignored_and_warned(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIModel(model_id=model_id, cache_config=CacheConfig(cache_key="k", ttl="5m"))

    with pytest.warns(UserWarning, match="not an openai retention value"):
        request = model.format_request(messages)

    assert "prompt_cache_retention" not in request


def test_placement_fields_are_no_ops_warned(openai_client, model_id, messages):
    _ = openai_client
    model = OpenAIModel(model_id=model_id, cache_config=CacheConfig(strategy="anthropic", cache_key="k"))

    with pytest.warns(UserWarning, match="have no effect"):
        model.format_request(messages)


def test_format_request_with_tool_choice_auto(model, messages, tool_specs, system_prompt):
    tool_choice = {"auto": {}}
    tru_request = model.format_request(messages, tool_specs, system_prompt, tool_choice)
    exp_request = {
        "messages": [
            {
                "content": system_prompt,
                "role": "system",
            },
            {
                "content": [{"text": "test", "type": "text"}],
                "role": "user",
            },
        ],
        "model": "m1",
        "stream": True,
        "stream_options": {"include_usage": True},
        "tools": [
            {
                "function": {
                    "description": "A test tool",
                    "name": "test_tool",
                    "parameters": {
                        "properties": {
                            "input": {"type": "string"},
                        },
                        "required": ["input"],
                        "type": "object",
                    },
                },
                "type": "function",
            },
        ],
        "tool_choice": "auto",
        "max_tokens": 1,
    }
    assert tru_request == exp_request


def test_format_request_with_tool_choice_any(model, messages, tool_specs, system_prompt):
    tool_choice = {"any": {}}
    tru_request = model.format_request(messages, tool_specs, system_prompt, tool_choice)
    exp_request = {
        "messages": [
            {
                "content": system_prompt,
                "role": "system",
            },
            {
                "content": [{"text": "test", "type": "text"}],
                "role": "user",
            },
        ],
        "model": "m1",
        "stream": True,
        "stream_options": {"include_usage": True},
        "tools": [
            {
                "function": {
                    "description": "A test tool",
                    "name": "test_tool",
                    "parameters": {
                        "properties": {
                            "input": {"type": "string"},
                        },
                        "required": ["input"],
                        "type": "object",
                    },
                },
                "type": "function",
            },
        ],
        "tool_choice": "required",
        "max_tokens": 1,
    }
    assert tru_request == exp_request


def test_format_request_with_tool_choice_tool(model, messages, tool_specs, system_prompt):
    tool_choice = {"tool": {"name": "test_tool"}}
    tru_request = model.format_request(messages, tool_specs, system_prompt, tool_choice)
    exp_request = {
        "messages": [
            {
                "content": system_prompt,
                "role": "system",
            },
            {
                "content": [{"text": "test", "type": "text"}],
                "role": "user",
            },
        ],
        "model": "m1",
        "stream": True,
        "stream_options": {"include_usage": True},
        "tools": [
            {
                "function": {
                    "description": "A test tool",
                    "name": "test_tool",
                    "parameters": {
                        "properties": {
                            "input": {"type": "string"},
                        },
                        "required": ["input"],
                        "type": "object",
                    },
                },
                "type": "function",
            },
        ],
        "tool_choice": {"type": "function", "function": {"name": "test_tool"}},
        "max_tokens": 1,
    }
    assert tru_request == exp_request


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
        # Message Stop - Content Filtered
        (
            {"chunk_type": "message_stop", "data": "content_filter"},
            {"messageStop": {"stopReason": "content_filtered"}},
        ),
        # Message Stop - End Turn
        (
            {"chunk_type": "message_stop", "data": "stop"},
            {"messageStop": {"stopReason": "end_turn"}},
        ),
        # Metadata
        (
            {
                "chunk_type": "metadata",
                "data": unittest.mock.Mock(
                    prompt_tokens=100,
                    completion_tokens=50,
                    total_tokens=150,
                    prompt_tokens_details=None,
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
    ],
)
def test_format_chunk(event, exp_chunk, model):
    tru_chunk = model.format_chunk(event)
    assert tru_chunk == exp_chunk


def test_format_chunk_unknown_type(model):
    event = {"chunk_type": "unknown"}

    with pytest.raises(RuntimeError, match="chunk_type=<unknown> | unknown type"):
        model.format_chunk(event)


@pytest.mark.parametrize(
    ("tokens_details", "exp_cache"),
    [
        (
            {"cached_tokens": 25, "cache_write_tokens": 4346},
            {"cacheReadInputTokens": 25, "cacheWriteInputTokens": 4346},
        ),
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
        prompt_tokens=100,
        completion_tokens=50,
        total_tokens=150,
        prompt_tokens_details=SimpleNamespace(**tokens_details),
    )
    tru_chunk = model.format_chunk({"chunk_type": "metadata", "data": usage})
    exp_chunk = {
        "metadata": {
            "usage": {"inputTokens": 100, "outputTokens": 50, "totalTokens": 150, **exp_cache},
            "metrics": {"latencyMs": 0},
        },
    }
    assert tru_chunk == exp_chunk


@pytest.mark.asyncio
async def test_stream(openai_client, model_id, model, agenerator, alist):
    mock_tool_call_1_part_1 = unittest.mock.Mock(index=0)
    mock_tool_call_2_part_1 = unittest.mock.Mock(index=1)
    mock_delta_1 = unittest.mock.Mock(
        reasoning_content="",
        content=None,
        tool_calls=None,
    )
    mock_delta_2 = unittest.mock.Mock(
        reasoning_content="\nI'm thinking",
        content=None,
        tool_calls=None,
    )
    mock_delta_3 = unittest.mock.Mock(
        content="I'll calculate", tool_calls=[mock_tool_call_1_part_1, mock_tool_call_2_part_1], reasoning_content=None
    )

    mock_tool_call_1_part_2 = unittest.mock.Mock(index=0)
    mock_tool_call_2_part_2 = unittest.mock.Mock(index=1)
    mock_delta_4 = unittest.mock.Mock(
        content="that for you", tool_calls=[mock_tool_call_1_part_2, mock_tool_call_2_part_2], reasoning_content=None
    )

    mock_delta_5 = unittest.mock.Mock(content="", tool_calls=None, reasoning_content=None)

    mock_event_1 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason=None, delta=mock_delta_1)])
    mock_event_2 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason=None, delta=mock_delta_2)])
    mock_event_3 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason=None, delta=mock_delta_3)])
    mock_event_4 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason=None, delta=mock_delta_4)])
    mock_event_5 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason="tool_calls", delta=mock_delta_5)])
    mock_event_6 = unittest.mock.Mock()

    openai_client.chat.completions.create = unittest.mock.AsyncMock(
        return_value=agenerator([mock_event_1, mock_event_2, mock_event_3, mock_event_4, mock_event_5, mock_event_6])
    )

    messages = [{"role": "user", "content": [{"text": "calculate 2+2"}]}]
    response = model.stream(messages)
    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {}}},  # reasoning_content starts
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "\nI'm thinking"}}}},
        {"contentBlockStop": {}},  # reasoning_content ends
        {"contentBlockStart": {"start": {}}},  # text starts
        {"contentBlockDelta": {"delta": {"text": "I'll calculate"}}},
        {"contentBlockStop": {}},  # text ends, the first tool call takes over the stream
        {
            "contentBlockStart": {
                "start": {
                    "toolUse": {"toolUseId": mock_tool_call_1_part_1.id, "name": mock_tool_call_1_part_1.function.name}
                }
            }
        },
        {"contentBlockDelta": {"delta": {"toolUse": {"input": mock_tool_call_1_part_1.function.arguments}}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": mock_tool_call_1_part_2.function.arguments}}}},
        {"contentBlockStop": {}},
        {"contentBlockStart": {"start": {}}},  # text held back while the tool block was open
        {"contentBlockDelta": {"delta": {"text": "that for you"}}},
        {"contentBlockStop": {}},
        {
            "contentBlockStart": {
                "start": {
                    "toolUse": {"toolUseId": mock_tool_call_2_part_1.id, "name": mock_tool_call_2_part_1.function.name}
                }
            }
        },
        {"contentBlockDelta": {"delta": {"toolUse": {"input": mock_tool_call_2_part_1.function.arguments}}}},
        {"contentBlockDelta": {"delta": {"toolUse": {"input": mock_tool_call_2_part_2.function.arguments}}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "tool_use"}},
        {
            "metadata": {
                "usage": {
                    "inputTokens": mock_event_6.usage.prompt_tokens,
                    "outputTokens": mock_event_6.usage.completion_tokens,
                    "totalTokens": mock_event_6.usage.total_tokens,
                },
                "metrics": {"latencyMs": 0},
            }
        },
    ]

    assert len(tru_events) == len(exp_events)
    # Verify that format_request was called with the correct arguments
    expected_request = {
        "max_tokens": 1,
        "model": model_id,
        "messages": [{"role": "user", "content": [{"text": "calculate 2+2", "type": "text"}]}],
        "stream": True,
        "stream_options": {"include_usage": True},
        "tools": [],
    }
    openai_client.chat.completions.create.assert_called_once_with(**expected_request)


def _tool_call_fragment(index, arguments, tool_use_id=None, tool_name=None):
    """Build a streamed tool call fragment; only the opening fragment of an index carries id and name."""
    function = unittest.mock.Mock(arguments=arguments)
    function.name = tool_name
    return unittest.mock.Mock(index=index, id=tool_use_id, function=function)


def _tool_call_event(fragments, finish_reason=None):
    delta = unittest.mock.Mock(content=None, reasoning_content=None, tool_calls=fragments)
    return unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason=finish_reason, delta=delta)])


def _assemble_tool_uses(events):
    """Assemble streamed events into (toolUseId, input) pairs the way the event loop accumulates them."""
    tool_uses = []
    for event in events:
        if tool_use := event.get("contentBlockStart", {}).get("start", {}).get("toolUse"):
            tool_uses.append([tool_use["toolUseId"], ""])
        elif tool_use_delta := event.get("contentBlockDelta", {}).get("delta", {}).get("toolUse"):
            tool_uses[-1][1] += tool_use_delta["input"]

    return [tuple(tool_use) for tool_use in tool_uses]


@pytest.mark.asyncio
async def test_stream_yields_tool_input_deltas_while_the_turn_is_in_flight(openai_client, model, messages):
    """Guards against tool argument fragments only becoming observable after finish_reason (#3946)."""
    events = [
        _tool_call_event([_tool_call_fragment(0, '{"expression"', tool_use_id="c1", tool_name="calculator")]),
        _tool_call_event([_tool_call_fragment(0, ': "2+2"}')]),
        _tool_call_event([], finish_reason="tool_calls"),
        unittest.mock.Mock(usage=None),
    ]

    consumed = 0

    async def source():
        nonlocal consumed
        for event in events:
            consumed += 1
            yield event

    openai_client.chat.completions.create = unittest.mock.AsyncMock(return_value=source())

    consumed_at_first_input_delta = None
    streamed_events = []
    async for chunk in model.stream(messages):
        streamed_events.append(chunk)
        if consumed_at_first_input_delta is None and "toolUse" in chunk.get("contentBlockDelta", {}).get("delta", {}):
            consumed_at_first_input_delta = consumed

    tru_consumed_at_first_input_delta = consumed_at_first_input_delta
    exp_consumed_at_first_input_delta = 1
    assert tru_consumed_at_first_input_delta == exp_consumed_at_first_input_delta

    tru_tool_uses = _assemble_tool_uses(streamed_events)
    exp_tool_uses = [("c1", '{"expression": "2+2"}')]
    assert tru_tool_uses == exp_tool_uses


@pytest.mark.asyncio
async def test_stream_groups_tool_fragments_when_the_opening_fragment_has_no_identity(openai_client, model, messages):
    """Guards against starting a tool block from a fragment that carries no tool id or name (#3946)."""
    events = [
        _tool_call_fragment(0, '{"expression"'),
        _tool_call_fragment(0, ': "2+2"}', tool_use_id="c1", tool_name="calculator"),
    ]
    events = [_tool_call_event([events[0]]), _tool_call_event([events[1]]), _tool_call_event([], "tool_calls")]

    consumed = 0

    async def source():
        nonlocal consumed
        for event in events:
            consumed += 1
            yield event

    openai_client.chat.completions.create = unittest.mock.AsyncMock(return_value=source())

    consumed_at_first_input_delta = None
    streamed_events = []
    async for chunk in model.stream(messages):
        streamed_events.append(chunk)
        if consumed_at_first_input_delta is None and "toolUse" in chunk.get("contentBlockDelta", {}).get("delta", {}):
            consumed_at_first_input_delta = consumed

    tru_consumed_at_first_input_delta = consumed_at_first_input_delta
    exp_consumed_at_first_input_delta = len(events)
    assert tru_consumed_at_first_input_delta == exp_consumed_at_first_input_delta

    tru_inputs = [
        chunk["contentBlockDelta"]["delta"]["toolUse"]["input"]
        for chunk in streamed_events
        if "toolUse" in chunk.get("contentBlockDelta", {}).get("delta", {})
    ]
    exp_inputs = ['{"expression"', ': "2+2"}']
    assert tru_inputs == exp_inputs


@pytest.mark.asyncio
async def test_stream_closes_tool_block_when_the_stream_ends_without_finish_reason(
    openai_client, model, messages, alist
):
    """Guards against an inline tool block being left open when no finish_reason arrives (#3946)."""
    events = [
        _tool_call_event([_tool_call_fragment(0, '{"expression"', tool_use_id="c1", tool_name="calculator")]),
        _tool_call_event([_tool_call_fragment(0, ': "2+2"}')]),
    ]

    async def source():
        for event in events:
            yield event

    openai_client.chat.completions.create = unittest.mock.AsyncMock(return_value=source())

    streamed_events = await alist(model.stream(messages))

    tru_block_counts = (
        len([chunk for chunk in streamed_events if "contentBlockStart" in chunk]),
        len([chunk for chunk in streamed_events if "contentBlockStop" in chunk]),
    )
    exp_block_counts = (1, 1)
    assert tru_block_counts == exp_block_counts

    tru_tool_uses = _assemble_tool_uses(streamed_events)
    exp_tool_uses = [("c1", '{"expression": "2+2"}')]
    assert tru_tool_uses == exp_tool_uses


@pytest.mark.asyncio
async def test_stream_parallel_tool_calls_keep_inputs_separate(openai_client, model, messages, alist):
    """Guards against interleaved parallel tool call fragments merging into one input (#3946)."""
    events = [
        _tool_call_event(
            [
                _tool_call_fragment(0, '{"expression"', tool_use_id="c1", tool_name="calculator"),
                _tool_call_fragment(1, '{"city"', tool_use_id="c2", tool_name="weather"),
            ]
        ),
        _tool_call_event([_tool_call_fragment(0, ': "2+2"}'), _tool_call_fragment(1, ': "Paris"}')]),
        _tool_call_event([], finish_reason="tool_calls"),
        unittest.mock.Mock(usage=None),
    ]

    async def source():
        for event in events:
            yield event

    openai_client.chat.completions.create = unittest.mock.AsyncMock(return_value=source())

    streamed_events = await alist(model.stream(messages))

    tru_tool_uses = _assemble_tool_uses(streamed_events)
    exp_tool_uses = [("c1", '{"expression": "2+2"}'), ("c2", '{"city": "Paris"}')]
    assert tru_tool_uses == exp_tool_uses


@pytest.mark.asyncio
async def test_stream_accepts_vllm_reasoning_delta(openai_client, model, messages, agenerator, alist):
    reasoning_delta = unittest.mock.Mock(spec=["reasoning", "content", "tool_calls"])
    reasoning_delta.reasoning = "\nI'm thinking"
    reasoning_delta.content = None
    reasoning_delta.tool_calls = None

    stop_delta = unittest.mock.Mock(spec=["reasoning", "content", "tool_calls"])
    stop_delta.reasoning = None
    stop_delta.content = None
    stop_delta.tool_calls = None

    usage_event = unittest.mock.Mock(usage=None)
    openai_client.chat.completions.create = unittest.mock.AsyncMock(
        return_value=agenerator(
            [
                unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason=None, delta=reasoning_delta)]),
                unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason="stop", delta=stop_delta)]),
                usage_event,
            ]
        )
    )

    response = model.stream(messages)

    assert await alist(response) == [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {}}},
        {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "\nI'm thinking"}}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "end_turn"}},
    ]


@pytest.mark.asyncio
async def test_stream_empty(openai_client, model_id, model, agenerator, alist):
    mock_delta = unittest.mock.Mock(content=None, tool_calls=None, reasoning_content=None)

    mock_event_1 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason=None, delta=mock_delta)])
    mock_event_2 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason="stop", delta=mock_delta)])
    mock_event_3 = unittest.mock.Mock()
    mock_event_4 = unittest.mock.Mock(usage=None)

    openai_client.chat.completions.create = unittest.mock.AsyncMock(
        return_value=agenerator([mock_event_1, mock_event_2, mock_event_3, mock_event_4]),
    )

    messages = [{"role": "user", "content": []}]
    response = model.stream(messages)

    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"messageStop": {"stopReason": "end_turn"}},  # No content blocks when no content
    ]

    assert len(tru_events) == len(exp_events)
    expected_request = {
        "max_tokens": 1,
        "model": model_id,
        "messages": [],
        "stream": True,
        "stream_options": {"include_usage": True},
        "tools": [],
    }
    openai_client.chat.completions.create.assert_called_once_with(**expected_request)


@pytest.mark.asyncio
async def test_stream_with_empty_choices(openai_client, model, agenerator, alist):
    mock_delta = unittest.mock.Mock(content="content", tool_calls=None, reasoning_content=None)
    mock_usage = unittest.mock.Mock(prompt_tokens=10, completion_tokens=20, total_tokens=30)

    # Event with no choices attribute
    mock_event_1 = unittest.mock.Mock(spec=[])

    # Event with empty choices list
    mock_event_2 = unittest.mock.Mock(choices=[])

    # Valid event with content
    mock_event_3 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason=None, delta=mock_delta)])

    # Event with finish reason
    mock_event_4 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason="stop", delta=mock_delta)])

    # Final event with usage info
    mock_event_5 = unittest.mock.Mock(usage=mock_usage)

    openai_client.chat.completions.create = unittest.mock.AsyncMock(
        return_value=agenerator([mock_event_1, mock_event_2, mock_event_3, mock_event_4, mock_event_5])
    )

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    response = model.stream(messages)

    tru_events = await alist(response)
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {}}},  # text content starts
        {"contentBlockDelta": {"delta": {"text": "content"}}},
        {"contentBlockDelta": {"delta": {"text": "content"}}},
        {"contentBlockStop": {}},  # text content ends
        {"messageStop": {"stopReason": "end_turn"}},
        {
            "metadata": {
                "usage": {"inputTokens": 10, "outputTokens": 20, "totalTokens": 30},
                "metrics": {"latencyMs": 0},
            }
        },
    ]

    assert len(tru_events) == len(exp_events)
    expected_request = {
        "max_tokens": 1,
        "model": "m1",
        "messages": [{"role": "user", "content": [{"text": "test", "type": "text"}]}],
        "stream": True,
        "stream_options": {"include_usage": True},
        "tools": [],
    }
    openai_client.chat.completions.create.assert_called_once_with(**expected_request)


@pytest.mark.asyncio
async def test_stream_can_use_non_streaming_chat_completion(openai_client, model_id, messages, alist):
    mock_usage = unittest.mock.Mock(prompt_tokens=7, completion_tokens=3, total_tokens=10, prompt_tokens_details=None)
    mock_message = unittest.mock.Mock(content="done", tool_calls=None, reasoning_content=None, reasoning=None)
    mock_choice = unittest.mock.Mock(message=mock_message, finish_reason="stop")
    mock_response = unittest.mock.Mock(choices=[mock_choice], usage=mock_usage)

    openai_client.chat.completions.create = unittest.mock.AsyncMock(return_value=mock_response)
    model = OpenAIModel(model_id=model_id, stream=False, params={"max_tokens": 1})

    tru_events = await alist(model.stream(messages))
    exp_events = [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockStart": {"start": {}}},
        {"contentBlockDelta": {"delta": {"text": "done"}}},
        {"contentBlockStop": {}},
        {"messageStop": {"stopReason": "end_turn"}},
        {
            "metadata": {
                "usage": {"inputTokens": 7, "outputTokens": 3, "totalTokens": 10},
                "metrics": {"latencyMs": 0},
            }
        },
    ]

    assert tru_events == exp_events
    openai_client.chat.completions.create.assert_called_once_with(
        max_tokens=1,
        model=model_id,
        messages=[{"role": "user", "content": [{"text": "test", "type": "text"}]}],
        stream=False,
        tools=[],
    )


@pytest.mark.asyncio
async def test_structured_output(openai_client, model, test_output_model_cls, alist):
    messages = [{"role": "user", "content": [{"text": "Generate a person"}]}]

    mock_parsed_instance = test_output_model_cls(name="John", age=30)
    mock_choice = unittest.mock.Mock()
    mock_choice.message.parsed = mock_parsed_instance
    mock_response = unittest.mock.Mock()
    mock_response.choices = [mock_choice]

    openai_client.beta.chat.completions.parse = unittest.mock.AsyncMock(return_value=mock_response)

    stream = model.structured_output(test_output_model_cls, messages)
    events = await alist(stream)

    tru_result = events[-1]
    exp_result = {"output": test_output_model_cls(name="John", age=30)}
    assert tru_result == exp_result


@pytest.mark.asyncio
async def test_structured_output_forwards_request_params(openai_client, model_id, test_output_model_cls, alist):
    messages = [{"role": "user", "content": [{"text": "Generate a person"}]}]
    model = OpenAIModel(model_id=model_id, params={"max_tokens": 100, "temperature": 0.5})

    mock_parsed_instance = test_output_model_cls(name="John", age=30)
    mock_choice = unittest.mock.Mock()
    mock_choice.message.parsed = mock_parsed_instance
    mock_response = unittest.mock.Mock(choices=[mock_choice])
    openai_client.beta.chat.completions.parse = unittest.mock.AsyncMock(return_value=mock_response)

    stream = model.structured_output(test_output_model_cls, messages, system_prompt="Be precise.")
    events = await alist(stream)

    tru_result = events[-1]
    exp_result = {"output": test_output_model_cls(name="John", age=30)}
    assert tru_result == exp_result

    # Config params are forwarded; the streaming-only fields (stream, stream_options) are dropped.
    openai_client.beta.chat.completions.parse.assert_called_once_with(
        messages=[
            {"role": "system", "content": "Be precise."},
            {"role": "user", "content": [{"text": "Generate a person", "type": "text"}]},
        ],
        model=model_id,
        tools=[],
        max_tokens=100,
        temperature=0.5,
        response_format=test_output_model_cls,
    )


def _validation_error(output_model_cls, content):
    try:
        output_model_cls.model_validate_json(content)
    except pydantic.ValidationError as error:
        return error
    raise AssertionError("content is valid")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("content", "document_count"),
    [
        ('{"name":"John","age":30}\n{"name":"John","age":30}', 2),
        (' {"name": "John", "age": 30} {"age":30,"name":"John"}\n{"name":"John","age":30}\n', 3),
    ],
)
async def test_structured_output_repeated_document(
    openai_client, model, messages, test_output_model_cls, alist, caplog, content, document_count
):
    error = _validation_error(test_output_model_cls, content)
    openai_client.beta.chat.completions.parse = unittest.mock.AsyncMock(side_effect=error)

    with caplog.at_level("WARNING", logger="strands.models.openai"):
        events = await alist(model.structured_output(test_output_model_cls, messages))

    assert events[-1] == {"output": test_output_model_cls(name="John", age=30)}
    assert [record.getMessage() for record in caplog.records] == [
        f"document_count=<{document_count}> | OpenAI returned the structured output repeated"
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "content",
    [
        '{"name":"John","age":30}\n{"name":"Jane","age":31}',
        '{"name":"John","age":30} trailing',
        '{"name":"John"}',
        '{"name":"John","age":30}\n{"name":"John","age":30}\n{"name":"Jo',
        pytest.param('{"name":"John","age":30}\n' + "[" * 100_000 + "]" * 100_000, id="deeply-nested"),
        pytest.param('{"name":"John","age":30}\n' + "1" * 4301, id="int-too-long"),
    ],
)
async def test_structured_output_invalid_content_raises(openai_client, model, messages, test_output_model_cls, content):
    error = _validation_error(test_output_model_cls, content)
    openai_client.beta.chat.completions.parse = unittest.mock.AsyncMock(side_effect=error)

    with pytest.raises(pydantic.ValidationError) as raised:
        await anext(model.structured_output(test_output_model_cls, messages))

    assert raised.value is error


@pytest.mark.asyncio
async def test_structured_output_repeated_document_too_deep_to_compare_raises(
    openai_client, model, messages, test_output_model_cls
):
    class TooDeep(dict):
        def __eq__(self, other):
            raise RecursionError

    content = '{"name":"John","age":30}\n{"name":"John","age":30}'
    error = _validation_error(test_output_model_cls, content)
    openai_client.beta.chat.completions.parse = unittest.mock.AsyncMock(side_effect=error)

    with unittest.mock.patch.object(json.JSONDecoder, "raw_decode", side_effect=[(TooDeep(), 24), (TooDeep(), 24)]):
        with pytest.raises(pydantic.ValidationError) as raised:
            await anext(model.structured_output(test_output_model_cls, messages))

    assert raised.value is error


@pytest.mark.asyncio
async def test_structured_output_repeated_json_field_raises(openai_client, model, messages):
    class Report(pydantic.BaseModel):
        name: str = "default"
        payload: pydantic.Json[Any] = None

    error = _validation_error(Report, '{"name":"real","payload":"{\\"name\\":\\"x\\"}{\\"name\\":\\"x\\"}"}')
    openai_client.beta.chat.completions.parse = unittest.mock.AsyncMock(side_effect=error)

    with pytest.raises(pydantic.ValidationError) as raised:
        await anext(model.structured_output(Report, messages))

    assert raised.value is error


@pytest.mark.asyncio
async def test_structured_output_repeated_invalid_document_raises(
    openai_client, model, messages, test_output_model_cls, caplog
):
    content = '{"name":"John","age":"thirty"}\n{"name":"John","age":"thirty"}'
    error = _validation_error(test_output_model_cls, content)
    openai_client.beta.chat.completions.parse = unittest.mock.AsyncMock(side_effect=error)

    with caplog.at_level("WARNING", logger="strands.models.openai"):
        with pytest.raises(pydantic.ValidationError) as raised:
            await anext(model.structured_output(test_output_model_cls, messages))

    expected = _validation_error(test_output_model_cls, '{"name":"John","age":"thirty"}')
    assert raised.value.errors() == expected.errors()
    assert caplog.records == []


def test_config_validation_warns_on_unknown_keys(openai_client, captured_warnings):
    """Test that unknown config keys emit a warning."""
    OpenAIModel({"api_key": "test"}, model_id="test-model", invalid_param="test")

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


@pytest.mark.parametrize(
    "new_data_type, prev_data_type, expected_chunks, expected_data_type",
    [
        ("text", None, [{"contentBlockStart": {"start": {}}}], "text"),
        (
            "reasoning_content",
            "text",
            [{"contentBlockStop": {}}, {"contentBlockStart": {"start": {}}}],
            "reasoning_content",
        ),
        ("text", "text", [], "text"),
    ],
)
def test__stream_switch_content(model, new_data_type, prev_data_type, expected_chunks, expected_data_type):
    """Test _stream_switch_content method for content type switching."""
    chunks, data_type = model._stream_switch_content(new_data_type, prev_data_type)
    assert chunks == expected_chunks
    assert data_type == expected_data_type


_OPENAI_URL = "https://api.openai.com/v1/"
_MANTLE_URL = "https://bedrock-mantle.us-east-1.api.aws/openai/v1/"
_PROXY_URL = "http://localhost:4000/v1/"


@pytest.fixture
def stream_request(openai_client, agenerator, alist, messages, tool_specs):
    """Stream once and return the request the client was sent."""

    async def stream_request(base_url, model_id, params=None, with_tools=True):
        if base_url:
            openai_client.base_url = httpx.URL(base_url)
        mock_delta = unittest.mock.Mock(content=None, tool_calls=None, reasoning_content=None)
        mock_events = [
            unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason="stop", delta=mock_delta)]),
            unittest.mock.Mock(usage=None),
        ]
        openai_client.chat.completions.create = unittest.mock.AsyncMock(return_value=agenerator(mock_events))
        model = OpenAIModel(model_id=model_id, params=params)
        await alist(model.stream(messages, tool_specs if with_tools else None))
        return openai_client.chat.completions.create.call_args.kwargs

    return stream_request


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("base_url", "model_id"),
    [
        (_OPENAI_URL, "gpt-6-sol"),
        ("https://API.OPENAI.COM:443/v1/", "gpt-6-sol"),
        (_MANTLE_URL, "openai.gpt-6.1-terra"),
    ],
)
async def test_stream_turns_reasoning_off_when_the_model_takes_tools_only_without_it(
    stream_request, base_url, model_id, messages, tool_specs
):
    with pytest.warns(UserWarning, match=f"model_id=<{model_id}> .* sending reasoning_effort='none'"):
        tru_request = await stream_request(base_url, model_id)
    exp_request = {**OpenAIModel(model_id=model_id).format_request(messages, tool_specs), "reasoning_effort": "none"}

    assert tru_request == exp_request


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("base_url", "model_id", "params", "with_tools"),
    [
        (_OPENAI_URL, "gpt-6-sol", None, False),
        (_OPENAI_URL, "gpt-6-sol", {"reasoning_effort": "none"}, True),
        (_OPENAI_URL, "gpt-6-sol", {"reasoning_effort": "low"}, True),
        (_OPENAI_URL, "gpt-6-astra", None, True),
        (_OPENAI_URL, "gpt-6.1-sol", {"reasoning_effort": "none"}, True),
        (_MANTLE_URL, "openai.gpt-6.1-sol", None, True),
        (_OPENAI_URL, "gpt-5.4", {"reasoning_effort": "low"}, True),
        (_PROXY_URL, "gpt-6-sol", None, True),
        ("https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/", "openai.gpt-6.1-terra", None, True),
        ("https://api.openai.com.evil.example/v1/", "gpt-6-sol", None, True),
        (None, "gpt-6-sol", None, True),
    ],
)
async def test_stream_sends_the_request_as_formatted_unless_it_turns_reasoning_off(
    stream_request, base_url, model_id, params, with_tools, messages, tool_specs, recwarn
):
    tru_request = await stream_request(base_url, model_id, params, with_tools)
    exp_request = OpenAIModel(model_id=model_id, params=params).format_request(
        messages, tool_specs if with_tools else None
    )

    assert tru_request == exp_request
    assert not [warning for warning in recwarn if "accepts tools" in str(warning.message)]


def _api_error(error_type, param):
    """An OpenAI error with the body OpenAI and Bedrock Mantle send for a rejected request."""
    return error_type(
        message="Function tools with reasoning_effort are not supported",
        response=unittest.mock.MagicMock(history=[], next_request=None),
        body={"message": "Function tools with reasoning_effort are not supported", "param": param},
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("base_url", "model_id", "params"),
    [
        (_OPENAI_URL, "gpt-6-astra", None),
        (_OPENAI_URL, "gpt-6.1-sol", {"reasoning_effort": "none"}),
        (_MANTLE_URL, "openai.gpt-6.1-sol", None),
    ],
)
async def test_stream_points_to_the_responses_api_when_tools_are_rejected_for_a_model_that_takes_none(
    openai_client, messages, tool_specs, alist, base_url, model_id, params
):
    error = _api_error(openai.BadRequestError, "reasoning_effort")
    openai_client.base_url = httpx.URL(base_url)
    openai_client.chat.completions.create.side_effect = error
    model = OpenAIModel(model_id=model_id, params=params)

    with pytest.raises(openai.BadRequestError) as exc_info:
        await alist(model.stream(messages, tool_specs))

    assert exc_info.value.message == (
        f"Function tools with reasoning_effort are not supported {model_id} does not accept tools on the"
        " Chat Completions API with any reasoning_effort. Use OpenAIResponsesModel instead."
    )
    assert exc_info.value.__cause__ is error
    assert exc_info.value.response is error.response
    assert exc_info.value.body == error.body


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("base_url", "model_id", "with_tools", "error_type", "param"),
    [
        (_OPENAI_URL, "gpt-6-astra", False, openai.BadRequestError, "reasoning_effort"),
        (_OPENAI_URL, "gpt-6-sol", True, openai.BadRequestError, "reasoning_effort"),
        (_PROXY_URL, "gpt-6-astra", True, openai.BadRequestError, "reasoning_effort"),
        (_OPENAI_URL, "gpt-6-astra", True, openai.BadRequestError, "max_completion_tokens"),
        (_OPENAI_URL, "gpt-6-astra", True, openai.BadRequestError, None),
        (_OPENAI_URL, "gpt-6-astra", True, openai.InternalServerError, "reasoning_effort"),
    ],
)
async def test_stream_passes_an_error_through_unless_tools_are_rejected_for_a_model_that_takes_none(
    openai_client, messages, tool_specs, alist, base_url, model_id, with_tools, error_type, param
):
    error = _api_error(error_type, param)
    openai_client.base_url = httpx.URL(base_url)
    openai_client.chat.completions.create.side_effect = error
    model = OpenAIModel(model_id=model_id, params={"reasoning_effort": "low"})

    with pytest.raises(error_type) as exc_info:
        await alist(model.stream(messages, tool_specs if with_tools else None))

    assert exc_info.value is error


def test_format_request_messages_excludes_reasoning_content():
    """Test that reasoningContent is excluded from formatted messages."""
    messages = [
        {
            "content": [
                {"text": "Hello"},
                {"reasoningContent": {"reasoningText": {"text": "excluded"}}},
            ],
            "role": "user",
        },
    ]

    tru_result = OpenAIModel.format_request_messages(messages)

    # Only text content should be included
    exp_result = [
        {
            "content": [{"text": "Hello", "type": "text"}],
            "role": "user",
        },
    ]
    assert tru_result == exp_result


def test_format_request_warns_once_for_reasoning_content_across_history(model, caplog):
    """Warns once per request regardless of how many messages carry reasoning (#4990)."""
    caplog.set_level(logging.WARNING, logger="strands.models.openai")
    reasoning_turn = {
        "role": "assistant",
        "content": [{"reasoningContent": {"reasoningText": {"text": "thinking"}}}, {"text": "step"}],
    }
    messages = [{"role": "user", "content": [{"text": "go"}]}, reasoning_turn, reasoning_turn, reasoning_turn]

    model.format_request(messages)

    tru_messages = [
        record.getMessage() for record in caplog.records if "reasoningContent is not supported" in record.getMessage()
    ]
    exp_messages = [
        "count=<3> | reasoningContent is not supported in multi-turn conversations with the Chat Completions API"
    ]
    assert tru_messages == exp_messages


def test_format_request_does_not_warn_without_reasoning_content(model, messages, caplog):
    caplog.set_level(logging.WARNING, logger="strands.models.openai")

    model.format_request(messages)

    assert "reasoningContent is not supported" not in caplog.text


@pytest.mark.asyncio
async def test_structured_output_context_overflow_exception(openai_client, model, messages, test_output_model_cls):
    """Test that structured output also handles context overflow properly."""
    # Create a mock OpenAI BadRequestError with context_length_exceeded code
    mock_error = openai.BadRequestError(
        message="This model's maximum context length is 4096 tokens. However, your messages resulted in 5000 tokens.",
        response=unittest.mock.MagicMock(),
        body={"error": {"code": "context_length_exceeded"}},
    )
    mock_error.code = "context_length_exceeded"

    # Configure the mock client to raise the context overflow error
    openai_client.beta.chat.completions.parse.side_effect = mock_error

    # Test that the structured_output method converts the error properly
    with pytest.raises(ContextWindowOverflowException) as exc_info:
        async for _ in model.structured_output(test_output_model_cls, messages):
            pass

    # Verify the exception message contains the original error
    assert "maximum context length" in str(exc_info.value)
    assert exc_info.value.__cause__ == mock_error


@pytest.mark.asyncio
async def test_stream_context_overflow_exception(openai_client, model, messages):
    """Test that OpenAI context overflow errors are properly converted to ContextWindowOverflowException."""
    # Create a mock OpenAI BadRequestError with context_length_exceeded code
    mock_error = openai.BadRequestError(
        message="This model's maximum context length is 4096 tokens. However, your messages resulted in 5000 tokens.",
        response=unittest.mock.MagicMock(),
        body={"error": {"code": "context_length_exceeded"}},
    )
    mock_error.code = "context_length_exceeded"

    # Configure the mock client to raise the context overflow error
    openai_client.chat.completions.create.side_effect = mock_error

    # Test that the stream method converts the error properly
    with pytest.raises(ContextWindowOverflowException) as exc_info:
        async for _ in model.stream(messages):
            pass

    # Verify the exception message contains the original error
    assert "maximum context length" in str(exc_info.value)
    assert exc_info.value.__cause__ == mock_error


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error_message",
    [
        "Input is too long for requested model",
        "input length and `max_tokens` exceed context limit",
        "too many total text bytes",
        "prompt tokens exceed customer model maximum",
        "MAXIMUM CONTEXT LENGTH EXCEEDED",
    ],
)
async def test_stream_alternative_context_overflow_messages(openai_client, model, messages, error_message):
    """Test that alternative context overflow messages in APIError are properly converted."""
    # Create a mock OpenAI APIError with alternative context overflow message
    mock_error = openai.APIError(
        message=error_message,
        request=unittest.mock.MagicMock(),
        body={"error": {"message": error_message}},
    )

    # Configure the mock client to raise the APIError
    openai_client.chat.completions.create.side_effect = mock_error

    # Test that the stream method converts the error properly
    with pytest.raises(ContextWindowOverflowException) as exc_info:
        async for _ in model.stream(messages):
            pass

    # Verify the exception message contains the original error
    assert error_message in str(exc_info.value)
    assert exc_info.value.__cause__ == mock_error


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error_message",
    [
        "Input is too long for requested model",
        "input length and `max_tokens` exceed context limit",
        "too many total text bytes",
        "prompt tokens exceed customer model maximum",
        "MAXIMUM CONTEXT LENGTH EXCEEDED",
    ],
)
async def test_structured_output_alternative_context_overflow_messages(
    openai_client, model, messages, test_output_model_cls, error_message
):
    """Test that alternative context overflow messages in APIError are properly converted in structured output."""
    # Create a mock OpenAI APIError with alternative context overflow message
    mock_error = openai.APIError(
        message=error_message,
        request=unittest.mock.MagicMock(),
        body={"error": {"message": error_message}},
    )

    # Configure the mock client to raise the APIError
    openai_client.beta.chat.completions.parse.side_effect = mock_error

    # Test that the structured_output method converts the error properly
    with pytest.raises(ContextWindowOverflowException) as exc_info:
        async for _ in model.structured_output(test_output_model_cls, messages):
            pass

    # Verify the exception message contains the original error
    assert error_message in str(exc_info.value)
    assert exc_info.value.__cause__ == mock_error


@pytest.mark.asyncio
async def test_stream_api_error_passthrough(openai_client, model, messages):
    """Test that APIError without overflow messages passes through unchanged."""
    # Create a mock OpenAI APIError without overflow message
    mock_error = openai.APIError(
        message="Some other API error",
        request=unittest.mock.MagicMock(),
        body={"error": {"message": "Some other API error"}},
    )

    # Configure the mock client to raise the APIError
    openai_client.chat.completions.create.side_effect = mock_error

    # Test that APIError without overflow messages passes through
    with pytest.raises(openai.APIError) as exc_info:
        async for _ in model.stream(messages):
            pass

    # Verify the original exception is raised, not ContextWindowOverflowException
    assert exc_info.value == mock_error


@pytest.mark.asyncio
async def test_stream_other_bad_request_errors_passthrough(openai_client, model, messages):
    """Test that other BadRequestError exceptions are not converted to ContextWindowOverflowException."""
    # Create a mock OpenAI BadRequestError with a different error code
    mock_error = openai.BadRequestError(
        message="Invalid parameter value",
        response=unittest.mock.MagicMock(),
        body={"error": {"code": "invalid_parameter"}},
    )
    mock_error.code = "invalid_parameter"

    # Configure the mock client to raise the non-context error
    openai_client.chat.completions.create.side_effect = mock_error

    # Test that other BadRequestError exceptions pass through unchanged
    with pytest.raises(openai.BadRequestError) as exc_info:
        async for _ in model.stream(messages):
            pass

    # Verify the original exception is raised, not ContextWindowOverflowException
    assert exc_info.value == mock_error


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("mock_error", "expected_exception"),
    [
        (
            openai.APIStatusError(
                "opaque provider failure",
                response=httpx.Response(
                    429,
                    request=httpx.Request("POST", "https://api.openai.com/v1/chat/completions"),
                ),
                body=None,
            ),
            ModelThrottledException,
        ),
        (
            openai.APIError(
                message="prompt tokens exceed customer model maximum",
                request=unittest.mock.MagicMock(),
                body=None,
            ),
            ContextWindowOverflowException,
        ),
    ],
)
async def test_stream_classifies_error_during_iteration(openai_client, model, messages, mock_error, expected_exception):
    async def error_generator():
        yield unittest.mock.Mock(choices=[])
        raise mock_error

    openai_client.chat.completions.create = unittest.mock.AsyncMock(return_value=error_generator())

    with pytest.raises(expected_exception) as exc_info:
        async for _ in model.stream(messages):
            pass

    assert exc_info.value.__cause__ is mock_error


@pytest.mark.asyncio
async def test_stream_http_429_as_throttle(openai_client, model, messages):
    request = httpx.Request("POST", "https://api.openai.com/v1/chat/completions")
    response = httpx.Response(429, request=request)
    mock_error = openai.APIStatusError("opaque provider failure", response=response, body=None)
    openai_client.chat.completions.create.side_effect = mock_error

    with pytest.raises(ModelThrottledException, match="opaque provider failure") as exc_info:
        async for _ in model.stream(messages):
            pass

    assert exc_info.value.__cause__ is mock_error


@pytest.mark.asyncio
async def test_structured_output_rate_limit_message(openai_client, model, messages, test_output_model_cls):
    mock_error = openai.APIError(
        message="Too many requests from provider",
        request=unittest.mock.MagicMock(),
        body={"error": {"message": "Too many requests from provider"}},
    )
    openai_client.beta.chat.completions.parse.side_effect = mock_error

    with pytest.raises(ModelThrottledException, match="Too many requests") as exc_info:
        async for _ in model.structured_output(test_output_model_cls, messages):
            pass

    assert exc_info.value.__cause__ is mock_error


@pytest.mark.asyncio
async def test_stream_rate_limit_as_throttle(openai_client, model, messages):
    """Test that all rate limit errors are converted to ModelThrottledException."""

    # Create a mock OpenAI RateLimitError (any type of rate limit)
    mock_error = openai.RateLimitError(
        message="Request too large for gpt-4o on tokens per min (TPM): Limit 30000, Requested 117505.",
        response=unittest.mock.MagicMock(),
        body={"error": {"code": "rate_limit_exceeded"}},
    )
    mock_error.code = "rate_limit_exceeded"

    # Configure the mock client to raise the rate limit error
    openai_client.chat.completions.create.side_effect = mock_error

    # Test that the stream method converts the error properly
    with pytest.raises(ModelThrottledException) as exc_info:
        async for _ in model.stream(messages):
            pass

    # Verify the exception message contains the original error
    assert "tokens per min" in str(exc_info.value)
    assert exc_info.value.__cause__ == mock_error


@pytest.mark.asyncio
async def test_stream_request_rate_limit_as_throttle(openai_client, model, messages):
    """Test that request-based rate limit errors are converted to ModelThrottledException."""

    # Create a mock OpenAI RateLimitError for request-based rate limiting
    mock_error = openai.RateLimitError(
        message="Rate limit reached for requests per minute.",
        response=unittest.mock.MagicMock(),
        body={"error": {"code": "rate_limit_exceeded"}},
    )
    mock_error.code = "rate_limit_exceeded"

    # Configure the mock client to raise the request rate limit error
    openai_client.chat.completions.create.side_effect = mock_error

    # Test that the stream method converts the error properly
    with pytest.raises(ModelThrottledException) as exc_info:
        async for _ in model.stream(messages):
            pass

    # Verify the exception message contains the original error
    assert "Rate limit reached" in str(exc_info.value)
    assert exc_info.value.__cause__ == mock_error


@pytest.mark.asyncio
async def test_structured_output_rate_limit_as_throttle(openai_client, model, messages, test_output_model_cls):
    """Test that structured output handles rate limit errors properly."""

    # Create a mock OpenAI RateLimitError
    mock_error = openai.RateLimitError(
        message="Request too large for gpt-4o on tokens per min (TPM): Limit 30000, Requested 117505.",
        response=unittest.mock.MagicMock(),
        body={"error": {"code": "rate_limit_exceeded"}},
    )
    mock_error.code = "rate_limit_exceeded"

    # Configure the mock client to raise the rate limit error
    openai_client.beta.chat.completions.parse.side_effect = mock_error

    # Test that the structured_output method converts the error properly
    with pytest.raises(ModelThrottledException) as exc_info:
        async for _ in model.structured_output(test_output_model_cls, messages):
            pass

    # Verify the exception message contains the original error
    assert "tokens per min" in str(exc_info.value)
    assert exc_info.value.__cause__ == mock_error


def test_format_request_messages_with_system_prompt_content():
    """Test format_request_messages with system_prompt_content parameter."""
    messages = [{"role": "user", "content": [{"text": "Hello"}]}]
    system_prompt_content = [{"text": "You are a helpful assistant."}]

    result = OpenAIModel.format_request_messages(messages, system_prompt_content=system_prompt_content)

    expected = [
        {"role": "system", "content": "You are a helpful assistant."},
        {"role": "user", "content": [{"text": "Hello", "type": "text"}]},
    ]

    assert result == expected


def test_format_request_messages_with_none_system_prompt_content():
    """Test format_request_messages with system_prompt_content parameter."""
    messages = [{"role": "user", "content": [{"text": "Hello"}]}]

    result = OpenAIModel.format_request_messages(messages)

    expected = [{"role": "user", "content": [{"text": "Hello", "type": "text"}]}]

    assert result == expected


def test_format_request_messages_drops_cache_points():
    """Test that cache points are dropped in OpenAI format_request_messages."""
    messages = [{"role": "user", "content": [{"text": "Hello"}]}]
    system_prompt_content = [{"text": "You are a helpful assistant."}, {"cachePoint": {"type": "default"}}]

    result = OpenAIModel.format_request_messages(messages, system_prompt_content=system_prompt_content)

    # Cache points should be dropped, only text content included
    expected = [
        {"role": "system", "content": "You are a helpful assistant."},
        {"role": "user", "content": [{"text": "Hello", "type": "text"}]},
    ]

    assert result == expected


@pytest.mark.asyncio
async def test_stream_with_injected_client(model_id, agenerator, alist):
    """Test that stream works with an injected client and doesn't close it."""
    # Create a mock injected client
    mock_injected_client = unittest.mock.AsyncMock()
    mock_injected_client.close = unittest.mock.AsyncMock()

    mock_delta = unittest.mock.Mock(content="Hello", tool_calls=None, reasoning_content=None)
    mock_event_1 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason=None, delta=mock_delta)])
    mock_event_2 = unittest.mock.Mock(choices=[unittest.mock.Mock(finish_reason="stop", delta=mock_delta)])
    mock_event_3 = unittest.mock.Mock()

    mock_injected_client.chat.completions.create = unittest.mock.AsyncMock(
        return_value=agenerator([mock_event_1, mock_event_2, mock_event_3])
    )

    # Create model with injected client
    model = OpenAIModel(client=mock_injected_client, model_id=model_id, params={"max_tokens": 1})

    messages = [{"role": "user", "content": [{"text": "test"}]}]
    response = model.stream(messages)
    tru_events = await alist(response)

    # Verify events were generated
    assert len(tru_events) > 0

    # Verify the injected client was used
    mock_injected_client.chat.completions.create.assert_called_once()

    # Verify the injected client was NOT closed
    mock_injected_client.close.assert_not_called()


@pytest.mark.asyncio
async def test_structured_output_with_injected_client(model_id, test_output_model_cls, alist):
    """Test that structured_output works with an injected client and doesn't close it."""
    # Create a mock injected client
    mock_injected_client = unittest.mock.AsyncMock()
    mock_injected_client.close = unittest.mock.AsyncMock()

    mock_parsed_instance = test_output_model_cls(name="John", age=30)
    mock_choice = unittest.mock.Mock()
    mock_choice.message.parsed = mock_parsed_instance
    mock_response = unittest.mock.Mock()
    mock_response.choices = [mock_choice]

    mock_injected_client.beta.chat.completions.parse = unittest.mock.AsyncMock(return_value=mock_response)

    # Create model with injected client
    model = OpenAIModel(client=mock_injected_client, model_id=model_id, params={"max_tokens": 1})

    messages = [{"role": "user", "content": [{"text": "Generate a person"}]}]
    stream = model.structured_output(test_output_model_cls, messages)
    events = await alist(stream)

    # Verify output was generated
    assert len(events) == 1
    assert events[0] == {"output": test_output_model_cls(name="John", age=30)}

    # Verify the injected client was used
    mock_injected_client.beta.chat.completions.parse.assert_called_once()

    # Verify the injected client was NOT closed
    mock_injected_client.close.assert_not_called()


def test_init_with_both_client_and_client_args_raises_error():
    """Test that providing both client and client_args raises ValueError."""
    mock_client = unittest.mock.AsyncMock()

    with pytest.raises(ValueError, match="Only one of 'client' or 'client_args' should be provided"):
        OpenAIModel(client=mock_client, client_args={"api_key": "test"}, model_id="test-model")


def test_format_request_filters_s3_source_image(model, caplog):
    """Test that images with Location sources are filtered out with warning."""
    caplog.set_level(logging.WARNING, logger="strands.models.openai")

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
    formatted_content = request["messages"][0]["content"]
    assert len(formatted_content) == 1
    assert formatted_content[0]["type"] == "text"
    assert "Location sources are not supported by OpenAI" in caplog.text


def test_format_request_skips_message_cache_point(model, caplog):
    caplog.set_level(logging.WARNING, logger="strands.models.openai")

    messages = [{"role": "user", "content": [{"text": "durable prefix"}, {"cachePoint": {"type": "default"}}]}]

    request = model.format_request(messages)

    assert request["messages"][0]["content"] == [{"text": "durable prefix", "type": "text"}]
    assert "cachePoint content block is not supported by OpenAI" in caplog.text


def test_format_request_filters_location_source_document(model, caplog):
    """Test that documents with Location sources are filtered out with warning."""
    caplog.set_level(logging.WARNING, logger="strands.models.openai")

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
    formatted_content = request["messages"][0]["content"]
    assert len(formatted_content) == 1
    assert formatted_content[0]["type"] == "text"
    assert "Location sources are not supported by OpenAI" in caplog.text


def test_format_request_messages_with_tool_calls_no_content():
    """Test that assistant messages with only tool calls are included and have no content field."""
    messages = [
        {"role": "user", "content": [{"text": "Use the calculator"}]},
        {
            "role": "assistant",
            "content": [
                {
                    "toolUse": {
                        "input": {"expression": "2+2"},
                        "name": "calculator",
                        "toolUseId": "c1",
                    },
                },
            ],
        },
    ]

    tru_result = OpenAIModel.format_request_messages(messages)

    exp_result = [
        {"role": "user", "content": [{"text": "Use the calculator", "type": "text"}]},
        {
            "role": "assistant",
            "tool_calls": [
                {
                    "function": {"arguments": '{"expression": "2+2"}', "name": "calculator"},
                    "id": "c1",
                    "type": "function",
                }
            ],
        },
    ]
    assert tru_result == exp_result


def test_format_request_messages_multiple_tool_calls_with_images():
    """Test that multiple tool calls with image results are formatted correctly.

    OpenAI requires all tool response messages to immediately follow the assistant
    message with tool_calls, before any other messages. When tools return images,
    the images are moved to user messages, but these must come after ALL tool messages.
    """
    messages = [
        {"role": "user", "content": [{"text": "Run the tools"}]},
        {
            "role": "assistant",
            "content": [
                {"toolUse": {"input": {}, "name": "tool1", "toolUseId": "call_1"}},
                {"toolUse": {"input": {}, "name": "tool2", "toolUseId": "call_2"}},
            ],
        },
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "call_1",
                        "content": [{"image": {"format": "png", "source": {"bytes": b"img1"}}}],
                        "status": "success",
                    }
                },
                {
                    "toolResult": {
                        "toolUseId": "call_2",
                        "content": [{"image": {"format": "png", "source": {"bytes": b"img2"}}}],
                        "status": "success",
                    }
                },
            ],
        },
    ]

    tru_result = OpenAIModel.format_request_messages(messages)

    image_placeholder = (
        "Tool successfully returned an image. The image is being provided in the following user message."
    )
    exp_result = [
        {"role": "user", "content": [{"text": "Run the tools", "type": "text"}]},
        {
            "role": "assistant",
            "tool_calls": [
                {"function": {"arguments": "{}", "name": "tool1"}, "id": "call_1", "type": "function"},
                {"function": {"arguments": "{}", "name": "tool2"}, "id": "call_2", "type": "function"},
            ],
        },
        {
            "role": "tool",
            "tool_call_id": "call_1",
            "content": [{"type": "text", "text": image_placeholder}],
        },
        {
            "role": "tool",
            "tool_call_id": "call_2",
            "content": [{"type": "text", "text": image_placeholder}],
        },
        {
            "role": "user",
            "content": [
                {
                    "image_url": {"detail": "auto", "format": "image/png", "url": "data:image/png;base64,aW1nMQ=="},
                    "type": "image_url",
                }
            ],
        },
        {
            "role": "user",
            "content": [
                {
                    "image_url": {"detail": "auto", "format": "image/png", "url": "data:image/png;base64,aW1nMg=="},
                    "type": "image_url",
                }
            ],
        },
    ]
    assert tru_result == exp_result


# =============================================================================
# Bedrock Mantle (bedrock_mantle_config) integration with OpenAIModel
# =============================================================================


class TestOpenAIModelBedrockMantleConfig:
    @pytest.fixture
    def mock_provide_token(self):
        with unittest.mock.patch("aws_bedrock_token_generator.provide_token") as mock:
            mock.return_value = "bedrock-api-key-deadbeef&Version=1"
            yield mock

    def test_bedrock_mantle_config_sets_base_url_and_api_key(self, openai_client, mock_provide_token):
        """bedrock_mantle_config produces the Mantle base_url and a minted bearer token as api_key."""
        _ = openai_client
        model = OpenAIModel(model_id="openai.gpt-oss-120b", bedrock_mantle_config={"region": "us-east-1"})

        # Token is minted lazily per request, so inspect the resolved kwargs.
        resolved = model._resolve_client_args()
        assert resolved["base_url"] == "https://bedrock-mantle.us-east-1.api.aws/v1"
        assert resolved["api_key"] == "bedrock-api-key-deadbeef&Version=1"
        # Optional kwargs aren't forwarded so provide_token's own defaults apply.
        mock_provide_token.assert_called_once_with(region="us-east-1")

    def test_bedrock_mantle_config_uses_openai_path_for_gpt5(self, openai_client, mock_provide_token):
        """gpt-5.* models are routed through the /openai/v1 Mantle path."""
        _ = openai_client
        _ = mock_provide_token
        model = OpenAIModel(model_id="openai.gpt-5.4", bedrock_mantle_config={"region": "us-east-1"})

        resolved = model._resolve_client_args()
        assert resolved["base_url"] == "https://bedrock-mantle.us-east-1.api.aws/openai/v1"

    @pytest.mark.parametrize(
        ("model_id", "expected_path"),
        [
            # Regression for #3654: Mantle rejects the wrong base path with HTTP 400
            # validation_error. The affected ids use /openai/v1; controls below pin /v1.
            ("xai.grok-4.3", "/openai/v1"),
            ("google.gemma-4-31b", "/openai/v1"),
            ("google.gemma-4-26b-a4b", "/openai/v1"),
            ("google.gemma-4-e2b", "/openai/v1"),
            ("openai.gpt-5.6-terra", "/openai/v1"),
            ("openai.gpt-5.6-cyber", "/openai/v1"),
            ("openai.gpt-daybreak-blue-5.6-sol", "/openai/v1"),
            ("openai.gpt-6-astra", "/openai/v1"),
            ("openai.gpt-6.1-sol", "/openai/v1"),
            # Gemma 3 is served from /v1 while Gemma 4 is not, so `google.` cannot be a prefix.
            ("google.gemma-3-27b-it", "/v1"),
            ("google.gemma-3-4b-it", "/v1"),
            ("openai.gpt-oss-120b", "/v1"),
            ("openai.gpt-oss-safeguard-20b", "/v1"),
            ("qwen.qwen3-32b", "/v1"),
            ("deepseek.v3.2", "/v1"),
            ("mistral.ministral-3-8b-instruct", "/v1"),
            ("zai.glm-5", "/v1"),
            ("moonshotai.kimi-k2.5", "/v1"),
            ("minimax.minimax-m2", "/v1"),
            ("nvidia.nemotron-nano-9b-v2", "/v1"),
            ("writer.palmyra-vision-7b", "/v1"),
        ],
    )
    def test_bedrock_mantle_config_base_path_per_model(
        self, model_id, expected_path, openai_client, mock_provide_token
    ):
        """Each Mantle model resolves to the base path it is actually served from."""
        _ = openai_client
        _ = mock_provide_token
        model = OpenAIModel(model_id=model_id, bedrock_mantle_config={"region": "us-east-1"})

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
        """Ids beyond the verified catalog: a known line routes by prefix, a new line falls to /v1."""
        _ = openai_client
        _ = mock_provide_token
        model = OpenAIModel(model_id=model_id, bedrock_mantle_config={"region": "us-east-1"})

        resolved = model._resolve_client_args()
        assert resolved["base_url"] == f"https://bedrock-mantle.us-east-1.api.aws{expected_path}"

    def test_bedrock_mantle_config_forwards_credentials_provider_and_expiry(self, openai_client, mock_provide_token):
        """Optional credentials_provider and expiry are forwarded to provide_token."""
        _ = openai_client
        from datetime import timedelta

        provider = unittest.mock.Mock()
        model = OpenAIModel(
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
        """Each call to _resolve_client_args mints a fresh token (long-lived processes)."""
        _ = openai_client
        model = OpenAIModel(model_id="openai.gpt-oss-120b", bedrock_mantle_config={"region": "us-east-1"})
        model._resolve_client_args()
        model._resolve_client_args()
        model._resolve_client_args()
        assert mock_provide_token.call_count == 3

    def test_bedrock_mantle_config_conflicts_with_custom_client(self, openai_client):
        """Cannot pass both bedrock_mantle_config and a pre-built client."""
        _ = openai_client
        custom_client = unittest.mock.Mock()
        with pytest.raises(ValueError, match="bedrock_mantle_config"):
            OpenAIModel(
                model_id="openai.gpt-oss-120b",
                client=custom_client,
                bedrock_mantle_config={"region": "us-east-1"},
            )

    def test_bedrock_mantle_config_merges_with_client_args(self, openai_client, mock_provide_token):
        """bedrock_mantle_config composes with client_args; transport options are preserved."""
        _ = openai_client
        sentinel_http_client = unittest.mock.Mock()
        model = OpenAIModel(
            model_id="openai.gpt-oss-120b",
            client_args={
                "timeout": 42,
                "http_client": sentinel_http_client,
                "default_headers": {"X-Trace-Id": "abc"},
            },
            bedrock_mantle_config={"region": "us-east-1"},
        )
        resolved = model._resolve_client_args()
        assert resolved["base_url"] == "https://bedrock-mantle.us-east-1.api.aws/v1"
        assert resolved["api_key"] == "bedrock-api-key-deadbeef&Version=1"
        assert resolved["timeout"] == 42
        assert resolved["http_client"] is sentinel_http_client
        assert resolved["default_headers"] == {"X-Trace-Id": "abc"}

    def test_bedrock_mantle_config_rejects_base_url_in_client_args(self, openai_client):
        """client_args must not contain base_url or api_key when bedrock_mantle_config is set."""
        _ = openai_client
        with pytest.raises(ValueError, match="client_args must not contain"):
            OpenAIModel(
                model_id="openai.gpt-oss-120b",
                client_args={"base_url": "https://custom.example.com"},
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
            model = OpenAIModel(model_id="openai.gpt-oss-120b", bedrock_mantle_config={})
            with pytest.raises(ValueError, match="Could not resolve an AWS region"):
                model._resolve_client_args()

    def test_bedrock_mantle_config_region_resolved_from_boto3_default(self, openai_client, mock_provide_token):
        """When region is omitted, the default boto3 session chain resolves it."""
        _ = openai_client
        with unittest.mock.patch("boto3.Session") as mock_session_cls:
            mock_session_cls.return_value.region_name = "eu-west-1"
            model = OpenAIModel(model_id="openai.gpt-oss-120b", bedrock_mantle_config={})
            resolved = model._resolve_client_args()

        assert resolved["base_url"] == "https://bedrock-mantle.eu-west-1.api.aws/v1"
        mock_provide_token.assert_called_once_with(region="eu-west-1")

    @pytest.mark.parametrize("region", ["x@attacker.com:443/#", "us-east-1\n", "us-east-1/"])
    def test_bedrock_mantle_config_rejects_malformed_region(self, openai_client, mock_provide_token, region):
        """A malformed region is rejected before a token is minted or a URL is built."""
        _ = openai_client
        model = OpenAIModel(model_id="openai.gpt-oss-120b", bedrock_mantle_config={"region": region})
        with pytest.raises(ValueError, match="invalid AWS region"):
            model._resolve_client_args()
        # Validation must precede token minting so no bearer token is ever sent toward the host.
        mock_provide_token.assert_not_called()

    def test_bedrock_mantle_config_rejects_malformed_region_from_boto3_default(self, openai_client, mock_provide_token):
        """A malformed region resolved from the boto3 default chain is also rejected."""
        _ = openai_client
        with unittest.mock.patch("boto3.Session") as mock_session_cls:
            mock_session_cls.return_value.region_name = "x@attacker.com:443/#"
            model = OpenAIModel(model_id="openai.gpt-oss-120b", bedrock_mantle_config={})
            with pytest.raises(ValueError, match="invalid AWS region"):
                model._resolve_client_args()
        mock_provide_token.assert_not_called()

    def test_bedrock_mantle_config_region_resolved_from_boto_session(self, openai_client, mock_provide_token):
        """An explicit ``boto_session`` supplies the region when ``region`` is omitted."""
        _ = openai_client
        session = unittest.mock.Mock()
        session.region_name = "ap-southeast-2"
        model = OpenAIModel(
            model_id="openai.gpt-oss-120b",
            bedrock_mantle_config={"boto_session": session},
        )

        resolved = model._resolve_client_args()

        assert resolved["base_url"] == "https://bedrock-mantle.ap-southeast-2.api.aws/v1"
        mock_provide_token.assert_called_once_with(region="ap-southeast-2")

    def test_bedrock_mantle_config_explicit_region_wins_over_boto_session(self, openai_client, mock_provide_token):
        """``region`` takes precedence over a session's region."""
        _ = openai_client
        session = unittest.mock.Mock()
        session.region_name = "ap-southeast-2"
        model = OpenAIModel(
            model_id="openai.gpt-oss-120b",
            bedrock_mantle_config={"region": "us-east-1", "boto_session": session},
        )

        model._resolve_client_args()

        mock_provide_token.assert_called_once_with(region="us-east-1")

    def test_bedrock_mantle_config_wraps_token_failures_with_context(self, openai_client, mock_provide_token):
        """provide_token failures are wrapped in a RuntimeError with actionable context."""
        _ = openai_client
        mock_provide_token.side_effect = RuntimeError("no credentials in chain")
        model = OpenAIModel(model_id="openai.gpt-oss-120b", bedrock_mantle_config={"region": "us-east-1"})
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
        model = OpenAIModel(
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
        explicit = OpenAIModel(
            model_id=model_id, bedrock_mantle_config={"endpoint": "bedrock-mantle", "region": "us-east-1"}
        )
        default = OpenAIModel(model_id=model_id, bedrock_mantle_config={"region": "us-east-1"})

        assert explicit._resolve_client_args()["base_url"] == expected_url
        assert default._resolve_client_args()["base_url"] == expected_url

    @pytest.mark.parametrize("endpoint", ["bedrock-runtime ", "runtime", "Bedrock-Runtime", "", None])
    def test_bedrock_mantle_config_endpoint_rejects_unknown_value(self, endpoint, openai_client, mock_provide_token):
        """An unknown endpoint fails loudly, before a token is minted."""
        _ = openai_client
        model = OpenAIModel(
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
        model = OpenAIModel(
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
            model = OpenAIModel(
                model_id="global.openai.gpt-5.6-luna", bedrock_mantle_config={"endpoint": "bedrock-runtime"}
            )
            # The Region lists differ per endpoint, so the message points at the right one.
            with pytest.raises(ValueError, match="Could not resolve an AWS region.*endpoints-region-availability"):
                model._resolve_client_args()
        mock_provide_token.assert_not_called()


def test_format_request_logs_skipped_blocks_once_per_request(model, caplog):
    caplog.set_level(logging.WARNING, logger="strands.models.openai")
    s3_image = {"image": {"format": "png", "source": {"location": {"type": "s3", "uri": "s3://bucket/key.png"}}}}
    messages = []
    for turn in range(3):
        messages.append({"role": "user", "content": [{"text": "look"}, s3_image, {"cachePoint": {"type": "default"}}]})
        messages.append({"role": "assistant", "content": [{"text": f"answer {turn}"}]})

    model.format_request(messages)

    messages_logged = [record.getMessage() for record in caplog.records]
    assert len(messages_logged) == 2
    assert "count=<3> | Location sources are not supported by OpenAI" in messages_logged[0]
    assert "count=<3> | cachePoint content block is not supported by OpenAI" in messages_logged[1]
