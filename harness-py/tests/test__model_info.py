import json
import pathlib
import re

import pytest
from strands.models._model_info import lookup_model as sdk_lookup_model

from strands_harness import models
from strands_harness.models import EFFORT_LEVELS, _lookup_model

_SHARED = pathlib.Path(__file__).parents[2] / "shared" / "model-info.json"
_COPY = pathlib.Path(__file__).parents[1] / "src" / "strands_harness" / "model_info.json"


def test_packaged_copy_matches_the_shared_data():
    assert _COPY.read_text(encoding="utf-8") == _SHARED.read_text(encoding="utf-8")


@pytest.mark.parametrize(
    "model_id",
    [
        "claude-opus-5-5",
        "global.anthropic.claude-opus-5-5",
        "us.anthropic.claude-opus-5-5-20260401-v1:0",
        "arn:aws:bedrock:us-west-2:123:inference-profile/global.anthropic.claude-opus-5-5",
    ],
)
def test_every_spelling_of_a_model_resolves_to_its_entry(model_id):
    assert _lookup_model(model_id) == {
        "limits": {"contextWindow": 1_000_000, "maxOutputTokens": 128_000},
        "capabilities": _lookup_model("claude-opus-5-5")["capabilities"],
    }
    assert _lookup_model(model_id)["capabilities"]["defaultEffort"] == "medium"


@pytest.mark.parametrize("model_id", ["gpt-5.4-2026-03-05", "openai.gpt-5.4-2026-03-05"])
def test_a_dashed_dated_snapshot_resolves_to_its_model(model_id):
    assert _lookup_model(model_id) == _lookup_model("gpt-5.4")
    assert _lookup_model(model_id)["capabilities"]["defaultEffort"] == "medium"


def test_an_unknown_model_has_an_empty_entry():
    assert _lookup_model("unknown-model") == {}


def _entries() -> dict:
    data = json.loads(_SHARED.read_text(encoding="utf-8"))
    return {**data["families"], **data["models"]}


def test_every_default_effort_is_an_effort_level():
    for model_id, entry in _entries().items():
        level = entry.get("capabilities", {}).get("defaultEffort")
        assert level is None or level in EFFORT_LEVELS[2:], model_id


@pytest.mark.parametrize(
    "model_id",
    [
        "claude-opus-5-5",
        "us.anthropic.claude-opus-5-5-20260401-v1:0",
        "arn:aws:bedrock:us-west-2:123:inference-profile/global.anthropic.claude-haiku-4-5-20251001-v1:0",
        "claude-haiku-4-5@20251001",
        "gpt-5.4-2026-03-05",
        "anthropic.claude-3-5-haiku-20241022-v2:0",
        "openai.gpt-6.1-sol",
        "global.openai.gpt-6-astra",
        "amazon.nova-pro-v1:0",
        "gemini-3.5-flash",
        "unknown-model",
        "toString",
    ],
)
def test_the_id_matching_rule_matches_the_sdk(model_id):
    sdk = sdk_lookup_model(model_id)
    ours = _lookup_model(model_id)
    assert bool(ours) == (sdk is not None)
    if sdk is not None:
        assert ours.get("limits", {}).get("maxOutputTokens") == sdk.limits.max_output_tokens
        assert ours.get("limits", {}).get("contextWindow") == sdk.limits.context_window


def _provider_levels(model_id: str) -> tuple[str, ...]:
    if "." in model_id.split("-")[0]:
        return models._bedrock_levels(model_id)
    if model_id.startswith("claude-"):
        return models._model_levels("anthropic", model_id, models._ANTHROPIC_LEVELS)
    if model_id.startswith("gemini-"):
        return models._model_levels("google", model_id, models._GOOGLE_LEVELS)
    return models._model_levels("openai", model_id, models._OPENAI_LEVELS)


def test_every_default_effort_is_a_level_the_serving_provider_accepts():
    for model_id, entry in _entries().items():
        level = entry.get("capabilities", {}).get("defaultEffort")
        if level is not None:
            assert level in _provider_levels(model_id), model_id


@pytest.mark.parametrize("model_id", ["claude-opus-5-7", "us.anthropic.claude-sonnet-5-7-v1:0"])
def test_an_unlisted_claude_model_gets_its_family_limits(model_id):
    assert _lookup_model(model_id)["limits"] == {"contextWindow": 1_000_000, "maxOutputTokens": 128_000}


@pytest.mark.parametrize("model_id", ["gpt-6.4-astra", "us.openai.gpt-6.9-sol-v1:0"])
def test_an_unlisted_model_gets_its_family_facts(model_id):
    assert _lookup_model(model_id) == {
        "limits": {"contextWindow": 1_000_000},
        "capabilities": {"promptCaching": "cachePoints", "systemPromptPlacement": "message", "defaultEffort": "low"},
    }


def test_entries_override_the_family():
    assert _lookup_model("gpt-6-luna")["capabilities"]["defaultEffort"] == "medium"
    assert _lookup_model("openai.gpt-6.1-sol")["limits"] == {"contextWindow": 1_000_000}


@pytest.mark.parametrize("model_id", ["gpt-5.9", "my-gpt-6.4"])
def test_an_id_no_family_fully_matches_stays_unknown(model_id):
    assert _lookup_model(model_id) == {}


def test_a_pattern_with_more_literal_characters_wins(monkeypatch):
    families = [
        (re.compile(r"gpt\-.*"), "gpt-*", {"capabilities": {"defaultEffort": "high", "promptCaching": "auto"}}),
        (re.compile(r"gpt\-7\.1.*"), "gpt-7.1*", {"capabilities": {"defaultEffort": "low"}}),
    ]
    monkeypatch.setattr(models, "_FAMILIES", families)
    assert _lookup_model("gpt-7.1-x") == {"capabilities": {"defaultEffort": "low", "promptCaching": "auto"}}
    monkeypatch.setattr(models, "_FAMILIES", families[::-1])
    assert _lookup_model("gpt-7.1-x") == {"capabilities": {"defaultEffort": "low", "promptCaching": "auto"}}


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
    ("openai.gpt-6.1-terra", "promptCaching"): "cachePoints",
    ("gpt-6-cyber", "promptCaching"): "cachePoints",
    ("openai.gpt-6.1-sol", "deferredToolLoading"): "native",
    ("openai.gpt-6.1-terra", "deferredToolLoading"): "native",
    ("gpt-6-cyber", "defaultEffort"): "low",
}


def test_no_listed_model_changes_beyond_what_it_is_known_to_inherit():
    changed = {}
    for model_id, entry in json.loads(_SHARED.read_text(encoding="utf-8"))["models"].items():
        own = {**entry.get("limits", {}), **entry.get("capabilities", {})}
        resolved = _lookup_model(model_id)
        resolved = {**resolved.get("limits", {}), **resolved.get("capabilities", {})}
        changed.update({(model_id, key): value for key, value in resolved.items() if own.get(key) != value})
        assert own.keys() <= resolved.keys(), model_id
    assert changed == _INHERITED_FACTS
