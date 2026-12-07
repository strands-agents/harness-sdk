import unittest.mock

from strands.models import _thinking_binding
from strands.models._thinking_binding import forget_stale_thinking, record_stale_thinking, replayed_thinking_keys


def test_replayed_thinking_keys_reads_anthropic_and_bedrock_blocks():
    messages = [
        {"role": "user", "content": [{"text": "hi"}, {"type": "text", "text": "hi"}]},
        {
            "role": "assistant",
            "content": [
                {"type": "thinking", "thinking": "t", "signature": "anthropic-sig"},
                {"type": "redacted_thinking", "data": "anthropic-data"},
                {"type": "thinking", "thinking": "unsigned"},
                {"reasoningContent": {"reasoningText": {"text": "t", "signature": "bedrock-sig"}}},
                {"reasoningContent": {"redactedContent": b"bedrock-data"}},
                {"reasoningContent": {"reasoningText": {"text": "unsigned"}}},
            ],
        },
    ]

    assert replayed_thinking_keys("m1", messages) == {
        ("m1", "anthropic-sig"),
        ("m1", "anthropic-data"),
        ("m1", "bedrock-sig"),
        ("m1", b"bedrock-data"),
    }


def test_record_stale_thinking_evicts_the_oldest_keys_past_the_cap():
    stale = {}

    with unittest.mock.patch.object(_thinking_binding, "_MAX_STALE_THINKING", 2):
        record_stale_thinking(stale, [("m1", "a"), ("m1", "b")])
        record_stale_thinking(stale, [("m1", "c")])

    assert list(stale) == [("m1", "b"), ("m1", "c")]

    forget_stale_thinking(stale, [("m1", "c"), ("m1", "evicted")])

    assert list(stale) == [("m1", "b")]
