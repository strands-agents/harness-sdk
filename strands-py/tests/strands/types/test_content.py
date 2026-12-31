import json
import logging

import pytest

from strands.types.content import ContentBlock, InjectedBlock, TextBlock, _is_unknown_block, _warn_unknown_blocks


def test_text_block_to_dict():
    block = TextBlock("Hello")

    tru_content = block.to_dict()
    exp_content = {"text": "Hello"}
    assert tru_content == exp_content


def test_injected_content_is_kept_under_injected_and_round_trips_through_json():
    block = ContentBlock(injected=InjectedBlock(text="reminder", source="test"))

    assert block == {"injected": {"text": "reminder", "source": "test"}}
    assert json.loads(json.dumps(block)) == block


@pytest.mark.parametrize(
    "block",
    [
        {"text": "hi"},
        {"cachePoint": {"type": "default"}},
        {"toolResult": {"toolUseId": "t1", "status": "success", "content": [{"json": {"ok": True}}]}},
    ],
    ids=["text", "cache_point", "tool_result"],
)
def test_a_block_of_a_type_this_version_has_is_recognized(block):
    assert not _is_unknown_block(block)


def test_a_block_of_a_type_this_version_does_not_have_is_unknown():
    assert _is_unknown_block({"futureBlock": {"id": "1"}})


def test_a_tool_result_item_of_a_type_only_a_content_block_has_is_recognized():
    assert not _is_unknown_block({"toolUse": {"toolUseId": "t1", "name": "calc", "input": {}}}, in_tool_result=True)


def test_restoring_messages_with_an_unrecognized_block_warns_once_naming_its_keys(caplog):
    messages = [
        {"role": "user", "content": [{"text": "go"}, {"futureBlock": {"id": "1"}}]},
        {
            "role": "user",
            "content": [
                {"toolResult": {"toolUseId": "t1", "status": "success", "content": [{"toolReference": {"id": "2"}}]}}
            ],
        },
    ]

    with caplog.at_level(logging.WARNING, logger="strands.types.content"):
        _warn_unknown_blocks(messages)

    assert len(caplog.records) == 1
    assert "block_keys=<futureBlock,toolReference>" in caplog.text
    assert "if a newer sdk version saved it, upgrade to use it" in caplog.text


def test_restoring_messages_this_version_recognizes_does_not_warn(caplog):
    messages = [{"role": "user", "content": [{"text": "go"}]}]

    with caplog.at_level(logging.WARNING, logger="strands.types.content"):
        _warn_unknown_blocks(messages)

    assert caplog.records == []


@pytest.mark.parametrize(
    "content",
    ["<h1>Hello</h1>", {"status": 200}, ["<h1>Hi</h1>"]],
    ids=["raw_string", "dict", "list_of_strings"],
)
def test_restoring_a_tool_result_saved_as_legacy_raw_content_does_not_crash_or_warn(caplog, content):
    """#7564: older versions saved some tool results as raw text; restoring them must pass the
    legacy content through instead of iterating its characters or keys as if they were blocks."""
    messages = [{"role": "user", "content": [{"toolResult": {"toolUseId": "t1", "status": 200, "content": content}}]}]

    with caplog.at_level(logging.WARNING, logger="strands.types.content"):
        _warn_unknown_blocks(messages)

    assert caplog.records == []


def test_a_legacy_string_item_does_not_mask_a_genuinely_unknown_tool_result_item(caplog):
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "t1",
                        "status": 200,
                        "content": ["<h1>Hi</h1>", {"toolReference": {"name": "calculator"}}],
                    }
                }
            ],
        }
    ]

    with caplog.at_level(logging.WARNING, logger="strands.types.content"):
        _warn_unknown_blocks(messages)

    assert "block_keys=<toolReference>" in caplog.text
