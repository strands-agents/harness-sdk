from unittest.mock import MagicMock

import pytest
from strands.models import (
    BedrockModel,
    CacheConfig,
    Model,
    ModelRouter,
)
from strands.models.anthropic import AnthropicModel

from strands_harness import defaults, models
from strands_harness.defaults import DEFAULT_EFFORT
from strands_harness.models import (
    _claude_extended_thinking,
    _supports_media,
    resolve_model,
    supports_thinking,
    supports_web_search,
)

DEFAULT = "bedrock/global.anthropic.claude-opus-4-8"


def resolve(model, effort="auto", web_search=False, caching=False, caching_explicit=False):
    return resolve_model(
        model, DEFAULT, effort, web_search=web_search, caching=caching, caching_explicit=caching_explicit
    )


def test_none_resolves_to_default_with_thinking():
    model = resolve(None)
    assert isinstance(model, AnthropicModel)
    assert model.config["model_id"] == "global.anthropic.claude-opus-4-8"
    assert model.config["params"] == {
        "thinking": {"type": "adaptive", "display": "summarized"},
        "output_config": {"effort": "high"},
    }


def test_bare_string_is_bedrock_model_id():
    model = resolve("my.custom.model-id")
    assert isinstance(model, BedrockModel)
    assert model.config["model_id"] == "my.custom.model-id"


def test_model_instance_passes_through_untouched():
    instance = BedrockModel(model_id="anything")
    assert resolve(instance) is instance


def test_model_router_passes_through_untouched():
    router = ModelRouter([BedrockModel(model_id="fast"), BedrockModel(model_id="deep")])
    assert resolve(router) is router


def test_bedrock_uses_model_id_directly():
    model = resolve("bedrock/global.anthropic.claude-opus-4-8")
    assert model.config["model_id"] == "global.anthropic.claude-opus-4-8"


def test_bedrock_name_passes_through():
    model = resolve("bedrock/some.other.model")
    assert model.config["model_id"] == "some.other.model"


def test_bedrock_enables_prompt_caching_when_requested():
    model = resolve("bedrock/global.anthropic.claude-opus-4-8", caching=True)
    assert model.config["cache_config"] == CacheConfig(strategy="auto", tools_ttl=True)


def test_bedrock_caching_enabled_with_effort_off():
    model = resolve("bedrock/global.anthropic.claude-opus-4-8", effort="off", caching=True)
    assert model.config["cache_config"] == CacheConfig(strategy="auto", tools_ttl=True)


def test_bedrock_no_caching_when_off():
    model = resolve("bedrock/global.anthropic.claude-opus-4-8", caching=False)
    assert "cache_config" not in model.config
    assert "cache_tools" not in model.config


@pytest.mark.parametrize(
    ("spec", "model_class"),
    [
        ("bedrock/global.anthropic.claude-opus-5-5", AnthropicModel),
        ("bedrock/us.anthropic.claude-haiku-4-5-20251001-v1:0", AnthropicModel),
        ("bedrock/amazon.nova-pro-v1:0", BedrockModel),
        ("bedrock/openai.gpt-oss-120b-1:0", BedrockModel),
    ],
)
def test_bedrock_claude_uses_the_anthropic_bedrock_client_and_other_families_stay_on_converse(spec, model_class):
    assert type(resolve(spec)) is model_class


def test_bedrock_claude_client_uses_the_aws_region(monkeypatch, tmp_path):
    import anthropic

    monkeypatch.delenv("AWS_DEFAULT_REGION", raising=False)
    monkeypatch.delenv("AWS_PROFILE", raising=False)
    monkeypatch.setenv("AWS_CONFIG_FILE", str(tmp_path / "missing"))
    monkeypatch.setenv("AWS_REGION", "eu-west-3")
    model = resolve("bedrock/global.anthropic.claude-opus-5-5")
    assert isinstance(model.client, anthropic.AsyncAnthropicBedrock)
    assert model.client.aws_region == "eu-west-3"


@pytest.mark.parametrize(
    ("env", "base_url"),
    [
        ({}, "https://bedrock-runtime.us-west-2.amazonaws.com"),
        ({"AWS_ENDPOINT_URL": "https://vpce.example"}, "https://vpce.example"),
        (
            {"AWS_ENDPOINT_URL": "https://all.example", "AWS_ENDPOINT_URL_BEDROCK_RUNTIME": "https://runtime.example"},
            "https://runtime.example",
        ),
        (
            {
                "AWS_ENDPOINT_URL_BEDROCK_RUNTIME": "https://runtime.example",
                "ANTHROPIC_BEDROCK_BASE_URL": "https://a.example",
            },
            "https://a.example",
        ),
    ],
)
def test_bedrock_claude_client_honors_the_endpoint_overrides(monkeypatch, env, base_url):
    for name in ("AWS_ENDPOINT_URL", "AWS_ENDPOINT_URL_BEDROCK_RUNTIME", "ANTHROPIC_BEDROCK_BASE_URL"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AWS_REGION", "us-west-2")
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    assert str(resolve("bedrock/global.anthropic.claude-opus-5-5").client.base_url).rstrip("/") == base_url


@pytest.mark.parametrize(
    ("spec", "level"),
    [(defaults.DEFAULT_MODEL, "medium"), ("bedrock/global.anthropic.claude-opus-4-8", "high")],
)
def test_default_effort_on_bedrock_claude_is_the_model_info_default(spec, level):
    model = resolve_model(spec, defaults.DEFAULT_MODEL, DEFAULT_EFFORT, web_search=False, caching=True)
    assert isinstance(model, AnthropicModel)
    assert model.config["params"]["output_config"]["effort"] == level


def test_create_harness_defaults_to_bedrock_claude_at_medium_effort():
    from strands_harness import create_harness

    model = create_harness().model
    assert isinstance(model, AnthropicModel)
    assert model.config["model_id"] == defaults.DEFAULT_MODEL.removeprefix("bedrock/")
    assert model.config["params"]["output_config"]["effort"] == "medium"


@pytest.mark.parametrize("prefix", ["", "us."])
def test_claude_3_haiku_disables_automatic_caching(prefix):
    spec = f"bedrock/{prefix}anthropic.claude-3-haiku-20240307-v1:0"
    model = resolve(spec, caching=True)
    assert "cache_config" not in model.config
    with pytest.raises(ValueError, match="does not support prompt caching"):
        resolve(spec, caching=True, caching_explicit=True)


def test_anthropic_direct_enables_prompt_caching_when_requested():
    model = resolve("anthropic/claude-opus-4-8", caching=True)
    assert model.config["cache_config"] == CacheConfig(strategy="auto", tools_ttl=True)


def test_anthropic_direct_no_caching_when_off():
    model = resolve("anthropic/claude-opus-4-8", caching=False)
    assert "cache_config" not in model.config
    assert "cache_tools" not in model.config


@pytest.mark.parametrize(
    ("spec", "model_id", "search_tool"),
    [
        ("openai/gpt-5.6-sol", "gpt-5.6-sol", {"type": "web_search"}),
        ("bedrock-mantle/openai.gpt-6-luna", "openai.gpt-6-luna", {"type": "web_search", "external_web_access": True}),
    ],
)
@pytest.mark.parametrize("caching", [True, False])
def test_openai_responses_caching_preserves_reasoning_and_search(spec, model_id, search_tool, caching):
    model = resolve(spec, effort="high", web_search=True, caching=caching)
    assert model.config == {
        "model_id": model_id,
        **({"cache_config": CacheConfig(strategy="auto")} if caching else {}),
        "params": {"reasoning": {"effort": "high"}, "tools": [search_tool]},
    }


def test_explicit_caching_on_supported_provider_builds():
    model = resolve("openai/gpt-5.6-sol", caching=True, caching_explicit=True)
    assert model is not None


def test_explicit_caching_on_model_instance_warns_and_builds(caplog):
    import logging

    instance = BedrockModel(model_id="anything")
    with caplog.at_level(logging.WARNING, logger="strands_harness.models"):
        model = resolve(instance, caching=True, caching_explicit=True)
    assert model is instance
    assert any("pre-built Model instance" in r.message for r in caplog.records)


def test_default_caching_on_model_instance_warns_and_builds(caplog):
    import logging

    instance = BedrockModel(model_id="anything")
    with caplog.at_level(logging.WARNING, logger="strands_harness.models"):
        model = resolve(instance, caching=True, caching_explicit=False)
    assert model is instance
    assert any("pre-built Model instance" in r.message for r in caplog.records)


def test_caching_supported_provider_does_not_warn(caplog):
    import logging

    with caplog.at_level(logging.WARNING, logger="strands_harness.models"):
        resolve("openai/gpt-5.6-sol", caching=True, caching_explicit=True)
    assert not any("prompt caching not supported" in r.message for r in caplog.records)


def test_explicit_caching_on_litellm_builds():
    model = resolve("litellm/gpt-4o", caching=True, caching_explicit=True)
    assert model is not None
    assert "cache_config" not in model.config


def test_litellm_caching_does_not_warn(caplog):
    import logging

    with caplog.at_level(logging.WARNING, logger="strands_harness.models"):
        resolve("litellm/gpt-4o", caching=True, caching_explicit=False)
    assert not any("prompt caching not supported" in r.message for r in caplog.records)


def test_effort_off_leaves_provider_defaults():
    model = resolve("bedrock/global.anthropic.claude-opus-4-8", effort="off")
    assert model.config.get("params") is None


@pytest.mark.parametrize("effort", [None, True, "turbo"])
def test_unknown_effort_rejected_even_for_model_instances(effort):
    with pytest.raises(ValueError, match="Unknown effort"):
        resolve(BedrockModel(model_id="anything"), effort=effort)


def test_explicit_effort_on_model_instance_warns_and_builds(caplog):
    import logging

    instance = BedrockModel(model_id="anything")
    with caplog.at_level(logging.WARNING, logger="strands_harness.models"):
        model = resolve(instance, effort="low")
    assert model is instance
    assert any("effort='low' not applied" in r.message for r in caplog.records)


def test_default_effort_on_model_instance_does_not_warn(caplog):
    import logging

    instance = BedrockModel(model_id="anything")
    with caplog.at_level(logging.WARNING, logger="strands_harness.models"):
        assert resolve(instance, effort=DEFAULT_EFFORT) is instance
    assert not any("not applied" in r.message for r in caplog.records)


_BEDROCK_CLAUDE = ("params", "output_config", "effort")
_BEDROCK_GPT = ("additional_request_fields", "reasoning", "effort")
_BEDROCK_REASONING_EFFORT = ("additional_request_fields", "reasoning_effort")


# https://github.com/strands-agents/harness-sdk/issues/4472; the level is the vendor's default for the model
# from the shared model info (Claude Code, Codex, Gemini CLI), else the provider's high.
@pytest.mark.parametrize(
    ("spec", "path", "level"),
    [
        ("bedrock/global.anthropic.claude-opus-5", _BEDROCK_CLAUDE, "high"),
        ("bedrock/global.anthropic.claude-sonnet-5", _BEDROCK_CLAUDE, "high"),
        ("bedrock/us.anthropic.claude-sonnet-4-6", _BEDROCK_CLAUDE, "high"),
        ("bedrock/global.anthropic.claude-fable-5-1", _BEDROCK_CLAUDE, "high"),
        ("bedrock/global.anthropic.claude-opus-5-5", _BEDROCK_CLAUDE, "medium"),
        ("bedrock/us.anthropic.claude-opus-5-5-20260401-v1:0", _BEDROCK_CLAUDE, "medium"),
        ("bedrock/global.anthropic.claude-sonnet-5-5", _BEDROCK_CLAUDE, "medium"),
        ("bedrock/global.anthropic.claude-opus-5-6", _BEDROCK_CLAUDE, "medium"),
        ("bedrock/global.anthropic.claude-sonnet-5-6", _BEDROCK_CLAUDE, "medium"),
        ("bedrock/global.anthropic.claude-opus-4-7", _BEDROCK_CLAUDE, "xhigh"),
        ("bedrock/global.anthropic.claude-opus-9", _BEDROCK_CLAUDE, "high"),
        ("bedrock/openai.gpt-5.6-sol", _BEDROCK_GPT, "low"),
        ("bedrock/us.openai.gpt-5.5", _BEDROCK_GPT, "medium"),
        ("bedrock/global.openai.gpt-6-astra", _BEDROCK_GPT, "low"),
        ("bedrock/us.openai.gpt-6.1-terra", _BEDROCK_GPT, "low"),
        ("bedrock/us.openai.gpt-6.2-astra", _BEDROCK_GPT, "low"),
        ("bedrock/global.openai.gpt-6.2-sol", _BEDROCK_GPT, "low"),
        ("bedrock/us.openai.gpt-6-sol", _BEDROCK_GPT, "medium"),
        ("bedrock/openai.gpt-5.6-cyber", _BEDROCK_GPT, "high"),
        ("bedrock/openai.gpt-oss-120b-1:0", _BEDROCK_REASONING_EFFORT, "medium"),
        ("bedrock/qwen.qwen3-32b-v1:0", _BEDROCK_REASONING_EFFORT, "high"),
        ("bedrock/us.xai.grok-4", _BEDROCK_REASONING_EFFORT, "high"),
        ("bedrock/us.amazon.ergo-1.0", _BEDROCK_GPT, "medium"),
        (
            "bedrock/global.amazon.nova-2-lite-v1:0",
            ("additional_request_fields", "reasoningConfig", "maxReasoningEffort"),
            "high",
        ),
        ("anthropic/claude-opus-5", ("params", "output_config", "effort"), "high"),
        ("anthropic/claude-opus-5-5", ("params", "output_config", "effort"), "medium"),
        ("anthropic/claude-haiku-5-5-20260601", ("params", "output_config", "effort"), "medium"),
        ("openai/gpt-5.6-sol", ("params", "reasoning", "effort"), "low"),
        ("openai/gpt-5.5", ("params", "reasoning", "effort"), "medium"),
        ("openai/o3", ("params", "reasoning", "effort"), "high"),
        ("bedrock-mantle/openai.gpt-5.6-sol", ("params", "reasoning", "effort"), "low"),
        ("google/gemini-3.5-flash", ("params", "thinking_config", "thinking_level"), "high"),
    ],
)
def test_default_effort_is_the_vendor_default_from_the_model_info_else_high(spec, path, level):
    config = resolve(spec, effort=DEFAULT_EFFORT).config
    at = config
    for key in path:
        at = at[key]
    assert at == level
    assert config == resolve(spec, effort=level).config


def test_default_effort_falls_back_to_the_provider_level_when_the_vendor_default_is_not_one_the_provider_takes(
    monkeypatch,
):
    monkeypatch.setattr(models, "_lookup_model", lambda model_id: {"capabilities": {"defaultEffort": "ultra"}})

    assert resolve("bedrock/us.openai.gpt-6-sol").config["additional_request_fields"] == {
        "reasoning": {"effort": "high"}
    }
    assert resolve("openai/gpt-5.5").config["params"]["reasoning"] == {"effort": "high"}


@pytest.mark.parametrize(
    "spec", ["bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0", "anthropic/claude-haiku-4-5-20251001"]
)
def test_default_effort_is_the_high_budget_on_extended_thinking_claude(spec):
    config = resolve(spec, effort=DEFAULT_EFFORT).config
    assert config["params"] == {"thinking": {"type": "enabled", "budget_tokens": 16_384}}
    assert config == resolve(spec, effort="high").config


@pytest.mark.parametrize(
    "spec",
    [
        "ollama/llama3",
        "litellm/gpt-4o",
        "bedrock/amazon.nova-pro-v1:0",
        "bedrock/us.anthropic.claude-3-haiku-20240307-v1:0",
        "anthropic/claude-3-haiku-20240307",
    ],
)
def test_default_effort_sends_no_reasoning_field_where_the_model_has_no_levels(spec):
    config = resolve(spec, effort=DEFAULT_EFFORT).config
    assert "additional_request_fields" not in config
    assert "params" not in config
    with pytest.raises(ValueError, match="not supported"):
        resolve(spec, effort="high")


def test_effort_explicit_level():
    model = resolve("bedrock/global.anthropic.claude-opus-4-8", effort="low")
    assert model.config["params"]["output_config"]["effort"] == "low"


def test_bedrock_accepts_provider_specific_level():
    model = resolve("bedrock/global.anthropic.claude-opus-4-8", effort="max")
    assert model.config["params"]["output_config"]["effort"] == "max"


def test_openai_on_bedrock_maps_effort_to_reasoning_effort():
    model = resolve("bedrock/us.openai.gpt-5.6-luna", effort="max")
    assert model.config["additional_request_fields"] == {"reasoning": {"effort": "max"}}


@pytest.mark.parametrize(
    "model_id",
    [
        "openai.gpt-6-astra",
        "global.openai.gpt-6-astra",
        "us.openai.gpt-6-astra",
        "us.openai.gpt-6.1-sol",
        # Bedrock Converse rejects effort "none" for GPT-6.2 Astra and Sol (#6259).
        "us.openai.gpt-6.2-astra",
        "global.openai.gpt-6.2-sol",
    ],
)
def test_bedrock_gpt_models_without_none_resolve_effort(model_id):
    for effort, level in [("auto", "low"), ("low", "low"), ("max", "max")]:
        model = resolve(f"bedrock/{model_id}", effort=effort)
        assert model.config["additional_request_fields"] == {"reasoning": {"effort": level}}
    assert "additional_request_fields" not in resolve(f"bedrock/{model_id}", effort="off").config
    with pytest.raises(ValueError, match="not supported"):
        resolve(f"bedrock/{model_id}", effort="minimal")


@pytest.mark.parametrize(
    "model_id",
    ["gpt-6.3-astra", "gpt-6.2-sol-healthcare", "gpt-6.2-sol", "gpt-6.1-sol-healthcare", "gpt-6-astra-healthcare"],
)
def test_gpt6_on_openai_resolves_effort_without_none_or_minimal(model_id):
    # https://github.com/strands-agents/harness-sdk/issues/6557
    for effort, level in [("low", "low"), ("max", "max")]:
        model = resolve(f"openai/{model_id}", effort=effort)
        assert model.config["params"]["reasoning"] == {"effort": level}
    assert resolve(f"openai/{model_id}", effort="off").config.get("params", {}).get("reasoning") is None
    with pytest.raises(ValueError, match="not supported"):
        resolve(f"openai/{model_id}", effort="minimal")


def test_gpt5_on_openai_keeps_none_and_minimal():
    model = resolve("openai/gpt-5.6-sol", effort="off")
    assert model.config["params"]["reasoning"] == {"effort": "none"}
    model = resolve("openai/gpt-5.6-sol", effort="minimal")
    assert model.config["params"]["reasoning"] == {"effort": "minimal"}


@pytest.mark.parametrize(
    "model_id", ["openai.gpt-5.4", "us.openai.gpt-5.4", "openai.gpt-5.5", "us.openai.gpt-5.5", "global.openai.gpt-5.5"]
)
def test_gpt_5_4_and_5_5_on_bedrock_resolve_effort_without_max(model_id):
    # https://github.com/strands-agents/harness-sdk/issues/5191
    for effort, level in [("auto", "medium"), ("low", "low"), ("xhigh", "xhigh"), ("off", "none")]:
        model = resolve(f"bedrock/{model_id}", effort=effort)
        assert model.config["additional_request_fields"] == {"reasoning": {"effort": level}}
    for effort in ("minimal", "max"):
        with pytest.raises(ValueError, match="not supported"):
            resolve(f"bedrock/{model_id}", effort=effort)


@pytest.mark.parametrize(
    "model_id",
    [
        "openai.gpt-5.6-cyber",
        "us.openai.gpt-6-sol",
        "us.openai.gpt-6.1-terra",
        "openai.gpt-daybreak-blue-5.6-sol",
        "us.openai.gpt-daybreak-blue-5.6-sol",
    ],
)
def test_gpt_5_6_6_and_daybreak_on_bedrock_resolve_every_effort(model_id):
    for effort, level in [("low", "low"), ("max", "max"), ("off", "none")]:
        model = resolve(f"bedrock/{model_id}", effort=effort)
        assert model.config["additional_request_fields"] == {"reasoning": {"effort": level}}
    with pytest.raises(ValueError, match="not supported"):
        resolve(f"bedrock/{model_id}", effort="minimal")


@pytest.mark.parametrize("model_id", ["bedrock/openai.gpt-5.4", "bedrock/us.openai.gpt-5.5"])
def test_gpt_5_line_on_bedrock_reports_thinking(model_id):
    assert supports_thinking(model_id) is True


def test_gpt_oss_on_bedrock_uses_its_reasoning_field_and_levels():
    model = resolve("bedrock/openai.gpt-oss-120b-1:0", effort="medium")
    assert model.config["additional_request_fields"] == {"reasoning_effort": "medium"}
    # No ``none`` level: off drops the reasoning block instead.
    assert "additional_request_fields" not in resolve("bedrock/openai.gpt-oss-120b-1:0", effort="off").config
    with pytest.raises(ValueError, match="not supported by Bedrock model openai.gpt-oss-120b-1:0"):
        resolve("bedrock/openai.gpt-oss-120b-1:0", effort="max")


def test_nova_2_on_bedrock_uses_reasoning_config():
    # https://github.com/strands-agents/harness-sdk/issues/4852
    model = resolve("bedrock/global.amazon.nova-2-lite-v1:0", effort="medium")
    assert model.config["additional_request_fields"] == {
        "reasoningConfig": {"type": "enabled", "maxReasoningEffort": "medium"}
    }
    assert supports_thinking("bedrock/amazon.nova-2-lite-v1:0") is True
    # No ``none`` level: off drops the reasoning block instead.
    assert "additional_request_fields" not in resolve("bedrock/amazon.nova-2-lite-v1:0", effort="off").config
    with pytest.raises(ValueError, match="not supported by Bedrock model amazon.nova-2-lite-v1:0"):
        resolve("bedrock/amazon.nova-2-lite-v1:0", effort="max")


def test_nova_1_on_bedrock_still_has_no_thinking_levels():
    assert supports_thinking("bedrock/amazon.nova-pro-v1:0") is False
    with pytest.raises(ValueError, match="not supported by Bedrock model"):
        resolve("bedrock/amazon.nova-pro-v1:0", effort="high")


def test_qwen_on_bedrock_uses_its_reasoning_field_and_levels():
    model = resolve("bedrock/qwen.qwen3-32b-v1:0", effort="minimal")
    assert model.config["additional_request_fields"] == {"reasoning_effort": "minimal"}
    assert resolve("bedrock/qwen.qwen3-32b-v1:0", effort="off").config["additional_request_fields"] == {
        "reasoning_effort": "none"
    }
    regional = resolve("bedrock/us.qwen.qwen3-32b-v1:0", effort="high")
    assert regional.config["additional_request_fields"] == {"reasoning_effort": "high"}
    with pytest.raises(ValueError, match="Unknown effort 'bogus'"):
        resolve("bedrock/qwen.qwen3-32b-v1:0", effort="bogus")


def test_xai_grok_on_bedrock_uses_its_reasoning_field_and_levels():
    model = resolve("bedrock/us.xai.grok-4.6", effort="xhigh")
    assert model.config["additional_request_fields"] == {"reasoning_effort": "xhigh"}
    automatic = resolve("bedrock/us.xai.grok-4.6", effort="auto")
    assert automatic.config["additional_request_fields"] == {"reasoning_effort": "high"}
    with pytest.raises(ValueError, match="not supported by Bedrock model us.xai.grok-4.6"):
        resolve("bedrock/us.xai.grok-4.6", effort="max")


_ERGO_IDS = ["amazon.ergo-1.0", "us.amazon.ergo-1.0", "global.amazon.ergo-1.0"]


@pytest.mark.parametrize("model_id", _ERGO_IDS)
@pytest.mark.parametrize("level", ["low", "medium", "high", "xhigh", "max"])
def test_ergo_on_bedrock_sends_each_level_as_reasoning_effort(model_id, level):
    model = resolve(f"bedrock/{model_id}", effort=level)
    assert model.config["additional_request_fields"] == {"reasoning": {"effort": level}}


@pytest.mark.parametrize("model_id", _ERGO_IDS)
def test_ergo_on_bedrock_runs_at_medium_by_default_and_sends_no_reasoning_field_when_off(model_id):
    assert supports_thinking(f"bedrock/{model_id}") is True
    assert resolve(f"bedrock/{model_id}").config["additional_request_fields"] == {"reasoning": {"effort": "medium"}}
    assert "additional_request_fields" not in resolve(f"bedrock/{model_id}", effort="off").config
    with pytest.raises(ValueError, match=f"not supported by Bedrock model {model_id}"):
        resolve(f"bedrock/{model_id}", effort="minimal")


def test_unknown_bedrock_family_does_not_get_claude_thinking_fields():
    model = resolve("bedrock/amazon.nova-pro-v1:0")
    assert "additional_request_fields" not in model.config


def test_unknown_bedrock_family_rejects_explicit_effort():
    with pytest.raises(ValueError, match="not supported by Bedrock model.*Pass 'auto' or 'off'"):
        resolve("bedrock/amazon.nova-pro-v1:0", effort="high")
    assert "additional_request_fields" not in resolve("bedrock/amazon.nova-pro-v1:0", effort="off").config


def test_level_rejected_when_provider_does_not_support_it():
    with pytest.raises(ValueError, match="not supported by model gemini-3.5-flash"):
        resolve("google/gemini-3.5-flash", effort="xhigh")
    with pytest.raises(ValueError, match="not supported by model gpt-5.6-sol"):
        resolve("openai/gpt-5.6-sol", effort="max")


def test_bogus_level_rejected():
    with pytest.raises(ValueError, match="Unknown effort 'turbo'. Choose one of: auto, off, minimal"):
        resolve("bedrock/global.anthropic.claude-opus-4-8", effort="turbo")


def test_unsupported_level_names_the_supported_set():
    with pytest.raises(ValueError, match="Supported levels: low, medium, high, xhigh, max \\(or 'auto', 'off'\\)"):
        resolve("bedrock/global.anthropic.claude-opus-4-8", effort="minimal")


def test_unknown_provider_raises():
    with pytest.raises(ValueError, match="Unknown model provider"):
        resolve("mistral/whatever")


def test_gemini_prefix_is_not_a_provider():
    with pytest.raises(ValueError, match="Unknown model provider"):
        resolve("gemini/gemini-3.5-flash")


def test_google_auto_maps_to_high_thinking_level():
    model = resolve("google/gemini-3.5-flash")
    assert isinstance(model, Model)
    assert model.config["params"]["thinking_config"]["thinking_level"] == "high"


@pytest.mark.parametrize(
    ("model", "effort", "expected"),
    [
        ("google/gemini-4-argon", "minimal", "Supported levels: low, medium, high"),
        ("google/gemini-4-argon", "xhigh", "Supported levels: low, medium, high"),
        ("google/gemini-4-neon", "xhigh", "xhigh"),
        ("google/gemini-4-neon", "minimal", "Supported levels: low, medium, high, xhigh"),
        ("google/gemini-4-hydrogen", "xhigh", "xhigh"),
        ("google/gemini-4-hydrogen", "minimal", "Supported levels: low, medium, high, xhigh"),
        ("google/gemini-3.6-flash", "minimal", "minimal"),
        ("google/gemini-3.1-flash-lite-image", "minimal", "minimal"),
        ("google/gemini-3.1-flash-lite-image", "low", "Supported levels: minimal, high"),
        ("bedrock-mantle/google.gemma-4-31b", "auto", "high"),
        ("bedrock-mantle/google.gemma-4-31b", "off", "none"),
        ("bedrock-mantle/google.gemma-4-31b", "low", "Supported levels: high"),
    ],
)
def test_per_model_levels(model, effort, expected):
    if expected.startswith("Supported levels"):
        with pytest.raises(ValueError, match=f"not supported by model {model.split('/')[1]}. {expected}"):
            resolve(model, effort=effort)
        return
    params = resolve(model, effort=effort).config["params"]
    sent = (
        params["reasoning"]["effort"]
        if model.startswith("bedrock-mantle/")
        else params["thinking_config"]["thinking_level"]
    )
    assert sent == expected


def test_google_uses_model_id_directly():
    model = resolve("google/gemini-3.5-flash", effort="off")
    assert model.config["model_id"] == "gemini-3.5-flash"
    # Gemini has no ``none`` level: off drops the thinking config.
    assert "params" not in model.config


def test_openai_maps_to_reasoning_effort():
    model = resolve("openai/gpt-5.6-sol", effort="high")
    assert isinstance(model, Model)
    assert model.config["params"]["reasoning"]["effort"] == "high"


def test_anthropic_maps_to_thinking_and_max_tokens():
    model = resolve("anthropic/claude-opus-4-8")
    assert model.config["model_id"] == "claude-opus-4-8"
    assert model.config["max_tokens"] == 128_000
    assert model.config["params"]["thinking"] == {"type": "adaptive", "display": "summarized"}


def test_anthropic_haiku_gets_its_own_tier_max_tokens():
    model = resolve("anthropic/claude-haiku-4-5-20251001")
    assert model.config["max_tokens"] == 64_000


def test_anthropic_unrecognized_tier_falls_back_to_flat_max_tokens():
    model = resolve("anthropic/claude-mythos-1")
    assert model.config["max_tokens"] == 32_000


def test_bedrock_claude_gets_tier_max_tokens():
    model = resolve("bedrock/global.anthropic.claude-opus-4-8")
    assert model.config["max_tokens"] == 128_000


def test_bedrock_claude_haiku_gets_its_own_tier_max_tokens():
    model = resolve("bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0")
    assert model.config["max_tokens"] == 64_000


def test_bedrock_non_claude_model_has_no_forced_max_tokens():
    model = resolve("bedrock/amazon.nova-pro-v1:0")
    assert "max_tokens" not in model.config


@pytest.mark.parametrize(
    ("spec", "max_tokens"),
    [
        ("bedrock/anthropic.claude-3-haiku-20240307-v1:0", 4_096),
        ("anthropic/claude-3-5-haiku-20241022", 8_192),
        ("anthropic/claude-unknown-1", 32_000),
        ("bedrock/anthropic.claude-unknown-1", 32_000),
    ],
)
def test_claude_without_a_tier_ceiling_uses_the_model_info_output_limit(spec, max_tokens):
    assert resolve(spec).config["max_tokens"] == max_tokens


def test_bedrock_mantle_builds_via_openai_responses_model():
    from strands.models.openai_responses import OpenAIResponsesModel

    model = resolve("bedrock-mantle/openai.gpt-oss-120b")
    assert isinstance(model, OpenAIResponsesModel)
    assert model.config["model_id"] == "openai.gpt-oss-120b"
    assert model.config["params"]["reasoning"]["effort"] == "medium"


def test_bedrock_mantle_caching_does_not_warn(caplog):
    import logging

    with caplog.at_level(logging.WARNING, logger="strands_harness.models"):
        resolve("bedrock-mantle/openai.gpt-oss-120b", caching=True, caching_explicit=False)
    assert not any("prompt caching not supported" in r.message for r in caplog.records)


def test_bedrock_mantle_rejects_an_unsupported_thinking_level():
    with pytest.raises(ValueError, match="not supported by model openai.gpt-oss-120b"):
        resolve("bedrock-mantle/openai.gpt-oss-120b", effort="max")


def test_bedrock_mantle_web_search_adds_bedrock_web_search_tool():
    model = resolve("bedrock-mantle/openai.gpt-5.6-luna", web_search=True)
    assert model.config["params"]["reasoning"]["effort"] == "medium"
    assert model.config["params"]["tools"] == [{"type": "web_search", "external_web_access": True}]


def test_bedrock_mantle_web_search_with_effort_off():
    model = resolve("bedrock-mantle/openai.gpt-5.6-luna", effort="off", web_search=True)
    assert model.config["params"] == {
        "reasoning": {"effort": "none"},
        "tools": [{"type": "web_search", "external_web_access": True}],
    }


def test_bedrock_mantle_web_search_on_gpt_6():
    model = resolve("bedrock-mantle/openai.gpt-6-astra", effort="off", web_search=True)
    assert model.config["params"]["tools"] == [{"type": "web_search", "external_web_access": True}]


def test_bedrock_mantle_web_search_on_daybreak_blue():
    model = resolve("bedrock-mantle/openai.gpt-daybreak-blue-5.6-sol", effort="off", web_search=True)
    assert model.config["params"]["tools"] == [{"type": "web_search", "external_web_access": True}]


def test_bedrock_mantle_no_web_search_has_no_tools():
    model = resolve("bedrock-mantle/openai.gpt-5.6-luna", web_search=False)
    assert "tools" not in model.config["params"]


def test_bedrock_mantle_web_search_is_gpt_5_and_6_only():
    # The factory only passes web_search for models that have it; the builder never adds the tool elsewhere.
    for model_id in ("bedrock-mantle/qwen.qwen3-32b-v1:0", "bedrock-mantle/openai.gpt-oss-120b-1:0"):
        assert "tools" not in resolve(model_id, web_search=True).config["params"]


def test_supports_web_search_by_provider():
    assert supports_web_search("openai/gpt-5.6-sol") is True
    assert supports_web_search("google/gemini-3.5-flash") is True
    assert supports_web_search("bedrock-mantle/openai.gpt-5.6-luna") is True
    assert supports_web_search("bedrock-mantle/openai.gpt-6-astra") is True
    # https://github.com/strands-agents/harness-sdk/issues/5187
    assert supports_web_search("bedrock-mantle/openai.gpt-6.1-sol") is True
    # Mantle models without Bedrock Web Search get AgentCore web search instead.
    assert supports_web_search("bedrock-mantle/openai.gpt-oss-120b") is True
    assert supports_web_search("bedrock-mantle/qwen.qwen3-32b-v1:0") is True
    # Bedrock Converse has no native search; the harness serves AgentCore web search as a tool.
    assert supports_web_search("bedrock/global.anthropic.claude-opus-4-8") is True
    assert supports_web_search("global.anthropic.claude-opus-4-8") is True
    assert supports_web_search("anthropic/claude-opus-4-8") is True
    assert supports_web_search("ollama/llama3") is False


def test_supports_web_search_none_uses_default_provider(monkeypatch):
    monkeypatch.setattr(defaults, "DEFAULT_MODEL", "ollama/llama3")
    assert supports_web_search(None) is False
    monkeypatch.setattr(defaults, "DEFAULT_MODEL", "openai/gpt-5.6-sol")
    assert supports_web_search(None) is True


def test_supports_web_search_on_model_instances():
    assert supports_web_search(BedrockModel(model_id="anything")) is True
    assert supports_web_search(MagicMock(spec=Model)) is False
    assert supports_web_search(ModelRouter([BedrockModel(model_id="a"), BedrockModel(model_id="b")])) is True
    from strands.models.openai import OpenAIModel

    other = OpenAIModel(client_args={"api_key": "x"}, model_id="gpt-5.6-sol")
    assert supports_web_search(ModelRouter([BedrockModel(model_id="a"), other])) is False


def test_web_search_kind_covers_every_bedrock_api():
    from anthropic import AsyncAnthropic, AsyncAnthropicBedrock, AsyncAnthropicBedrockMantle
    from strands.models.anthropic import AnthropicModel
    from strands.models.openai import OpenAIModel
    from strands.models.openai_responses import OpenAIResponsesModel

    from strands_harness.models import _web_search_kind

    def anthropic_on(client):
        return AnthropicModel(client=client, model_id="claude", max_tokens=10)

    bedrock_models = [
        anthropic_on(AsyncAnthropicBedrock(aws_region="eu-west-1")),
        anthropic_on(AsyncAnthropicBedrockMantle(aws_region="ap-south-1")),
        OpenAIResponsesModel(model_id="qwen.qwen3-32b-v1:0", bedrock_mantle_config={"region": "us-east-2"}),
        OpenAIModel(model_id="qwen.qwen3-32b-v1:0", bedrock_mantle_config={"region": "ca-central-1"}),
    ]
    assert [_web_search_kind(model) for model in bedrock_models] == ["agentcore"] * 4
    assert _web_search_kind(anthropic_on(AsyncAnthropic(api_key="x"))) is None
    assert _web_search_kind(OpenAIModel(client_args={"api_key": "x"}, model_id="gpt-5.6-sol")) is None
    assert _web_search_kind("bedrock-mantle/qwen.qwen3-32b-v1:0") == "agentcore"
    assert _web_search_kind("bedrock-mantle/openai.gpt-6-astra") == "native"


def test_openai_web_search_adds_tool_alongside_reasoning():
    model = resolve("openai/gpt-5.6-sol", web_search=True)
    assert model.config["params"]["reasoning"]["effort"] == "low"
    assert model.config["params"]["tools"] == [{"type": "web_search"}]


def test_openai_web_search_with_effort_off():
    model = resolve("openai/gpt-5.6-sol", effort="off", web_search=True)
    assert model.config["params"]["tools"] == [{"type": "web_search"}]
    assert model.config["params"]["reasoning"] == {"effort": "none"}


def test_openai_no_web_search_has_no_tools():
    model = resolve("openai/gpt-5.6-sol", web_search=False)
    assert "tools" not in model.config["params"]


def test_google_web_search_adds_google_search_tool():
    from google.genai import types as genai_types

    model = resolve("google/gemini-3.5-flash", web_search=True)
    tools = model.config["gemini_tools"]
    assert tools == [genai_types.Tool(google_search=genai_types.GoogleSearch())]


def test_google_no_web_search_has_no_gemini_tools():
    model = resolve("google/gemini-3.5-flash", web_search=False)
    assert "gemini_tools" not in model.config


def test_anthropic_web_search_adds_direct_server_tool():
    model = resolve("anthropic/claude-opus-4-8", web_search=True)
    assert model.config["anthropic_tools"] == [
        {"type": "web_search_20260318", "name": "web_search", "allowed_callers": ["direct"]}
    ]
    assert "anthropic_tools" not in resolve("anthropic/claude-opus-4-8").config


HAIKU_ON_BEDROCK = "bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0"

ADAPTIVE = {
    "thinking": {"type": "adaptive", "display": "summarized"},
    "output_config": {"effort": "high"},
}

EXTENDED = {"thinking": {"type": "enabled", "budget_tokens": 16_384}}

EXTENDED_CLAUDE = [
    "global.anthropic.claude-haiku-4-5-20251001-v1:0",
    "us.anthropic.claude-haiku-4-5-20251001-v1:0",
    "anthropic.claude-haiku-4-5-20251001-v1:0",
    "global.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "global.anthropic.claude-opus-4-5-20251101-v1:0",
]

NO_THINKING_CLAUDE = [
    "us.anthropic.claude-opus-4-1-20250805-v1:0",
    "global.anthropic.claude-sonnet-4-20250514-v1:0",
    "anthropic.claude-opus-4-20250514-v1:0",
    "us.anthropic.claude-3-haiku-20240307-v1:0",
    "us.anthropic.claude-3-sonnet-20240229-v1:0",
    "anthropic.claude-3-5-sonnet-20241022-v2:0",
    "anthropic.claude-3.5-sonnet-20241022-v2:0",
    "anthropic.claude-3-7-sonnet-20250219-v1:0",
]
ADAPTIVE_CLAUDE = [
    "global.anthropic.claude-opus-4-6-v1",
    "global.anthropic.claude-sonnet-4-6",
    "global.anthropic.claude-opus-4-7",
    "global.anthropic.claude-opus-4-8",
    "global.anthropic.claude-opus-5",
    "global.anthropic.claude-opus-5-5",
    "global.anthropic.claude-sonnet-5",
    "global.anthropic.claude-haiku-5-5",
    "au.anthropic.claude-haiku-5-5",
    "anthropic.claude-haiku-5-5",
    "global.anthropic.claude-haiku-6",
    "global.anthropic.claude-fable-5",
    "global.anthropic.claude-fable-5-1",
    "anthropic.claude-mythos-preview",
    "anthropic.claude-mythos-5-1",
]


@pytest.mark.parametrize("model_id", NO_THINKING_CLAUDE)
def test_claude_below_the_thinking_floor_gets_no_block(model_id):
    assert "params" not in resolve(f"bedrock/{model_id}").config


@pytest.mark.parametrize("model_id", EXTENDED_CLAUDE)
def test_claude_on_the_4_5_tier_gets_an_extended_block(model_id):
    assert resolve(f"bedrock/{model_id}").config["params"] == EXTENDED


@pytest.mark.parametrize("model_id", ADAPTIVE_CLAUDE)
def test_claude_with_adaptive_thinking_gets_the_block(model_id):
    assert resolve(f"bedrock/{model_id}", effort="high").config["params"] == ADAPTIVE


def test_claude_below_the_thinking_floor_rejects_an_explicit_level_locally():
    with pytest.raises(ValueError, match="not supported by Bedrock model"):
        resolve("bedrock/us.anthropic.claude-3-haiku-20240307-v1:0", effort="high")


def test_claude_without_adaptive_thinking_keeps_max_tokens_and_caching():
    model = resolve(HAIKU_ON_BEDROCK, caching=True)
    assert model.config["max_tokens"] == 64000
    assert model.config["cache_config"] == CacheConfig(strategy="auto", tools_ttl=True)


def test_anthropic_direct_haiku_sends_extended_thinking_params(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-key")
    assert resolve("anthropic/claude-haiku-4-5-20251001").config["params"] == EXTENDED


def test_anthropic_direct_below_the_floor_sends_no_thinking_params(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-key")
    assert "params" not in resolve("anthropic/claude-3-haiku-20240307").config


def test_an_unrecognized_claude_family_defaults_to_adaptive():
    model = resolve("bedrock/global.anthropic.claude-quasar-6")
    assert model.config["params"]["thinking"] == {
        "type": "adaptive",
        "display": "summarized",
    }


def test_a_non_claude_bedrock_model_sends_no_thinking_block():
    assert "additional_request_fields" not in resolve("bedrock/amazon.nova-pro-v1:0").config


@pytest.mark.parametrize(
    ("model_id", "expected"),
    [
        ("claude-opus-4.8", ADAPTIVE),
        ("claude-sonnet-4.6", ADAPTIVE),
        ("claude-opus-4.5", EXTENDED),
        ("claude-haiku-4.5", EXTENDED),
        ("claude-opus-4.1", None),
    ],
)
def test_a_dot_separated_version_parses_like_a_dashed_one(model_id, expected):
    config = resolve(f"bedrock/global.anthropic.{model_id}").config
    assert config.get("params") == expected


@pytest.mark.parametrize(
    "model_id", ["claude-opus-latest", "claude-sonnet-latest", "claude-haiku-latest", "claude-haiku", "claude-opus-100"]
)
def test_an_id_with_no_parsable_version_fails_open_to_adaptive(model_id):
    assert resolve(f"bedrock/global.anthropic.{model_id}").config["params"] == ADAPTIVE


@pytest.mark.parametrize(
    ("level", "budget"),
    [("low", 2_048), ("medium", 8_192), ("high", 16_384), ("xhigh", 32_768), ("max", 49_152)],
)
def test_each_level_maps_to_a_budget_the_api_accepts(level, budget):
    config = resolve(HAIKU_ON_BEDROCK, effort=level).config
    assert config["params"] == {"thinking": {"type": "enabled", "budget_tokens": budget}}
    assert budget < config["max_tokens"]


@pytest.mark.parametrize(
    ("model_id", "max_tokens"),
    [
        ("claude-sonnet-4-5-20250929-v1:0", 64_000),
        ("claude-sonnet-4-6", 128_000),
        ("claude-sonnet-5", 128_000),
        ("claude-opus-4-5-20251101-v1:0", 64_000),
        ("claude-opus-4-8", 128_000),
        ("claude-opus-5", 128_000),
        ("claude-opus-5-5", 128_000),
        ("claude-haiku-4-5-20251001-v1:0", 64_000),
        ("claude-haiku-5-5", 128_000),
    ],
)
def test_a_split_family_carries_its_version_max_tokens_ceiling(model_id, max_tokens):
    assert resolve(f"bedrock/global.anthropic.{model_id}").config["max_tokens"] == max_tokens


def test_the_budget_is_clamped_below_a_small_max_tokens():
    assert _claude_extended_thinking("max", 4_096) == {"thinking": {"type": "enabled", "budget_tokens": 4_095}}
    assert _claude_extended_thinking("low", 64_000) == {"thinking": {"type": "enabled", "budget_tokens": 2_048}}


def test_a_version_led_id_clamps_against_the_anthropic_direct_fallback(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-key")
    config = resolve("anthropic/claude-4-5-haiku", effort="max").config
    assert config["max_tokens"] == 32_000
    assert config["params"] == {"thinking": {"type": "enabled", "budget_tokens": 31_999}}


def test_supports_thinking_answers_for_consumers():
    assert supports_thinking("bedrock/global.anthropic.claude-opus-4-8") is True
    assert supports_thinking("bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0") is True
    assert supports_thinking("anthropic/claude-haiku-4-5-20251001") is True
    assert supports_thinking("bedrock/us.anthropic.claude-3-haiku-20240307-v1:0") is False
    assert supports_thinking("anthropic/claude-3-haiku-20240307") is False
    assert supports_thinking("ollama/llama3") is False
    assert supports_thinking(None) is True


def test_supports_thinking_accepts_model_and_router_instances():
    # https://github.com/strands-agents/harness-sdk/issues/6179
    assert supports_thinking(BedrockModel(model_id="fast")) is True
    assert supports_thinking(ModelRouter([BedrockModel(model_id="fast")])) is True


@pytest.mark.parametrize(
    "model_id",
    [
        "amazon.nova-pro-v1:0",
        "us.amazon.nova-pro-v1:0",
        "meta.llama3-3-70b-instruct-v1:0",
        "deepseek.r1-v1:0",
        "mistral.mistral-large-2407-v1:0",
    ],
)
def test_a_bedrock_family_without_thinking_reports_none(model_id):
    assert supports_thinking(f"bedrock/{model_id}") is False
    with pytest.raises(ValueError, match="not supported by Bedrock model"):
        resolve(f"bedrock/{model_id}", effort="high")


@pytest.mark.parametrize("prefix", ["", "global.", "apac.", "us.", "eu.", "au.", "jp."])
def test_every_cross_region_prefix_resolves_the_claude_family(prefix):
    model_id = f"bedrock/{prefix}anthropic.claude-opus-4-8"
    assert supports_thinking(model_id) is True
    assert resolve(model_id, effort="max").config["params"]["output_config"] == {"effort": "max"}


def test_an_unsupported_level_on_anthropic_direct_names_the_model_not_the_provider():
    with pytest.raises(ValueError, match="model claude-3-haiku-20240307"):
        resolve("anthropic/claude-3-haiku-20240307", effort="max")


def test_supports_media_is_false_for_openai_on_bedrock_converse():
    assert _supports_media("bedrock/us.openai.gpt-6-astra") is False
    assert _supports_media("bedrock/openai.gpt-5.6-sol") is False
    assert _supports_media("bedrock/global.anthropic.claude-opus-4-8") is True
    assert _supports_media("anthropic/claude-haiku-4-5-20251001") is True
    assert _supports_media("bedrock-mantle/openai.gpt-6-astra") is True
    assert _supports_media(None) is True


@pytest.mark.parametrize("model", ["bedrock/amazon.ergo-1.0", "bedrock/us.amazon.ergo-1.0", "global.amazon.ergo-1.0"])
def test_supports_media_is_false_for_ergo_on_bedrock_converse(model):
    assert _supports_media(model) is False


def test_supports_media_is_false_for_an_ergo_bedrock_instance():
    from strands.models import BedrockModel

    assert _supports_media(BedrockModel(model_id="us.amazon.ergo-1.0")) is False


def test_bedrock_web_fetch_summarizer_keeps_the_inference_profile_prefix():
    from strands_harness.models import _bedrock_web_fetch_model

    assert _bedrock_web_fetch_model("us.openai.gpt-6-astra") == "us.openai.gpt-5.6-luna"
    assert _bedrock_web_fetch_model("global.openai.gpt-5.6-sol") == "global.openai.gpt-5.6-luna"
    assert _bedrock_web_fetch_model("openai.gpt-5.6-sol") == "openai.gpt-5.6-luna"
    assert _bedrock_web_fetch_model("us.anthropic.claude-opus-4-8") == (
        "global.anthropic.claude-haiku-4-5-20251001-v1:0"
    )
    assert _bedrock_web_fetch_model("meta.llama3") is None
    assert _bedrock_web_fetch_model("google.gemma-3-27b-it") is None


def test_bedrock_web_fetch_summarizer_maps_known_families_to_small_regionals():
    from strands_harness.models import _bedrock_web_fetch_model

    assert _bedrock_web_fetch_model("amazon.nova-2-lite-v1:0") == "amazon.nova-lite-v1:0"
    assert _bedrock_web_fetch_model("us.amazon.nova-pro-v1:0") == "amazon.nova-lite-v1:0"
    assert _bedrock_web_fetch_model("mistral.mistral-large-2407-v1:0") == "mistral.mistral-small-2402-v1:0"


def test_supports_media_reads_a_bedrock_instance_model_id():
    from strands.models import BedrockModel

    assert _supports_media(BedrockModel(model_id="global.anthropic.claude-opus-4-8")) is True
    assert _supports_media(BedrockModel(model_id="us.openai.gpt-6-astra")) is False


def test_supports_media_requires_every_router_candidate_to_support_it():
    from strands.models import BedrockModel, ModelRouter

    capable = ModelRouter([BedrockModel(model_id="global.anthropic.claude-opus-4-8")])
    assert _supports_media(capable) is True

    mixed = ModelRouter(
        [
            BedrockModel(model_id="global.anthropic.claude-opus-4-8"),
            BedrockModel(model_id="us.openai.gpt-6-astra"),
        ]
    )
    assert _supports_media(mixed) is False


# https://github.com/strands-agents/harness-sdk/issues/5556
def test_supports_media_is_false_for_grok_on_bedrock_converse():
    assert _supports_media("xai.grok-4.7") is False
    assert _supports_media("bedrock/global.xai.grok-4.7") is False
    assert _supports_media("bedrock/us.xai.grok-4.6") is False
    assert _supports_media("bedrock-mantle/xai.grok-4.3") is True

    grok = BedrockModel(model_id="us.xai.grok-4.7")
    claude = BedrockModel(model_id="global.anthropic.claude-opus-4-8")
    assert _supports_media(grok) is False
    assert _supports_media(ModelRouter([claude, grok])) is False


@pytest.mark.parametrize(
    "model_id",
    [
        "gpt-4o",
        "gpt-4o-mini",
        "gpt-4o-mini-2024-07-18",
        "gpt-4.1",
        "gpt-4.1-mini",
        "gpt-4.1-nano",
        "gpt-4.5-preview",
        "gpt-4-turbo",
        "gpt-4",
        "gpt-3.5-turbo",
        "chatgpt-4o-latest",
        "chat-latest",
        "gpt-5-chat-latest",
        "gpt-5.2-chat-latest",
        "o1-mini",
        "o1-mini-2024-09-12",
        "o1-preview",
        "o1-preview-2024-09-12",
    ],
)
def test_openai_non_reasoning_models_omit_reasoning_params(model_id):
    # https://github.com/strands-agents/harness-sdk/issues/6522
    spec = f"openai/{model_id}"
    assert supports_thinking(spec) is False
    for effort in ("auto", "off"):
        assert "params" not in resolve(spec, effort=effort).config
    with pytest.raises(ValueError, match="supports no reasoning levels"):
        resolve(spec, effort="high")


def test_openai_non_reasoning_model_preserves_web_search_without_reasoning():
    # https://github.com/strands-agents/harness-sdk/issues/6522
    model = resolve("openai/gpt-4o", web_search=True)
    assert model.config["params"] == {"tools": [{"type": "web_search"}]}


@pytest.mark.parametrize(
    ("model_id", "accepted", "rejected"),
    [
        (
            "o1",
            [("auto", "high"), ("low", "low"), ("medium", "medium"), ("high", "high"), ("off", None)],
            ["minimal", "xhigh", "max"],
        ),
        ("o3", [("auto", "high"), ("low", "low"), ("high", "high"), ("off", None)], ["minimal", "xhigh", "max"]),
        (
            "o3-2025-04-16",
            [("auto", "high"), ("low", "low"), ("high", "high"), ("off", None)],
            ["minimal", "xhigh", "max"],
        ),
        ("o3-mini", [("auto", "high"), ("medium", "medium"), ("off", None)], ["minimal", "xhigh", "max"]),
        ("o3-pro", [("auto", "high"), ("medium", "medium"), ("off", None)], ["minimal", "xhigh", "max"]),
        ("o4-mini", [("auto", "high"), ("low", "low"), ("off", None)], ["minimal", "xhigh", "max"]),
        (
            "codex-mini-latest",
            [("auto", "high"), ("low", "low"), ("high", "high"), ("off", None)],
            ["minimal", "xhigh", "max"],
        ),
        (
            "gpt-oss-120b",
            [("auto", "medium"), ("low", "low"), ("high", "high"), ("off", None)],
            ["minimal", "xhigh", "max"],
        ),
        ("gpt-5", [("auto", "medium"), ("minimal", "minimal"), ("high", "high"), ("off", None)], ["xhigh", "max"]),
        (
            "gpt-5-mini",
            [("auto", "high"), ("minimal", "minimal"), ("high", "high"), ("off", None)],
            ["xhigh", "max"],
        ),
        (
            "gpt-5-pro",
            [("auto", "high"), ("high", "high"), ("off", None)],
            ["minimal", "low", "medium", "xhigh", "max"],
        ),
        (
            "gpt-5-codex",
            [("auto", "high"), ("low", "low"), ("high", "high"), ("off", None)],
            ["minimal", "xhigh", "max"],
        ),
        (
            "gpt-5.1",
            [("auto", "medium"), ("low", "low"), ("high", "high"), ("off", "none")],
            ["minimal", "xhigh", "max"],
        ),
        (
            "gpt-5.1-codex",
            [("auto", "high"), ("low", "low"), ("high", "high"), ("off", None)],
            ["minimal", "xhigh", "max"],
        ),
        (
            "gpt-5.1-codex-mini",
            [("auto", "high"), ("low", "low"), ("high", "high"), ("off", None)],
            ["minimal", "xhigh", "max"],
        ),
        (
            "gpt-5.1-codex-max",
            [("auto", "high"), ("low", "low"), ("xhigh", "xhigh"), ("off", None)],
            ["minimal", "max"],
        ),
        ("gpt-5.2", [("auto", "medium"), ("xhigh", "xhigh"), ("off", "none")], ["minimal", "max"]),
        (
            "gpt-5.2-pro",
            [("auto", "high"), ("medium", "medium"), ("xhigh", "xhigh"), ("off", None)],
            ["minimal", "low", "max"],
        ),
        ("gpt-5.2-codex", [("auto", "high"), ("low", "low"), ("xhigh", "xhigh"), ("off", None)], ["minimal", "max"]),
        ("gpt-5.3-codex", [("auto", "high"), ("low", "low"), ("xhigh", "xhigh"), ("off", None)], ["minimal", "max"]),
        ("gpt-5.4", [("auto", "medium"), ("xhigh", "xhigh"), ("off", "none")], ["minimal", "max"]),
        ("gpt-5.4-2026-03-05", [("auto", "medium"), ("xhigh", "xhigh"), ("off", "none")], ["minimal", "max"]),
        (
            "gpt-5.4-pro",
            [("auto", "high"), ("medium", "medium"), ("xhigh", "xhigh"), ("off", None)],
            ["minimal", "low", "max"],
        ),
        ("gpt-5.5", [("auto", "medium"), ("xhigh", "xhigh"), ("off", "none")], ["minimal", "max"]),
        (
            "gpt-5.5-pro",
            [("auto", "high"), ("medium", "medium"), ("xhigh", "xhigh"), ("off", None)],
            ["minimal", "low", "max"],
        ),
        (
            "gpt-6-astra",
            [("auto", "low"), ("low", "low"), ("xhigh", "xhigh"), ("max", "max"), ("off", None)],
            ["minimal"],
        ),
        (
            "gpt-6.1-sol",
            [("auto", "low"), ("low", "low"), ("xhigh", "xhigh"), ("max", "max"), ("off", None)],
            ["minimal"],
        ),
        (
            "gpt-6.2-astra",
            [("auto", "low"), ("low", "low"), ("xhigh", "xhigh"), ("max", "max"), ("off", None)],
            ["minimal"],
        ),
        (
            "gpt-6.2-sol",
            [("auto", "low"), ("low", "low"), ("xhigh", "xhigh"), ("max", "max"), ("off", None)],
            ["minimal"],
        ),
        # Token-boundary checks: gpt-4.10/gpt-5.10 must not match gpt-4.1/gpt-5.1 prefixes.
        ("gpt-4.10", [("auto", "high"), ("minimal", "minimal"), ("xhigh", "xhigh"), ("off", "none")], ["max"]),
        ("gpt-5.10", [("auto", "high"), ("minimal", "minimal"), ("xhigh", "xhigh"), ("off", "none")], ["max"]),
        # Unmatched shared codenames fail open to full _OPENAI_LEVELS.
        ("gpt-5.6-sol", [("auto", "low"), ("minimal", "minimal"), ("xhigh", "xhigh"), ("off", "none")], ["max"]),
        ("gpt-6-sol", [("auto", "medium"), ("minimal", "minimal"), ("xhigh", "xhigh"), ("off", "none")], ["max"]),
        ("gpt-6-luna", [("auto", "medium"), ("minimal", "minimal"), ("xhigh", "xhigh"), ("off", "none")], ["max"]),
        ("gpt-6.1-terra", [("auto", "low"), ("minimal", "minimal"), ("xhigh", "xhigh"), ("off", "none")], ["max"]),
        ("gpt-6-cyber", [("auto", "high"), ("minimal", "minimal"), ("xhigh", "xhigh"), ("off", "none")], ["max"]),
    ],
)
def test_openai_effort_validation_matches_model_capabilities(model_id, accepted, rejected):
    # https://github.com/strands-agents/harness-sdk/issues/6522
    spec = f"openai/{model_id}"
    assert supports_thinking(spec) is True
    for effort, expected in accepted:
        config = resolve(spec, effort=effort).config
        if expected is None:
            assert "params" not in config
        else:
            assert config["params"]["reasoning"] == {"effort": expected}
    for effort in rejected:
        with pytest.raises(ValueError, match=f"not supported by model {model_id}"):
            resolve(spec, effort=effort)
