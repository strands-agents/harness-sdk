"""Model resolution from ``provider/name`` strings, with per-provider reasoning config.

Consumers pass a ready ``Model`` instance, a ``"provider/name"`` string, a bare Bedrock model
id, or ``None`` for the harness default. Every provider uses its real model ids directly. The
``effort`` level is mapped to each provider's own request fields here, so the caller sets one
value regardless of provider.

Prompt caching is requested via ``caching`` and reaches the provider one of two ways: the harness
passes an SDK cache config to Bedrock and Anthropic direct (cache points plus cached tool
definitions) and to OpenAI and bedrock-mantle (a per-session cache key, plus cache points on
models that take them), while Gemini and litellm cache automatically server-side (Gemini on models
2.5 and newer; litellm through its OpenAI-compatible backend). Only a pre-built ``Model`` or
``ModelRouter`` instance can't be honored (its provider is unknown), so a warning is logged.
"""

from __future__ import annotations

import json
import logging
import os
import re
import sys
from collections.abc import Callable
from importlib import resources
from typing import Any, Literal, NamedTuple

from strands.models import BedrockModel, Model, ModelRouter

from strands_harness import defaults
from strands_harness.types.agent import Effort

logger = logging.getLogger(__name__)

_ANTHROPIC_MAX_TOKENS = 32_000
# Claude calls the search directly (not from code execution), so results come back as citations
# and the tool works on every Claude model, not only those with programmatic tool calling. The
# type is a dated version; the current ones are listed at
# https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool
_ANTHROPIC_WEB_SEARCH = {"type": "web_search_20260318", "name": "web_search", "allowed_callers": ["direct"]}


_VERSION_SUFFIX = re.compile(r"-(?:v\d+(?::\d+)?|\d+:\d+)$")
_DATE_SUFFIX = re.compile(r"[-@](?:\d{8}|\d{4}-\d{2}-\d{2})$")
# The shared model info (``shared/model-info.json``); hatch_build.py copies it into the package.
_MODELS: dict[str, dict[str, Any]] = json.loads(
    resources.files("strands_harness").joinpath("model_info.json").read_text(encoding="utf-8")
)["models"]


def _lookup_model(model_id: str) -> dict[str, Any]:
    """The model's entry, matched by the SDK's rule (version suffix, date, leading segments); empty when unknown."""
    candidate = model_id
    while True:
        unversioned = _VERSION_SUFFIX.sub("", candidate)
        for key in (candidate, unversioned, _DATE_SUFFIX.sub("", unversioned)):
            if key in _MODELS:
                return _MODELS[key]
        dot_index = candidate.find(".")
        if dot_index == -1:
            return {}
        candidate = candidate[dot_index + 1 :]


def _claude_max_tokens(model_id: str) -> int:
    return _lookup_model(model_id).get("limits", {}).get("maxOutputTokens") or _ANTHROPIC_MAX_TOKENS


# Small, fast model per provider for the web_fetch summarizer. Keyed by the main agent's provider
# so the summarizer shares its credentials. Kept byte-identical with ``_WEB_FETCH_MODELS`` in the
# TypeScript ``models.ts``.
_WEB_FETCH_MODELS = {
    "bedrock": "global.anthropic.claude-haiku-4-5-20251001-v1:0",
    "bedrock-mantle": "openai.gpt-5.6-luna",
    "anthropic": "claude-haiku-4-5-20251001",
    "openai": "gpt-5.6-luna",
    "google": "gemini-3.5-flash",
}

# Cross-region inference profile prefixes stripped from a Bedrock model id before matching its
# provider family. Kept byte-identical with ``models.ts``.
# Providers whose endpoint can be repointed by an env var. A non-default endpoint publishes its
# own model list, so the vended small summarizer is not guaranteed to exist on it.
_CUSTOM_ENDPOINT_VARS = {"anthropic": "ANTHROPIC_BASE_URL", "openai": "OPENAI_BASE_URL"}

_BEDROCK_REGION_PREFIXES = ("global.", "apac.", "us.", "eu.", "au.", "jp.")
_BEDROCK_GPT_PREFIXES = ("openai.gpt-5.", "openai.gpt-daybreak-", "openai.gpt-6-", "openai.gpt-6.")
_BEDROCK_TEXT_ONLY_FAMILIES = ("openai.", "amazon.ergo-", "xai.grok-")

# Small regional summarizer per Bedrock model family, keyed by family prefix. These ids are served
# regionally, so unlike the OpenAI-on-Bedrock case no inference-profile prefix is carried over.
_BEDROCK_WEB_FETCH_FAMILY_MODELS = {
    "amazon.": "amazon.nova-lite-v1:0",
    "mistral.": "mistral.mistral-small-2402-v1:0",
}


# Reasoning levels each provider's API accepts. The harness validates against the resolved
# provider's set so an unsupported level fails here rather than as a request error.
_ANTHROPIC_LEVELS = ("low", "medium", "high", "xhigh", "max")
_OPENAI_LEVELS = ("minimal", "low", "medium", "high", "xhigh", "none")
_OPENAI_NO_MINIMAL_LEVELS = ("none", "low", "medium", "high", "xhigh")
_OPENAI_LOW_TO_XHIGH_LEVELS = ("low", "medium", "high", "xhigh")
_OPENAI_MEDIUM_TO_XHIGH_LEVELS = ("medium", "high", "xhigh")
_OPENAI_HIGH_ONLY_LEVELS = ("high",)
_OPENAI_GPT5_LEVELS = ("minimal", "low", "medium", "high")
_OPENAI_GPT5_1_LEVELS = ("none", "low", "medium", "high")
_OPENAI_REASONING_BASIC_LEVELS = ("low", "medium", "high")
_OPENAI_NON_REASONING_PREFIXES = (
    "gpt-4o",
    "gpt-4.1",
    "gpt-4.5",
    "gpt-4",
    "gpt-3.5",
    "chatgpt",
    "o1-mini",
    "o1-preview",
)
# Ordered from specialized variants (-pro, -codex) to broader version families.
_OPENAI_LEVEL_RULES = (
    (("gpt-5-pro",), _OPENAI_HIGH_ONLY_LEVELS),
    (("gpt-5.2-pro", "gpt-5.4-pro", "gpt-5.5-pro"), _OPENAI_MEDIUM_TO_XHIGH_LEVELS),
    (
        (
            "gpt-5.1-codex-max",
            "gpt-5.2-codex",
            "gpt-5.3-codex",
        ),
        _OPENAI_LOW_TO_XHIGH_LEVELS,
    ),
    (
        ("gpt-5-codex", "gpt-5.1-codex", "o1", "o3", "o4", "codex-mini", "gpt-oss"),
        _OPENAI_REASONING_BASIC_LEVELS,
    ),
    (("gpt-5.2", "gpt-5.4", "gpt-5.5"), _OPENAI_NO_MINIMAL_LEVELS),
    (("gpt-5.1",), _OPENAI_GPT5_1_LEVELS),
    (("gpt-5",), _OPENAI_GPT5_LEVELS),
)
_BEDROCK_GPT_LEVELS = ("none", "low", "medium", "high", "xhigh", "max")
# Converse rejects max on GPT-5.4/5.5 and none on GPT-6 Astra/6.1 Sol.
_BEDROCK_GPT_NO_MAX_LEVELS = ("none", "low", "medium", "high", "xhigh")
_BEDROCK_GPT_NO_NONE_LEVELS = ("low", "medium", "high", "xhigh", "max")
_BEDROCK_GPT_OSS_LEVELS = ("low", "medium", "high")
_BEDROCK_QWEN_LEVELS = ("none", "minimal", "low", "medium", "high", "xhigh", "max")
_BEDROCK_XAI_LEVELS = ("low", "medium", "high", "xhigh")
_BEDROCK_NOVA_LEVELS = ("low", "medium", "high")
_BEDROCK_ERGO_LEVELS = ("low", "medium", "high", "xhigh", "max")
_GOOGLE_LEVELS = ("low", "medium", "high")
_GOOGLE_MINIMAL_LEVELS = ("minimal", "low", "medium", "high")
_GOOGLE_XHIGH_LEVELS = ("low", "medium", "high", "xhigh")
# Per-model levels: https://ai.google.dev/gemini-api/docs/thinking#controlling-thinking for Gemini;
# Gemma 4 on Mantle only reasons at ``high``.
# GPT-6 Astra / 6.1 Sol / 6.2 (including healthcare) on OpenAI only accept
# low/medium/high/xhigh/max; they reject none/minimal.
_OPENAI_GPT6_LEVELS = ("low", "medium", "high", "xhigh", "max")
_MODEL_LEVELS = {
    "google": (
        ("gemini-4-neon", _GOOGLE_XHIGH_LEVELS),
        ("gemini-4-hydrogen", _GOOGLE_XHIGH_LEVELS),
        ("gemini-3.1-flash-lite-image", ("minimal", "high")),
        ("gemini-3.6-flash", _GOOGLE_MINIMAL_LEVELS),
        ("gemini-3.5-flash", _GOOGLE_MINIMAL_LEVELS),
        ("gemini-3-flash-preview", _GOOGLE_MINIMAL_LEVELS),
        ("gemini-robotics-er-2-preview", _GOOGLE_MINIMAL_LEVELS),
    ),
    "openai": (
        ("gpt-6-astra", _OPENAI_GPT6_LEVELS),
        ("gpt-6.1-sol", _OPENAI_GPT6_LEVELS),
        ("gpt-6.2-", _OPENAI_GPT6_LEVELS),
        ("gpt-6.3-astra", _OPENAI_GPT6_LEVELS),
    ),
    "bedrock-mantle": (("google.gemma-4-", ("none", "high")),),
}

_ADAPTIVE_THINKING_SINCE = {"opus": (4, 6), "sonnet": (4, 6), "haiku": (5, 5)}
_EXTENDED_THINKING_SINCE = {"opus": (4, 5), "sonnet": (4, 5), "haiku": (4, 5)}
_CLAUDE_ID = re.compile(
    r"claude-(?:(\d{1,2})(?:[-.](\d{1,2}))?-)?(opus|sonnet|haiku|fable|mythos)"
    r"(?:[-.](\d{1,2}))?(?:[-.](\d{1,2}))?(?!\d)"
)
_EXTENDED_THINKING_BUDGETS = {"low": 2_048, "medium": 8_192, "high": 16_384, "xhigh": 32_768, "max": 49_152}


def _claude_thinking_mode(model_id: str) -> str | None:
    match = _CLAUDE_ID.search(model_id)
    if match is None:
        return "adaptive"
    lead_major, lead_minor, family, major, minor = match.groups()
    if major is None and lead_major is None:
        takes_adaptive = family not in _EXTENDED_THINKING_SINCE or family in _ADAPTIVE_THINKING_SINCE
        return "adaptive" if takes_adaptive else "extended"
    version = (int(major), int(minor or 0)) if major is not None else (int(lead_major), int(lead_minor or 0))
    if family not in _EXTENDED_THINKING_SINCE:
        return "adaptive"
    if version >= _ADAPTIVE_THINKING_SINCE.get(family, (99, 99)):
        return "adaptive"
    return "extended" if version >= _EXTENDED_THINKING_SINCE[family] else None


def _claude_thinking(effort: str) -> dict:
    return {
        "thinking": {"type": "adaptive", "display": "summarized"},
        "output_config": {"effort": effort},
    }


def _claude_extended_thinking(effort: str, max_tokens: int) -> dict:
    return {"thinking": {"type": "enabled", "budget_tokens": min(_EXTENDED_THINKING_BUDGETS[effort], max_tokens - 1)}}


def _claude_thinking_block(model_id: str, effort: str, max_tokens: int) -> dict:
    if _claude_thinking_mode(model_id) == "extended":
        return _claude_extended_thinking(effort, max_tokens)
    return _claude_thinking(effort)


def _bedrock_family(model_id: str) -> str:
    prefix = next((prefix for prefix in _BEDROCK_REGION_PREFIXES if model_id.startswith(prefix)), "")
    return model_id[len(prefix) :]


def _bedrock_levels(model_id: str) -> tuple[str, ...]:
    family = _bedrock_family(model_id)
    if family.startswith("anthropic."):
        return _ANTHROPIC_LEVELS if _claude_thinking_mode(family) is not None else ()
    if family.startswith("amazon.nova-2"):
        return _BEDROCK_NOVA_LEVELS
    if family.startswith("amazon.ergo-"):
        return _BEDROCK_ERGO_LEVELS
    if family.startswith(("openai.gpt-5.4", "openai.gpt-5.5")):
        return _BEDROCK_GPT_NO_MAX_LEVELS
    if family.startswith(("openai.gpt-6-astra", "openai.gpt-6.1-sol", "openai.gpt-6.2-astra", "openai.gpt-6.2-sol")):
        return _BEDROCK_GPT_NO_NONE_LEVELS
    if family.startswith(_BEDROCK_GPT_PREFIXES):
        return _BEDROCK_GPT_LEVELS
    if family.startswith("openai.gpt-oss-"):
        return _BEDROCK_GPT_OSS_LEVELS
    if family.startswith("qwen."):
        return _BEDROCK_QWEN_LEVELS
    if family.startswith("xai."):
        return _BEDROCK_XAI_LEVELS
    return ()


def _bedrock_effort(model_id: str, effort: Effort, recommended: str | None) -> str | None:
    levels = _bedrock_levels(model_id)
    if levels:
        return _effort(effort, _default_effort(model_id, levels, recommended), levels, f"Bedrock model {model_id}")
    _check_effort(effort)
    if effort in ("auto", "off"):
        return None
    raise ValueError(f"Effort {effort!r} is not supported by Bedrock model {model_id}. Pass 'auto' or 'off'.")


def _bedrock_thinking(model_id: str, effort: str | None) -> dict | None:
    if effort is None:
        return None
    family = _bedrock_family(model_id)
    if family.startswith("anthropic."):
        return _claude_thinking_block(family, effort, _claude_max_tokens(model_id))
    if family.startswith("amazon.nova-2"):
        return {"reasoningConfig": {"type": "enabled", "maxReasoningEffort": effort}}
    if family.startswith("amazon.ergo-"):
        return {"reasoning": {"effort": effort}}
    if family.startswith(_BEDROCK_GPT_PREFIXES):
        return {"reasoning": {"effort": effort}}
    if family.startswith("openai.gpt-oss-"):
        return {"reasoning_effort": effort}
    if family.startswith("qwen."):
        return {"reasoning_effort": effort}
    if family.startswith("xai."):
        return {"reasoning_effort": effort}
    return None


def _bedrock(model_id: str, effort: str | None, web_search: bool, caching: bool) -> Model:
    if _bedrock_family(model_id).startswith("anthropic.claude-"):
        return _bedrock_claude(model_id, effort, caching)
    from strands.models import BedrockModel, CacheConfig

    thinking = _bedrock_thinking(model_id, effort)
    extra: dict[str, Any] = {} if thinking is None else {"additional_request_fields": thinking}
    if caching:
        # The SDK injects cache points on models that take them (a no-op for others).
        # Tools are stable across turns, so cache them too.
        extra["cache_config"] = CacheConfig(strategy="auto", tools_ttl=True)
    return BedrockModel(model_id=model_id, **extra)


def _bedrock_claude(model_id: str, effort: str | None, caching: bool) -> Model:
    import anthropic
    import boto3
    from strands.models.bedrock import DEFAULT_BEDROCK_REGION

    # Same resolution as BedrockModel, so Claude and the other Bedrock families share a region.
    region = boto3.Session().region_name or os.environ.get("AWS_REGION") or DEFAULT_BEDROCK_REGION
    from strands.models.anthropic import AnthropicModel

    # Anthropic's client reads ANTHROPIC_BEDROCK_BASE_URL but not the AWS endpoint overrides BedrockModel honors.
    endpoint = None if os.environ.get("ANTHROPIC_BEDROCK_BASE_URL") else _aws_endpoint_url()
    client = anthropic.AsyncAnthropicBedrock(aws_region=region, **({"base_url": endpoint} if endpoint else {}))
    return AnthropicModel(client=client, **_anthropic_config(model_id, effort, False, caching))


def _aws_endpoint_url() -> str | None:
    return os.environ.get("AWS_ENDPOINT_URL_BEDROCK_RUNTIME") or os.environ.get("AWS_ENDPOINT_URL")


def _anthropic(model_id: str, effort: str | None, web_search: bool, caching: bool) -> Model:
    from strands.models.anthropic import AnthropicModel

    return AnthropicModel(**_anthropic_config(model_id, effort, web_search, caching))


def _anthropic_config(model_id: str, effort: str | None, web_search: bool, caching: bool) -> dict[str, Any]:
    from strands.models import CacheConfig

    max_tokens = _claude_max_tokens(model_id)
    config: dict[str, Any] = {"model_id": model_id, "max_tokens": max_tokens}
    if effort is not None:
        config["params"] = _claude_thinking_block(model_id, effort, max_tokens)
    if web_search:
        config["anthropic_tools"] = [_ANTHROPIC_WEB_SEARCH]
    if caching:
        # Caches the tool definitions plus a cache point on the last user message; the system
        # prompt is cached automatically.
        config["cache_config"] = CacheConfig(strategy="auto", tools_ttl=True)
    return config


def _openai(model_id: str, effort: str | None, web_search: bool, caching: bool) -> Model:
    from strands.models import CacheConfig
    from strands.models.openai_responses import OpenAIResponsesModel

    params: dict[str, Any] = {}
    if effort is not None:
        params["reasoning"] = {"effort": effort}
    # The Responses API merges built-in tools carried in ``params`` with the agent's function tools.
    if web_search:
        params["tools"] = [{"type": "web_search"}]
    # The SDK derives a per-session ``prompt_cache_key`` from the cache config and, on models whose
    # model info takes cache points (GPT-5.6 and later), places them on durable content so per-turn
    # reminders stay out of the cached prefix.
    return OpenAIResponsesModel(
        model_id=model_id,
        **({"cache_config": CacheConfig(strategy="auto")} if caching else {}),
        **({"params": params} if params else {}),
    )


def _bedrock_mantle(model_id: str, effort: str | None, web_search: bool, caching: bool) -> Model:
    from strands.models import CacheConfig
    from strands.models.openai_responses import BedrockMantleConfig, OpenAIResponsesModel

    params: dict[str, Any] = {} if effort is None else {"reasoning": {"effort": effort}}
    if web_search:
        params["tools"] = [{"type": "web_search", "external_web_access": True}]
    # Same cache config as ``_openai``: without explicit cache points, Mantle reads little or nothing
    # from cache across the turns of a conversation.
    return OpenAIResponsesModel(
        model_id=model_id,
        bedrock_mantle_config=BedrockMantleConfig(),
        **({"cache_config": CacheConfig(strategy="auto")} if caching else {}),
        **({"params": params} if params else {}),
    )


def _gemini(model_id: str, effort: str | None, web_search: bool, caching: bool) -> Model:
    # ``caching`` is unused: Gemini caches implicitly server-side (models 2.5 and newer).
    from google.genai import types as genai_types
    from strands.models.gemini import GeminiModel

    extra: dict[str, Any] = {}
    if effort is not None:
        extra["params"] = {"thinking_config": {"thinking_level": effort}}
    # ``gemini_tools`` is appended alongside function declarations, so search coexists with tools.
    if web_search:
        extra["gemini_tools"] = [genai_types.Tool(google_search=genai_types.GoogleSearch())]
    return GeminiModel(model_id=model_id, **extra)


def _ollama(model_id: str, effort: str | None, web_search: bool, caching: bool) -> Model:
    from strands.models.ollama import OllamaModel

    # OLLAMA_API_KEY mirrors the TS builder, which sends it as a bearer token (for proxied hosts).
    api_key = os.environ.get("OLLAMA_API_KEY")
    client_args = {"headers": {"Authorization": f"Bearer {api_key}"}} if api_key else None
    return OllamaModel(
        host=os.environ.get("OLLAMA_HOST", "http://127.0.0.1:11434"),
        ollama_client_args=client_args,
        model_id=model_id,
    )


def _litellm(model_id: str, effort: str | None, web_search: bool, caching: bool) -> Model:
    # ``caching`` is unused: LiteLLM caches server-side via its OpenAI-compatible backend.
    from strands.models.litellm import LiteLLMModel

    api_key = os.environ.get("LITELLM_API_KEY")
    api_base = os.environ.get("LITELLM_BASE_URL")
    client_args = {
        **({"api_key": api_key} if api_key else {}),
        **({"api_base": api_base} if api_base else {}),
    }
    return LiteLLMModel(client_args=client_args, model_id=model_id)


class Provider(NamedTuple):
    """How one model provider is built and what reasoning/search/caching it supports.

    ``web_search`` is enabled through model config on the providers whose SDK exposes a
    non-clobbering seam for it (OpenAI Responses ``params.tools`` for OpenAI and bedrock-mantle,
    Gemini ``gemini_tools``, Anthropic-direct ``anthropic_tools``); ``_has_web_search`` narrows
    bedrock-mantle to its GPT-5, GPT-6, and Daybreak models. Bedrock has none (Converse has no
    mechanism, and Anthropic's web search tool isn't served on Bedrock), so every other Bedrock API
    gets AgentCore web search as a harness tool instead (``_web_search_kind``).

    ``caching`` marks providers where prompt caching is in effect when requested, whether or not
    the harness configures anything: Bedrock, Anthropic direct, OpenAI, and bedrock-mantle (the harness
    passes an SDK cache config) plus Gemini and litellm (automatic server-side). Only a pre-built
    ``Model`` instance can't be honored (its provider is unknown), so the factory warns there.
    """

    build: Callable[[str, str | None, bool, bool], Model]
    recommended_thinking: str | None
    thinking_levels: tuple[str, ...]
    web_search: bool
    caching: bool


_PROVIDERS = {
    "bedrock": Provider(_bedrock, "high", _ANTHROPIC_LEVELS, web_search=False, caching=True),
    "bedrock-mantle": Provider(_bedrock_mantle, "high", _OPENAI_LEVELS, web_search=True, caching=True),
    "anthropic": Provider(_anthropic, "high", _ANTHROPIC_LEVELS, web_search=True, caching=True),
    "openai": Provider(_openai, "high", _OPENAI_LEVELS, web_search=True, caching=True),
    "google": Provider(_gemini, "high", _GOOGLE_LEVELS, web_search=True, caching=True),
    "ollama": Provider(_ollama, None, (), web_search=False, caching=False),
    "litellm": Provider(_litellm, None, (), web_search=False, caching=True),
}


EFFORT_LEVELS: tuple[Effort, ...] = ("auto", "off", "minimal", "low", "medium", "high", "xhigh", "max")


def _check_effort(effort: object) -> None:
    if effort in EFFORT_LEVELS:
        return
    raise ValueError(f"Unknown effort {effort!r}. Choose one of: {', '.join(EFFORT_LEVELS)}.")


def _matches_openai_prefix(model_id: str, prefixes: tuple[str, ...]) -> bool:
    return any(model_id == prefix or model_id.startswith(f"{prefix}-") for prefix in prefixes)


def _openai_levels(model_id: str) -> tuple[str, ...]:
    if (
        model_id == "chat-latest"
        or "-chat-latest" in model_id
        or _matches_openai_prefix(model_id, _OPENAI_NON_REASONING_PREFIXES)
    ):
        return ()
    # Upstream per-model rows (GPT-6 Astra/Sol: low..max, no none/minimal) win over the
    # broader family rules below.
    for prefix, levels in _MODEL_LEVELS.get("openai", ()):
        if model_id.startswith(prefix):
            return levels
    for prefixes, levels in _OPENAI_LEVEL_RULES:
        if _matches_openai_prefix(model_id, prefixes):
            return levels
    # Unmatched OpenAI/shared codenames (e.g. gpt-5.6*, gpt-6-sol, gpt-6-luna,
    # gpt-6.1-terra, gpt-6-cyber) fail open to full _OPENAI_LEVELS, matching Bedrock's
    # unrestricted GPT defaults and CLI setup-policy tests (only astra/6.1-sol/6.2-* drop none/minimal).
    return _OPENAI_LEVELS


def _model_levels(provider_name: str, model_id: str, default: tuple[str, ...]) -> tuple[str, ...]:
    if provider_name == "openai":
        return _openai_levels(model_id)
    rows = _MODEL_LEVELS.get(provider_name, ())
    return next((levels for prefix, levels in rows if model_id.startswith(prefix)), default)


def _default_effort(model_id: str, levels: tuple[str, ...], recommended: str | None) -> str | None:
    """The level ``"auto"`` resolves to: the vendor's default for the model from the shared model info
    (what Claude Code, Codex, or Gemini CLI run it at), else the provider's ``recommended`` level."""
    if not levels:
        return None
    vendor_default = _lookup_model(model_id).get("capabilities", {}).get("defaultEffort")
    if vendor_default in levels:
        return vendor_default
    return recommended if recommended in levels else None


def _effort(
    effort: Effort,
    recommended: str | None,
    levels: tuple[str, ...],
    subject: str,
) -> str | None:
    """Map ``effort`` onto the provider's ``levels``; ``"off"`` is ``None`` where the provider has no ``none``."""
    _check_effort(effort)
    if effort == "off":
        return "none" if "none" in levels else None
    if effort == "auto":
        return recommended
    if effort in levels:
        return effort
    supported = [level for level in levels if level != "none"]
    detail = (
        f"Supported levels: {', '.join(supported)} (or 'auto', 'off')."
        if supported
        else "It supports no reasoning levels; pass 'auto' or 'off'."
    )
    raise ValueError(f"Effort {effort!r} is not supported by {subject}. {detail}")


def _split_provider(model: str) -> tuple[str, str]:
    """Split a ``"provider/name"`` string (or a bare Bedrock id) into ``(provider, name)``."""
    provider_name, sep, name = model.partition("/")
    if not sep:
        return "bedrock", model
    return provider_name, name


def _require_or_warn(explicit: bool, error: str, warning: str) -> None:
    """Raise ``error`` when a feature was requested explicitly but can't be honored; otherwise
    (the feature is on only by default) log ``warning`` and let the caller build without it."""
    if explicit:
        raise ValueError(error)
    logger.warning(warning)


def _has_web_search(provider_name: str, name: str) -> bool:
    provider = _PROVIDERS.get(provider_name)
    if provider is None or not provider.web_search:
        return False
    # Only Mantle's GPT-5, GPT-6, and Daybreak models serve Bedrock Web Search; others reject the tool (HTTP 400).
    return provider_name != "bedrock-mantle" or name.startswith(_BEDROCK_GPT_PREFIXES)


def _anthropic_bedrock_client(model: Model) -> Any:
    """The client of an ``AnthropicModel`` on Anthropic's Bedrock (InvokeModel) or Mantle client, else ``None``."""
    anthropic_model = sys.modules.get("strands.models.anthropic")  # loaded whenever such an instance exists
    if anthropic_model is None or not isinstance(model, anthropic_model.AnthropicModel):
        return None
    import anthropic

    bedrock_clients = tuple(
        c for c in (getattr(anthropic, n, None) for n in ("AsyncAnthropicBedrock", "AsyncAnthropicBedrockMantle")) if c
    )
    return model.client if isinstance(model.client, bedrock_clients) else None


def _on_bedrock(model: Model | ModelRouter) -> bool:
    """Whether a model instance calls Amazon Bedrock: ``BedrockModel`` (Converse), an ``AnthropicModel`` on a
    Bedrock or Mantle client, an OpenAI model with ``bedrock_mantle_config``, or a router of only those."""
    if isinstance(model, ModelRouter):
        return all(_on_bedrock(c.model) for c in model.candidates)
    return (
        isinstance(model, BedrockModel)
        or _anthropic_bedrock_client(model) is not None
        or getattr(model, "_bedrock_mantle_config", None) is not None
    )


def _web_search_kind(model: Model | ModelRouter | str | None) -> Literal["native", "agentcore"] | None:
    """How ``web_search`` is served for ``model`` without the Exa opt-in: the provider's native
    search, else AgentCore web search on any Bedrock API (a harness tool), else ``None``.

    Bedrock means ``bedrock/...`` and ``bedrock-mantle/...`` strings (Mantle's GPT models have native
    search instead) and instances that call Bedrock: ``BedrockModel``, an ``AnthropicModel`` on a
    Bedrock or Mantle client, an OpenAI model with ``bedrock_mantle_config``, or a router of only
    those. Any other instance has an unknown provider, so it gets ``None``.
    """
    if isinstance(model, (Model, ModelRouter)):
        return "agentcore" if _on_bedrock(model) else None
    provider_name, name = _split_provider(model or defaults.DEFAULT_MODEL)
    if _has_web_search(provider_name, name):
        return "native"
    return "agentcore" if provider_name in ("bedrock", "bedrock-mantle") else None


def supports_web_search(model: Model | ModelRouter | str | None) -> bool:
    """Whether ``web_search`` works for ``model`` without the Exa opt-in.

    True where the provider has native web search, and on every Bedrock API, where AgentCore web
    search serves it as the harness's native search. Any other instance has an unknown provider, so this is
    ``False``. ``None`` resolves to the default model.
    """
    return _web_search_kind(model) is not None


def supports_thinking(model: Model | ModelRouter | str | None) -> bool:
    if isinstance(model, (Model, ModelRouter)):
        return True
    provider_name, name = _split_provider(model or defaults.DEFAULT_MODEL)
    if provider_name == "bedrock":
        return bool(_bedrock_levels(name))
    if provider_name == "anthropic":
        return _claude_thinking_mode(name) is not None
    provider = _PROVIDERS.get(provider_name)
    if provider is None:
        return False
    return bool(_model_levels(provider_name, name, provider.thinking_levels))


def _supports_media(model: Model | ModelRouter | str | None) -> bool:
    """Whether ``model`` accepts image and document blocks in a tool result.

    OpenAI and Grok models on Bedrock Converse reject media tool results ("This model doesn't support the
    image field for user messages"), which fails the whole turn rather than degrading, so ``read``
    describes those files in text instead.

    A ``ModelRouter`` may switch models mid-conversation, so every candidate has to accept media for
    the tool to keep emitting it: one rejecting candidate is enough to fail a turn. A ``BedrockModel``
    instance is resolved through its configured ``model_id``; any other instance has an unknown
    provider and is assumed capable. Pass ``builtin_tools={"read": {"media": False}}`` to override.
    """
    from strands.models import BedrockModel

    if isinstance(model, ModelRouter):
        return all(_supports_media(candidate.model) for candidate in model.candidates)
    if isinstance(model, BedrockModel):
        model_id = (model.get_config() or {}).get("model_id")
        return _supports_media(model_id) if isinstance(model_id, str) else True
    if isinstance(model, Model):
        return True
    provider_name, name = _split_provider(model or defaults.DEFAULT_MODEL)
    if provider_name == "bedrock":
        return not _bedrock_family(name).startswith(_BEDROCK_TEXT_ONLY_FAMILIES)
    return True


def resolve_model(
    model: Model | ModelRouter | str | None,
    default: str,
    effort: Effort = "auto",
    web_search: bool = False,
    caching: bool = False,
    caching_explicit: bool = False,
) -> Model | ModelRouter:
    """Resolve the ``model`` argument into a model or router instance.

    A passed-in ``Model`` or ``ModelRouter`` instance is used verbatim: its provider is unknown, so
    ``effort`` (when not ``"auto"``) and ``caching`` are ignored with a logged warning and never
    raise. For a ``provider/name`` string, ``effort`` is validated against the provider (and Bedrock
    model family); ``caching`` on a provider without it raises when explicit (``caching_explicit``)
    and otherwise warns and builds without it. ``web_search`` turns on the model's native search and
    is only passed for models that have one (``_web_search_kind`` is ``"native"``).
    """
    _check_effort(effort)
    if isinstance(model, (Model, ModelRouter)):
        instance = "a pre-built Model instance or ModelRouter"
        if effort != "auto":
            logger.warning("effort=%r not applied to %s; configure reasoning on the instance", effort, instance)
        if caching:
            logger.warning("prompt caching not applied to %s; configure it on the instance", instance)
        return model
    if model is None:
        model = default

    provider_name, name = _split_provider(model)

    provider = _PROVIDERS.get(provider_name)
    if provider is None:
        supported = ", ".join(sorted(_PROVIDERS))
        raise ValueError(
            f"Unknown model provider {provider_name!r} in {model!r}. Supported providers: {supported}. "
            "Pass a strands.models.Model instance for anything else."
        )

    if caching and not provider.caching:
        supported = ", ".join(p for p, cfg in _PROVIDERS.items() if cfg.caching)
        _require_or_warn(
            caching_explicit,
            f"Provider {provider_name!r} does not support prompt caching. "
            f"Providers with caching: {supported}. Pass caching=False, "
            "or switch to a supported provider.",
            f"provider=<{provider_name}> | prompt caching not supported by this provider; continuing without it",
        )
    unsupported_caching = provider_name == "bedrock" and _bedrock_family(name).startswith("anthropic.claude-3-haiku-")
    if caching and unsupported_caching:
        _require_or_warn(
            caching_explicit,
            f"Model {provider_name}/{name} does not support prompt caching. Pass caching=False.",
            f"model=<{provider_name}/{name}> | prompt caching not supported by this model; continuing without it",
        )
    if provider_name == "bedrock":
        level = _bedrock_effort(name, effort, provider.recommended_thinking)
    elif provider_name == "anthropic" and _claude_thinking_mode(name) is None:
        level = _effort(effort, None, (), f"model {name}")
    else:
        levels = _model_levels(provider_name, name, provider.thinking_levels)
        recommended = _default_effort(name, levels, provider.recommended_thinking)
        level = _effort(effort, recommended, levels, f"model {name}")
    native_search = web_search and _has_web_search(provider_name, name)
    return provider.build(name, level, native_search, caching and provider.caching and not unsupported_caching)


def _bedrock_web_fetch_model(name: str) -> str | None:
    """Small Bedrock summarizer id for a Bedrock main model ``name``, or ``None`` if its family has no
    mapped small model.

    Bedrock hosts models from several providers, so the summarizer follows the main model's family.
    An Anthropic-on-Bedrock model (an ``anthropic.`` prefix, after any cross-region prefix like
    ``us.``) gets Anthropic Haiku; an OpenAI-on-Bedrock model (an ``openai.`` prefix) gets the OpenAI
    small model hosted on Bedrock (``openai.`` + the OpenAI-provider summarizer), carrying the main
    model's cross-region prefix because those ids are only served through an inference profile.
    Amazon and Mistral families get their small regional models. The summarizer always shares
    the main model's credentials. A family with no mapped small model returns ``None`` so the caller
    can reuse the main model rather than guess.
    """
    family = _bedrock_family(name)
    if family.startswith("anthropic."):
        return _WEB_FETCH_MODELS["bedrock"]
    if family.startswith("openai."):
        prefix = name[: len(name) - len(family)]
        return f"{prefix}openai.{_WEB_FETCH_MODELS['openai']}"
    return next(
        (small for fam_prefix, small in _BEDROCK_WEB_FETCH_FAMILY_MODELS.items() if family.startswith(fam_prefix)),
        None,
    )


def resolve_web_fetch_model(
    main_model: Model | ModelRouter | str | None,
    web_fetch_model: Model | ModelRouter | str | None,
) -> Model:
    """Resolve the model the web_fetch summarizer runs on.

    An explicit ``web_fetch_model`` (a ``Model`` or ``ModelRouter`` instance, or ``"provider/name"``
    string) wins. With none set, pick the small fast model for the main agent's provider so the
    summarizer shares its credentials; when the main model is a ``Model`` instance (provider unknown),
    reuse it as the summarizer. A router uses its concrete default model because auxiliary calls are
    outside the primary agent invocation and cannot share its routing decision. On Bedrock the
    summarizer follows the main model's family (Anthropic-on-Bedrock gets Haiku, OpenAI-on-Bedrock gets
    the OpenAI small model, Amazon/Mistral get their small regional models); a Bedrock family
    with no mapped small model reuses the main model and logs a warning
    rather than guessing. Thinking is never applied: summarizing a page is a fast task.

    ``caching`` is deliberately not forwarded: the single message carries the per-call prompt before
    the page body, so every fetch would write a cache entry no later call can read.
    """
    if isinstance(web_fetch_model, ModelRouter):
        return web_fetch_model.default_model
    if isinstance(web_fetch_model, Model):
        return web_fetch_model
    if web_fetch_model is not None:
        return _concrete_model(resolve_model(web_fetch_model, web_fetch_model, effort="off"))

    if isinstance(main_model, ModelRouter):
        return main_model.default_model
    if isinstance(main_model, Model):
        return main_model
    main = main_model if main_model is not None else defaults.DEFAULT_MODEL
    provider_name, name = _split_provider(main)
    if provider_name == "bedrock":
        small = _bedrock_web_fetch_model(name)
        if small is None:
            logger.warning(
                f"model=<{main}> | no small web_fetch summarizer is mapped for this Bedrock model family; "
                "reusing the main model. Set builtin_tools={'web_fetch': {'model': ...}} to choose a smaller one."
            )
            return _concrete_model(resolve_model(main, main, effort="off"))
    elif (base_url_var := _CUSTOM_ENDPOINT_VARS.get(provider_name)) and os.environ.get(base_url_var):
        logger.warning(
            f"model=<{main}> | {base_url_var} points provider <{provider_name}> at a non-default "
            "endpoint, which serves its own model list, so the vended summarizer may not exist "
            "there; reusing the main model. Pass web_fetch_model to choose a smaller one."
        )
        return _concrete_model(resolve_model(main, main, effort="off"))
    else:
        small = _WEB_FETCH_MODELS.get(provider_name)
    if small is None:
        if provider_name in ("ollama", "litellm"):
            logger.warning(
                f"model=<{main}> | no separate web_fetch summarizer is configured for provider "
                f"<{provider_name}>; reusing the main model. Set builtin_tools={{'web_fetch': {{'model': ...}}}} "
                "to choose another model."
            )
            return _concrete_model(resolve_model(main, main, effort="off"))
        raise ValueError(
            f"No default web_fetch model for provider {provider_name!r}. "
            "Set builtin_tools={'web_fetch': {'model': ...}} explicitly, or disable web_fetch via builtin_tools."
        )
    return _concrete_model(resolve_model(f"{provider_name}/{small}", small, effort="off"))


def _concrete_model(model: Model | ModelRouter) -> Model:
    return model.default_model if isinstance(model, ModelRouter) else model
