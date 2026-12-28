"""Tests for the ModelInfo record and the shared model info data."""

import json
import pathlib
import re
import unittest.mock
from dataclasses import fields
from typing import get_args

import pytest

from strands.models._model_info import (
    _CAPABILITY_FIELDS,
    _CHAT_COMPLETIONS_TOOLS,
    _LIMIT_FIELDS,
    _MODELS,
    _PROMPT_CACHING_VALUES,
    _SYSTEM_PROMPT_PLACEMENT,
    DEFAULT_CONTEXT_WINDOW_LIMIT,
    ModelCapabilities,
    ModelInfo,
    ModelLimits,
    PromptCaching,
    _accepts_mime_type,
    _load_data,
    _section,
    get_context_window_limit,
    lookup_chat_completions_tools,
    lookup_model,
    lookup_model_info,
    lookup_system_prompt_placement,
)

BASE = ModelInfo(
    capabilities=ModelCapabilities(stateful=False, prompt_caching="cache_points"),
    limits=ModelLimits(context_window=200_000),
)

# Bedrock Converse's image and document types, the widest documented route for Claude and Nova.
_CLAUDE_MIME_TYPES = (
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "application/pdf",
    "text/csv",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-excel",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "text/html",
    "text/plain",
    "text/markdown",
)
_NOVA_VIDEO_MIME_TYPES = (
    "video/x-flv",
    "video/x-matroska",
    "video/quicktime",
    "video/mpeg",
    "video/mp4",
    "video/3gpp",
    "video/webm",
    "video/x-ms-wmv",
)

_SHARED_DATA = pathlib.Path(__file__).parents[3] / ".." / "shared" / "model-info.json"
_PACKAGE_COPY = pathlib.Path(__file__).parents[3] / "src" / "strands" / "models" / "model_info.json"

_MODEL_ID_PATTERN = re.compile(r"^[a-z0-9][a-z0-9.:@-]*$")
_FAMILY_PATTERN = re.compile(r"^[a-z0-9*][a-z0-9.:@*-]*$")
_MIME_TYPE_PATTERN = re.compile(r"^(image|video|audio|application|text)/([a-z0-9.+-]+|\*)$")
_LIMIT_KEYS = ("contextWindow", "maxOutputTokens")
# The TypeScript SDK reads this key; the Python loader skips it until the port.
_DEFERRED_TOOL_LOADING_VALUES = ("unsupported", "native")
_BOOLEAN_CAPABILITY_KEYS = (
    "stateful",
    "forcedToolChoice",
    "nativeStructuredOutput",
    "serverSideSummary",
    "temporaryMessages",
)


def test_model_info_merge_returns_the_base_when_nothing_else_is_given():
    assert ModelInfo.merge(BASE) == BASE


def test_model_info_merge_inherits_fields_a_later_record_leaves_out_or_sets_to_none():
    tru_merged = ModelInfo.merge(
        BASE,
        ModelInfo(limits=ModelLimits(context_window=1_000_000)),
        ModelInfo(capabilities=ModelCapabilities(stateful=None)),
    )

    assert tru_merged.capabilities == BASE.capabilities
    assert tru_merged.limits.context_window == 1_000_000


def test_model_info_merge_lets_a_later_record_win_over_an_earlier_one():
    tru_merged = ModelInfo.merge(
        BASE,
        ModelInfo(limits=ModelLimits(context_window=1)),
        None,
        ModelInfo(
            capabilities=ModelCapabilities(prompt_caching="unsupported"),
            limits=ModelLimits(context_window=2),
        ),
    )

    assert tru_merged.capabilities == ModelCapabilities(stateful=False, prompt_caching="unsupported")
    assert tru_merged.limits.context_window == 2


def test_model_info_merge_returns_empty_sections_when_nothing_is_known():
    tru_merged = ModelInfo.merge(ModelInfo(), None, ModelInfo(limits=ModelLimits(context_window=None)))

    assert tru_merged == ModelInfo()
    assert tru_merged.capabilities == ModelCapabilities()
    assert tru_merged.limits == ModelLimits()


def test_model_info_merge_rejects_a_plain_dict_with_the_expected_type_named():
    """A dict loaded from YAML/JSON fails at the merge, not later with an AttributeError."""
    with pytest.raises(TypeError, match="ModelInfo, not dict"):
        ModelInfo.merge(ModelInfo(), {"limits": {"context_window": 10}})  # type: ignore[arg-type]


def test_model_info_merge_returns_a_frozen_record():
    tru_merged = ModelInfo.merge(BASE)

    for frozen in (tru_merged, tru_merged.capabilities, tru_merged.limits):
        with pytest.raises(AttributeError):
            frozen.nope = True


def test_lookup_model_resolves_every_spelling_of_a_model_to_its_one_entry():
    exp_entry = lookup_model("claude-opus-5-5")

    assert exp_entry.limits.context_window == 1_000_000
    assert lookup_model("anthropic.claude-opus-5-5") == exp_entry
    assert lookup_model("us.anthropic.claude-opus-5-5") == exp_entry
    assert lookup_model("arn:aws:bedrock:us-west-2:123:inference-profile/global.anthropic.claude-opus-5-5") == exp_entry


def test_lookup_model_resolves_a_dated_snapshot_to_the_undated_model():
    assert lookup_model("anthropic.claude-opus-5-5-20260401-v1:0") == lookup_model("claude-opus-5-5")
    assert lookup_model("claude-haiku-4-5@20251001") == lookup_model("claude-haiku-4-5")
    assert lookup_model("claude-3-5-haiku-20241022").limits.context_window == 200_000
    assert lookup_model("gpt-5.4-2026-03-05") == lookup_model("gpt-5.4")
    assert lookup_model("gpt-4o-mini-2024-07-18") == lookup_model("gpt-4o-mini")


def test_lookup_model_drops_a_leading_provider_segment():
    """Regression test for https://github.com/strands-agents/harness-sdk/issues/6347."""
    assert lookup_model("openai/gpt-5.6") == lookup_model("gpt-5.6")
    assert lookup_model("openai/gpt-5.6-2026-04-23") == lookup_model("gpt-5.6")
    assert lookup_model("anthropic/claude-3-7-sonnet-20250219") == lookup_model("claude-3-7-sonnet-20250219")
    assert lookup_model("openrouter/openai/gpt-4o") == lookup_model("gpt-4o")
    assert lookup_model("bedrock/openai.gpt-6.1-sol") == lookup_model("openai.gpt-6.1-sol")


def test_lookup_model_does_not_read_inherited_object_keys():
    assert lookup_model("keys") is None
    assert lookup_model("x.items") is None


def test_lookup_model_ignores_a_trailing_bedrock_version_suffix():
    assert lookup_model("anthropic.claude-3-5-haiku-20241022-v1:0") == lookup_model("claude-3-5-haiku-20241022")
    assert lookup_model("us.anthropic.claude-3-5-sonnet-20241022-v2:0").limits.context_window == 200_000


def test_lookup_model_returns_none_for_unknown_ids():
    assert lookup_model("unknown-model") is None
    assert lookup_model("") is None


def test_lookup_model_info_returns_the_entry_facts_and_nothing_for_unknown_ids():
    assert lookup_model_info("eu.anthropic.claude-sonnet-4-6") == ModelInfo(
        capabilities=ModelCapabilities(prompt_caching="cache_points", accepted_mime_types=_CLAUDE_MIME_TYPES),
        limits=ModelLimits(context_window=1_000_000, max_output_tokens=128_000),
    )
    for model_id in (
        "anthropic.claude-opus-5-5",
        "global.anthropic.claude-fable-5-2",
        "claude-mythos-5-2",
        "global.anthropic.claude-opus-5-6",
        "global.anthropic.claude-sonnet-5-6",
    ):
        assert lookup_model_info(model_id) == ModelInfo(
            capabilities=ModelCapabilities(
                prompt_caching="cache_points",
                forced_tool_choice=False,
                native_structured_output=True,
                server_side_summary=True,
                temporary_messages=True,
                accepted_mime_types=_CLAUDE_MIME_TYPES,
            ),
            limits=ModelLimits(context_window=1_000_000, max_output_tokens=128_000),
        )
    assert lookup_model_info("amazon.nova-pro-v1:0") == ModelInfo(
        capabilities=ModelCapabilities(
            forced_tool_choice=True,
            native_structured_output=False,
            accepted_mime_types=_CLAUDE_MIME_TYPES + _NOVA_VIDEO_MIME_TYPES,
        ),
        limits=ModelLimits(context_window=300_000),
    )
    assert lookup_model_info("claude-future-9") == ModelInfo()
    assert lookup_model_info("") == ModelInfo()


def test_get_context_window_limit_returns_the_window_from_the_shared_data():
    assert get_context_window_limit("mistral-large-latest") == 1_048_576
    assert get_context_window_limit("o3") == 200_000


def test_default_context_window_limit_comes_from_the_data():
    assert DEFAULT_CONTEXT_WINDOW_LIMIT == 200_000


def test_loader_ignores_facts_this_version_has_no_field_for():
    """The data file is shared with the TypeScript SDK, so a fact added there first must not break the import."""
    entry = {
        "capabilities": {"promptCaching": "cachePoints", "reasoning": True},
        "limits": {"contextWindow": 1_000, "maxThinkingTokens": 4_096},
    }

    assert _section(entry, "capabilities", _CAPABILITY_FIELDS, ModelCapabilities) == ModelCapabilities(
        prompt_caching="cache_points"
    )
    assert _section(entry, "limits", _LIMIT_FIELDS, ModelLimits) == ModelLimits(context_window=1_000)


def test_loader_returns_an_empty_section_when_its_only_facts_are_unknown_to_this_version():
    entry = {"capabilities": {"reasoning": True}}

    assert _section(entry, "capabilities", _CAPABILITY_FIELDS, ModelCapabilities) == ModelCapabilities()


@pytest.mark.parametrize("value", ["explicit", {"default": "cachePoints"}, None])
def test_loader_treats_a_prompt_caching_value_this_version_does_not_know_as_unknown(value):
    entry = {"capabilities": {"promptCaching": value, "stateful": False}}

    assert _section(entry, "capabilities", _CAPABILITY_FIELDS, ModelCapabilities) == ModelCapabilities(stateful=False)


@pytest.mark.parametrize("entry", [{}, {"capabilities": None}, {"capabilities": "cachePoints"}])
def test_loader_returns_an_empty_section_when_the_section_is_missing_or_not_an_object(entry):
    assert _section(entry, "capabilities", _CAPABILITY_FIELDS, ModelCapabilities) == ModelCapabilities()


def test_loader_reads_accepted_mime_types_as_a_tuple():
    entry = {"capabilities": {"acceptedMimeTypes": ["image/png", "video/*"]}}

    assert _section(entry, "capabilities", _CAPABILITY_FIELDS, ModelCapabilities) == ModelCapabilities(
        accepted_mime_types=("image/png", "video/*")
    )


def test_loader_treats_accepted_mime_types_that_are_not_a_list_as_unknown():
    entry = {"capabilities": {"acceptedMimeTypes": "image/png"}}

    assert _section(entry, "capabilities", _CAPABILITY_FIELDS, ModelCapabilities) == ModelCapabilities()


def test_model_info_merge_keeps_an_empty_accepted_list_as_known():
    merged = ModelInfo.merge(
        ModelInfo(capabilities=ModelCapabilities(accepted_mime_types=("image/png",))),
        ModelInfo(capabilities=ModelCapabilities(accepted_mime_types=())),
    )

    assert merged.capabilities.accepted_mime_types == ()


@pytest.mark.parametrize(
    ("accepted", "mime_type", "exp_accepts"),
    [
        (None, "application/x-anything", True),
        ((), "image/png", False),
        (("image/png",), "image/png", True),
        (("image/png",), "IMAGE/PNG", True),
        (("Image/PNG",), "image/png", True),
        (("text/plain",), "text/plain; charset=utf-8", True),
        (("image/png",), "image/jpeg", False),
        (("video/*",), "video/mp4", True),
        (("video/*",), "audio/mp4", False),
    ],
)
def test_accepts_mime_type_reads_the_accepted_mime_types(accepted, mime_type, exp_accepts):
    info = ModelInfo(capabilities=ModelCapabilities(accepted_mime_types=accepted))

    assert _accepts_mime_type(info, mime_type) is exp_accepts


def test_prompt_caching_value_map_covers_exactly_the_prompt_caching_type():
    assert set(_PROMPT_CACHING_VALUES.values()) == set(get_args(PromptCaching))


@pytest.mark.parametrize(
    ("model_id", "exp_support"),
    [
        ("gpt-6-sol", "reasoningOff"),
        ("us.openai.gpt-6-luna", "reasoningOff"),
        ("gpt-6-astra", "unsupported"),
        ("openai.gpt-6.1-sol", "unsupported"),
        ("openai.gpt-6.2-sol", "unsupported"),
        ("gpt-5.4", None),
        ("unknown-model", None),
    ],
)
def test_lookup_chat_completions_tools_reads_the_fact_from_the_entry_the_id_resolves_to(model_id, exp_support):
    assert lookup_chat_completions_tools(model_id) == exp_support


@pytest.mark.parametrize(
    ("model_id", "exp_placement"),
    [
        ("gpt-6.2-sol", "message"),
        ("openai.gpt-6.2-astra", "message"),
        ("gpt-6.1-sol", "message"),
        ("gpt-5.4", None),
        ("unknown-model", None),
    ],
)
def test_lookup_system_prompt_placement_reads_the_fact_from_the_entry_the_id_resolves_to(model_id, exp_placement):
    assert lookup_system_prompt_placement(model_id) == exp_placement


def test_load_data_says_how_to_restore_the_package_copy_when_it_is_missing():
    """The copy is only written on install, so an environment installed without it needs the fix named."""
    with unittest.mock.patch("strands.models._model_info.resources") as mock_resources:
        mock_resources.files.return_value.joinpath.return_value.read_text.side_effect = FileNotFoundError(
            2, "No such file or directory"
        )

        with pytest.raises(FileNotFoundError) as err:
            _load_data()

    message = str(err.value)
    assert "shared/model-info.json" in message
    assert "hatch_build.py" in message
    assert "pip install -e ." in message
    assert isinstance(err.value.__cause__, FileNotFoundError)


def test_load_data_names_the_copy_when_it_is_malformed():
    """A truncated or hand-edited copy fails import with the cause named, not a bare JSON error."""
    with unittest.mock.patch("strands.models._model_info.resources") as mock_resources:
        mock_resources.files.return_value.joinpath.return_value.read_text.return_value = '{"models": {}}'

        with pytest.raises(ValueError) as err:
            _load_data()

    assert "shared/model-info.json" in str(err.value)
    assert isinstance(err.value.__cause__, KeyError)


def test_package_copy_matches_the_shared_data():
    """The build hook copies ``shared/model-info.json``; run ``hatch build`` to refresh the copy."""
    assert _PACKAGE_COPY.read_text(encoding="utf-8") == _SHARED_DATA.read_text(encoding="utf-8")


# Read by another consumer (the harness), not typed by the SDK: the harness's effort levels.
_DEFAULT_EFFORT_VALUES = {"minimal", "low", "medium", "high", "xhigh", "max"}


def test_shared_data_has_only_known_fields_with_the_right_types_in_every_entry():
    data = json.loads(_SHARED_DATA.read_text(encoding="utf-8"))

    assert sorted(data.keys()) == ["$comment", "defaults", "families", "models"]
    assert data["defaults"] == {"limits": {"contextWindow": DEFAULT_CONTEXT_WINDOW_LIMIT}}
    assert all("*" in pattern and _FAMILY_PATTERN.match(pattern) for pattern in data["families"])

    for model_id, entry in {**data["families"], **data["models"]}.items():
        assert model_id in data["families"] or _MODEL_ID_PATTERN.match(model_id), model_id
        assert set(entry) <= {"limits", "capabilities"}, model_id
        for key, value in entry.get("limits", {}).items():
            assert key in _LIMIT_KEYS, f"{model_id}.limits.{key}"
            assert isinstance(value, int) and value > 0, f"{model_id}.limits.{key}"
        for key, value in entry.get("capabilities", {}).items():
            if key == "promptCaching":
                assert value in _PROMPT_CACHING_VALUES, f"{model_id}.{key}"
            elif key == "chatCompletionsTools":
                # Read by the OpenAI Chat Completions provider, not part of ModelCapabilities.
                assert value in ("reasoningOff", "unsupported"), f"{model_id}.{key}"
            elif key == "systemPromptPlacement":
                # Read by the OpenAI Responses provider, not part of ModelCapabilities.
                assert value == "message", f"{model_id}.{key}"
            elif key == "toolUse":
                # A record that the model cannot call tools, not part of ModelCapabilities.
                assert value is False, f"{model_id}.{key}"
            elif key == "defaultEffort":
                assert value in _DEFAULT_EFFORT_VALUES, f"{model_id}.{key}"
            elif key == "deferredToolLoading":
                assert value in _DEFERRED_TOOL_LOADING_VALUES, f"{model_id}.{key}"
            elif key == "acceptedMimeTypes":
                assert isinstance(value, list) and len(set(value)) == len(value), f"{model_id}.{key}"
                assert all(_MIME_TYPE_PATTERN.match(mime_type) for mime_type in value), f"{model_id}.{key}"
            else:
                assert key in _BOOLEAN_CAPABILITY_KEYS, f"{model_id}.capabilities.{key}"
                assert isinstance(value, bool), f"{model_id}.{key}"


def test_lookup_keeps_the_typed_fields_and_skips_the_rest():
    # The data entry also carries defaultEffort, which the SDK does not type.
    assert lookup_model_info("claude-opus-5-5") == ModelInfo(
        capabilities=ModelCapabilities(
            prompt_caching="cache_points",
            forced_tool_choice=False,
            native_structured_output=True,
            server_side_summary=True,
            temporary_messages=True,
            accepted_mime_types=_CLAUDE_MIME_TYPES,
        ),
        limits=ModelLimits(context_window=1_000_000, max_output_tokens=128_000),
    )


def test_lookup_model_info_gives_gemini_4_carbon_the_same_mime_types_as_argon():
    carbon = lookup_model_info("gemini-4-carbon").capabilities.accepted_mime_types
    assert carbon is not None
    assert carbon == lookup_model_info("gemini-4-argon").capabilities.accepted_mime_types


_GPT_6_FAMILY = ModelInfo(
    capabilities=ModelCapabilities(prompt_caching="cache_points"), limits=ModelLimits(context_window=1_000_000)
)


@pytest.mark.parametrize(
    ("model_id", "window", "max_output", "caching"),
    [
        ("claude-opus-5-7", 1_000_000, 128_000, "cache_points"),
        ("us.anthropic.claude-sonnet-5-7-v1:0", 1_000_000, 128_000, "cache_points"),
        ("claude-haiku-5-6", 1_000_000, 128_000, "cache_points"),
        ("claude-fable-5-3", 1_000_000, 128_000, "cache_points"),
        ("claude-mythos-5-3", 1_000_000, 128_000, "cache_points"),
        ("gemini-3.9-flash", 1_048_576, None, None),
        ("gemini-4-xenon", 1_048_576, None, None),
        ("xai.grok-4.8", 500_000, None, None),
        ("us.amazon.nova-2-max-v1:0", 1_000_000, None, None),
    ],
)
def test_lookup_gives_an_unlisted_model_its_family_limits_and_caching(model_id, window, max_output, caching):
    info = lookup_model(model_id)
    assert info.limits == ModelLimits(context_window=window, max_output_tokens=max_output)
    assert info.capabilities.prompt_caching == caching


@pytest.mark.parametrize("model_id", ["gpt-6.4-astra", "us.openai.gpt-6.9-sol-v1:0", "openai/gpt-6.4-luna-2027-01-01"])
def test_lookup_gives_an_unlisted_model_its_family_facts(model_id):
    assert lookup_model(model_id) == _GPT_6_FAMILY
    assert lookup_system_prompt_placement(model_id) == "message"
    assert lookup_chat_completions_tools(model_id) is None


def test_lookup_lets_entries_override_the_family_and_the_shorter_id():
    sol = lookup_model_info("openai.gpt-6.1-sol")
    assert sol.limits.context_window == 1_000_000
    assert sol.capabilities.accepted_mime_types == ("image/*", "application/*", "text/*")
    assert lookup_chat_completions_tools("gpt-6-luna") == "reasoningOff"


@pytest.mark.parametrize(
    "model_id",
    [
        "gpt-5.9",
        "my-gpt-6.4",
        "unknown-model",
        "gemini-2.6-flash",
        "amazon.nova-3-lite-v1:0",
        "claude-opus-4-9",
        "xai.grok-5",
    ],
)
def test_lookup_leaves_ids_no_family_fully_matches_unknown(model_id):
    assert lookup_model(model_id) is None


def test_lookup_lets_a_pattern_with_more_literal_characters_win():
    narrow = ModelInfo(limits=ModelLimits(context_window=1))
    broad = ModelInfo(limits=ModelLimits(context_window=2, max_output_tokens=3))
    families = [("gpt-7.1*", re.compile(r"gpt\-7\.1.*")), ("gpt-*", re.compile(r"gpt\-.*"))]
    with (
        unittest.mock.patch.dict(_MODELS, {"gpt-7.1*": narrow, "gpt-*": broad}),
        unittest.mock.patch("strands.models._model_info._FAMILIES", families),
    ):
        assert lookup_model("gpt-7.1-x") == ModelInfo(limits=ModelLimits(context_window=1, max_output_tokens=3))
        assert lookup_model("gpt-7.2-x") == broad


# What each listed model inherits from a family or a shorter id's entry; any other change fails the test below.
_INHERITED_FACTS = {
    **{
        (model_id, "systemPromptPlacement"): "message"
        for model_id in (
            "gpt-6-astra",
            "gpt-6.1-sol",
            "openai.gpt-6.1-sol",
            "gpt-6.1-terra",
            "openai.gpt-6.1-terra",
            "gpt-6-sol",
            "gpt-6-luna",
            "gpt-6-cyber",
        )
    },
    ("openai.gpt-6.1-terra", "prompt_caching"): "cache_points",
    ("gpt-6-cyber", "prompt_caching"): "cache_points",
}


def _facts(info, chat_completions_tools, system_prompt_placement):
    return {
        **{field.name: getattr(info.capabilities, field.name) for field in fields(ModelCapabilities)},
        **{field.name: getattr(info.limits, field.name) for field in fields(ModelLimits)},
        "chatCompletionsTools": chat_completions_tools,
        "systemPromptPlacement": system_prompt_placement,
    }


def test_lookup_changes_no_listed_model_beyond_what_it_is_known_to_inherit():
    changed = {}
    for model_id in json.loads(_SHARED_DATA.read_text(encoding="utf-8"))["models"]:
        own = _facts(_MODELS[model_id], _CHAT_COMPLETIONS_TOOLS.get(model_id), _SYSTEM_PROMPT_PLACEMENT.get(model_id))
        resolved = _facts(
            lookup_model_info(model_id),
            lookup_chat_completions_tools(model_id),
            lookup_system_prompt_placement(model_id),
        )
        changed.update({(model_id, name): value for name, value in resolved.items() if value != own[name]})
    assert changed == _INHERITED_FACTS
