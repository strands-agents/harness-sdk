"""Tests for the cache point placement rules shared by providers."""

import copy
import logging
import warnings

import pytest

from strands.models._cache_points import (
    cache_control,
    cache_point,
    limit_cache_points,
    messages_with_cache_point,
    section_ttls,
    step_back_over_documents,
    system_with_cache_point,
    with_placed_points_normalized,
    with_point_ttls,
)
from strands.models.model import CacheConfig, CacheToolsConfig

POINT = {"cachePoint": {"type": "default"}}
TXT = {"document": {"format": "txt", "name": "a", "source": {"bytes": b"a"}}}
PDF = {"document": {"format": "pdf", "name": "b", "source": {"bytes": b"b"}}}


@pytest.mark.parametrize(
    ("config", "cache_tools", "exp_ttls"),
    [
        ({}, None, (None, None, None)),
        ({"ttl": "1h"}, None, ("1h", "1h", "1h")),
        ({"ttl": "1h", "tools_ttl": True, "messages_ttl": "5m"}, None, ("1h", "1h", "5m")),
        ({"ttl": "1h", "tools_ttl": False, "system_prompt_ttl": False}, None, ("1h", "1h", "1h")),
        # An empty section TTL is no TTL of its own, so it inherits.
        ({"ttl": "1h", "tools_ttl": ""}, None, ("1h", "1h", "1h")),
        ({"ttl": "2h", "messages_ttl": "1h"}, None, ("2h", "2h", "1h")),
        ({"tools_ttl": "1h", "messages_ttl": "5m"}, None, ("1h", None, "5m")),
    ],
)
def test_section_ttls_keeps_inherited_ttls_that_already_fit_without_a_warning(config, cache_tools, exp_ttls):
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        assert tuple(section_ttls(CacheConfig(**config), cache_tools)) == exp_ttls


@pytest.mark.parametrize(
    ("config", "cache_tools", "exp_ttls"),
    [
        ({"tools_ttl": True, "messages_ttl": "1h"}, None, ("1h", "1h", "1h")),
        ({"messages_ttl": "1h"}, "default", ("1h", "1h", "1h")),
        ({"ttl": "5m", "tools_ttl": True, "system_prompt_ttl": "1h"}, None, ("1h", "1h", "5m")),
        # A disabled section takes no part in the order and keeps what it would inherit.
        ({"tools_ttl": False, "messages_ttl": "1h"}, None, (None, "1h", "1h")),
    ],
)
def test_section_ttls_raises_an_inherited_ttl_ahead_of_a_longer_one_with_a_warning(config, cache_tools, exp_ttls):
    with pytest.warns(UserWarning, match="raised the inherited cache ttl"):
        assert tuple(section_ttls(CacheConfig(**config), cache_tools)) == exp_ttls


def test_section_ttls_raises_an_unset_tools_ttl_with_a_debug_log_not_a_warning(caplog):
    with warnings.catch_warnings(), caplog.at_level(logging.DEBUG, logger="strands.models._cache_points"):
        warnings.simplefilter("error")
        assert tuple(section_ttls(CacheConfig(system_prompt_ttl="1h"))) == ("1h", "1h", None)

    assert "section=<tools_ttl>, ttl=<default>, system_prompt_ttl=<1h> | raised the inherited cache ttl" in caplog.text


@pytest.mark.parametrize(
    ("config", "cache_tools", "exp_ttls"),
    [
        ({"ttl": "1h", "tools_ttl": "5m"}, None, ("5m", "5m", "5m")),
        ({"ttl": "1h"}, CacheToolsConfig(type="default", ttl="5m"), ("5m", "5m", "5m")),
    ],
)
def test_section_ttls_lowers_an_inherited_ttl_behind_a_shorter_one_with_a_warning(config, cache_tools, exp_ttls):
    with pytest.warns(UserWarning, match="lowered the inherited cache ttl"):
        assert tuple(section_ttls(CacheConfig(**config), cache_tools)) == exp_ttls


@pytest.mark.parametrize(
    ("config", "exp_message"),
    [
        (
            {"tools_ttl": "5m", "messages_ttl": "1h"},
            "cache_config.tools_ttl=<5m> is shorter than cache_config.messages_ttl=<1h>",
        ),
        (
            {"system_prompt_ttl": "5m", "messages_ttl": "1h"},
            "cache_config.system_prompt_ttl=<5m> is shorter than cache_config.messages_ttl=<1h>",
        ),
    ],
)
def test_cache_config_rejects_a_longer_ttl_set_after_a_shorter_one(config, exp_message):
    with pytest.raises(ValueError, match=exp_message):
        CacheConfig(**config)


def test_section_ttls_rejects_a_deprecated_cache_tools_ttl_shorter_than_a_later_one():
    with pytest.raises(ValueError, match="cache_tools=<5m> is shorter than cache_config.messages_ttl=<1h>"):
        section_ttls(CacheConfig(messages_ttl="1h"), CacheToolsConfig(type="default", ttl="5m"))


@pytest.mark.parametrize(("ttl", "exp_point"), [("1h", {"type": "default", "ttl": "1h"}), (None, {"type": "default"})])
def test_cache_point_carries_a_ttl_only_when_given(ttl, exp_point):
    assert cache_point(ttl) == exp_point


@pytest.mark.parametrize(
    ("ttl", "exp_cache_control"), [("1h", {"type": "ephemeral", "ttl": "1h"}), ("", {"type": "ephemeral"})]
)
def test_cache_control_carries_a_ttl_only_when_given(ttl, exp_cache_control):
    assert cache_control(ttl) == exp_cache_control


def test_with_point_ttls_fills_only_points_without_a_ttl():
    blocks = [{"text": "a"}, POINT, {"cachePoint": {"type": "default", "ttl": "5m"}}]
    original = copy.deepcopy(blocks)

    tru_blocks = with_point_ttls(blocks, "1h")

    exp_blocks = [
        {"text": "a"},
        {"cachePoint": {"type": "default", "ttl": "1h"}},
        {"cachePoint": {"type": "default", "ttl": "5m"}},
    ]
    assert tru_blocks == exp_blocks
    assert blocks == original


@pytest.mark.parametrize("blocks", [None, [{"text": "a"}]])
def test_with_point_ttls_returns_blocks_without_points_unchanged(blocks):
    assert with_point_ttls(blocks, "1h") is blocks


@pytest.mark.parametrize(
    ("content", "index", "exp_index"),
    [
        ([{"text": "a"}, TXT], 2, 1),
        ([{"text": "a"}, TXT, TXT], 3, 1),
        ([{"text": "a"}, PDF], 2, 2),
        ([TXT], 1, 0),
        ([{"text": "a"}], 1, 1),
    ],
    ids=["one_txt", "two_txt", "pdf_stays", "only_a_document", "no_document"],
)
def test_step_back_over_documents_steps_over_adjacent_non_pdf_documents(content, index, exp_index):
    assert step_back_over_documents(content, index) == exp_index


@pytest.mark.parametrize(
    ("system_prompt", "content", "exp_content"),
    [
        ("s", None, [{"text": "s"}, POINT]),
        (None, [{"text": "a"}], [{"text": "a"}, POINT]),
        (None, [{"text": "a"}, POINT, {"text": "b"}], [{"text": "a"}, POINT, {"text": "b"}]),
        (None, None, None),
    ],
    ids=["from_string", "from_blocks", "caller_placed", "empty"],
)
def test_system_with_cache_point_ends_the_system_prompt_with_a_point_once(system_prompt, content, exp_content):
    assert system_with_cache_point(system_prompt, content, {"type": "default"}) == exp_content


def test_messages_with_cache_point_puts_the_point_in_the_latest_user_message_ahead_of_rebuilt_blocks():
    messages = [
        {"role": "user", "content": [{"text": "q"}]},
        {"role": "assistant", "content": [{"text": "a"}]},
        {"role": "user", "content": [{"text": "r"}, {"text": "injected"}]},
    ]
    original = copy.deepcopy(messages)

    tru_messages = messages_with_cache_point(messages, 1, {"type": "default"})

    exp_messages = [*original[:2], {"role": "user", "content": [{"text": "r"}, POINT, {"text": "injected"}]}]
    assert tru_messages == exp_messages
    assert messages == original


@pytest.mark.parametrize(
    ("content", "dynamic_trailing_blocks"),
    [([{"text": "r"}, POINT], 0), ([{"text": "injected"}], 1), ([TXT], 0)],
    ids=["caller_placed", "only_rebuilt_blocks", "would_come_first"],
)
def test_messages_with_cache_point_leaves_the_message_alone_when_it_cannot_take_a_point(
    content, dynamic_trailing_blocks
):
    messages = [{"role": "user", "content": content}]

    tru_messages = messages_with_cache_point(
        messages, dynamic_trailing_blocks, {"type": "default"}, step_back_over_documents
    )

    assert tru_messages is messages


def test_messages_with_cache_point_applies_the_boundary_rule():
    messages = [{"role": "user", "content": [{"text": "read"}, TXT]}]

    tru_messages = messages_with_cache_point(messages, 0, {"type": "default"}, step_back_over_documents)

    assert tru_messages == [{"role": "user", "content": [{"text": "read"}, POINT, TXT]}]


def test_with_placed_points_normalized_sets_the_ttl_steps_back_and_drops_leading_points():
    messages = [
        {"role": "user", "content": [{"text": "a"}, {"cachePoint": {"type": "default", "ttl": "1h"}}]},
        {"role": "user", "content": [{"text": "b"}, TXT, POINT, {"text": "c"}]},
        {"role": "user", "content": [TXT, POINT]},
    ]
    original = copy.deepcopy(messages)

    tru_messages = with_placed_points_normalized(messages, "5m", step_back=True, align_ttl=True)

    five_minutes = {"cachePoint": {"type": "default", "ttl": "5m"}}
    exp_messages = [
        {"role": "user", "content": [{"text": "a"}, five_minutes]},
        {"role": "user", "content": [{"text": "b"}, five_minutes, TXT, {"text": "c"}]},
        {"role": "user", "content": [TXT]},
    ]
    assert tru_messages == exp_messages
    assert messages == original


def test_with_placed_points_normalized_keeps_positions_and_ttls_without_step_back_or_alignment():
    placed = {"cachePoint": {"type": "default", "ttl": "1h"}}
    messages = [{"role": "user", "content": [{"text": "b"}, TXT, placed]}]

    tru_messages = with_placed_points_normalized(messages, None, step_back=False, align_ttl=False)

    assert tru_messages == [{"role": "user", "content": [{"text": "b"}, TXT, placed]}]


def _points(sections):
    return [[part for part in parts if part.startswith("P")] for parts in sections]


def _ttl(part):
    return "1h" if part.endswith("h") else None


@pytest.mark.parametrize(
    ("sections", "exp_points"),
    [
        # tools, system, then a conversation: the tools point goes first, the last system point covers it.
        ([["t", "P1"], ["s", "P2", "s", "P3", "s", "P4"], ["m", "P5"]], [[], ["P2", "P3", "P4"], ["P5"]]),
        # The last point ahead of the conversation and the last in it stay, even when the earliest are messages.
        ([["P1"], ["P2"], ["P3"], ["P4"], ["P5"], ["P6"]], [[], ["P2"], [], ["P4"], ["P5"], ["P6"]]),
        # The last 1h point stays too, so a 1h tools TTL is not lost to the 5m points after it.
        ([["t", "P1h"], ["s", "P2", "s", "P3", "s", "P4"], ["m", "P5"]], [["P1h"], ["P3", "P4"], ["P5"]]),
    ],
)
def test_limit_cache_points_drops_the_earliest_points_over_the_limit(sections, exp_points):
    original = copy.deepcopy(sections)

    with pytest.warns(UserWarning, match="dropped the earliest cache points over the limit"):
        limited = limit_cache_points(sections, 2, lambda part: part.startswith("P"), _ttl, lambda part: None)

    assert _points(limited) == exp_points
    assert sections == original


def test_limit_cache_points_leaves_a_request_within_the_limit_alone():
    sections = [["P1"], ["P2", "P3"], ["P4"]]

    assert limit_cache_points(sections, 2, lambda part: part.startswith("P"), _ttl, lambda part: None) is None


def test_limit_cache_points_keeps_a_part_without_its_point():
    sections = [[{"p": 1}], [{"p": 2}, {"p": 3}, {"p": 4}], [{"p": 5}]]

    limited = limit_cache_points(
        sections, 2, lambda part: "p" in part, lambda part: None, lambda part: {"stripped": part["p"]}
    )

    assert limited == [[{"stripped": 1}], [{"p": 2}, {"p": 3}, {"p": 4}], [{"p": 5}]]
