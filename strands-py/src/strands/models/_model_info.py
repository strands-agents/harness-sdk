"""What the SDK knows about models: the :class:`ModelInfo` type, and the shared model info data.

Every fact is optional: the sections are always present, and a fact that is missing or ``None`` means
unknown. The same shape is used everywhere: the shared data file, the ``model_info`` config override,
and the resolved :attr:`strands.models.Model.model_info`. A known ``"unsupported"`` disables a
feature; unknown leaves the SDK's existing default for that feature in place.

``model_info.json`` is copied from ``shared/model-info.json`` at the repository root (the source of
truth for every SDK) by the build hook in ``hatch_build.py``; it is not committed.
"""

import json
import re
from dataclasses import dataclass, fields, replace
from importlib import resources
from typing import Any, Literal, TypeAlias, TypeVar

PromptCaching: TypeAlias = Literal["unsupported", "auto", "cache_points"]
"""How a model supports prompt caching."""

DeferredToolLoading: TypeAlias = Literal["unsupported", "native", "stubs"]
"""How a model keeps deferred tool schemas out of its context until it loads them.

``"native"`` sends them with the API's own deferral flag, ``"stubs"`` sends each as its name and description with an
open schema, and ``"unsupported"`` sends every schema.
"""

# Internal: the values of ``capabilities.chatCompletionsTools`` in the data, which ModelCapabilities does not carry.
ChatCompletionsTools: TypeAlias = Literal["reasoningOff", "unsupported"]

# Internal: the values of ``capabilities.systemPromptPlacement`` in the data, which ModelCapabilities does not carry.
SystemPromptPlacement: TypeAlias = Literal["message"]


@dataclass(frozen=True, kw_only=True)
class ModelCapabilities:
    """What the model can do.

    A yes/no fact is a ``bool``; a fact with more than two states is a string literal, like
    :data:`PromptCaching` (which mechanism); a set of supported values is a tuple, where ``()`` means none.
    A fact about two features together gets its own field named after the pair. ``None`` is unknown either way.

    Attributes:
        stateful: Whether the model keeps conversation state server-side;
            :attr:`strands.models.Model.stateful` reads it.
        prompt_caching: Whether and how the model caches prompts.
        forced_tool_choice: Whether the Bedrock and Anthropic providers force the structured output tool (``any`` or
            a named tool) when a structured output request asks for it. False when the model rejects forcing, or when a
            forced call degrades the response (for example, it skips thinking).
        native_structured_output: Whether the provider can make the model's text output conform to a
            JSON schema.
        server_side_summary: Whether the model summarizes history server-side through
            :meth:`strands.models.Model.summarize`, which the summarize strategy then calls instead of its
            client-side summary. The shared model info sets it for the Claude models whose API supports it;
            providers without a server-side summary turn it off. Set it to False to summarize client-side.
        temporary_messages: Whether the model and provider take temporary messages: injected text the model reads
            only until the next user message, such as Anthropic's turn-scoped system messages. When True, the
            provider receives each ``injected`` block as stored and formats it; otherwise it receives only the latest
            user message's injected text, as text. The shared data lists the models that take them, but
            :attr:`strands.models.Model.model_info` reports False unless the provider can send them
            (``AnthropicModel``). Turning it on for a provider that cannot send them loses the injected text: Bedrock
            skips the block with a warning, Mistral drops it, other providers raise ``TypeError``.
        reasoning_provider: The ``providerData.provider`` tag of the reasoning the model takes back from history,
            such as ``"openai_responses"``. Reasoning tagged otherwise does not reach the model.
        accepted_mime_types: MIME types the model and provider take in the media blocks of a user message; ``()``
            when they take only text, None for every type. An entry matches a type exactly (``image/png``) or by its
            ``type/*``; case and ``; parameters`` are ignored. A wildcard can also mean the kind isn't verified (see
            ``shared/README.md``). Tool results can take fewer.
        deferred_tool_loading: How the model and provider defer tool schemas; see :data:`DeferredToolLoading`. In the
            shared data, ``"native"`` is the path on the model vendor's own API and ``"unsupported"`` marks a model
            that can't fill in a stub's parameters, such as one that constrains its tool calls to the stub's open
            schema. :attr:`strands.models.Model.model_info` reports ``"stubs"`` for every other model, ``"native"``
            only where the provider sends the deferral flag (``AnthropicModel``, and ``OpenAIResponsesModel`` on the
            OpenAI API, which sends stubs on a call that loads by name), and ``"unsupported"`` where the provider needs
            each tool's full input schema (``BedrockModel`` with ``strict_tools``). An override that sets
            ``"unsupported"`` sends every full spec to a model that handles stubs badly. On a provider without the
            flag, an override that sets ``"native"`` sends every full spec and only changes a loader's result:
            ``BedrockModel`` names each loaded tool, OpenAI-compatible providers leave it out, and providers that
            reject unknown content (such as ``GeminiModel`` and ``OllamaModel``) raise ``TypeError``. Such an override
            also makes the model own the provider's tool search blocks its ``reasoning_provider`` names, which the
            provider doesn't send, so a tool such a search loaded counts as loaded without reaching the model.
    """

    stateful: bool | None = None
    prompt_caching: PromptCaching | None = None
    forced_tool_choice: bool | None = None
    native_structured_output: bool | None = None
    server_side_summary: bool | None = None
    temporary_messages: bool | None = None
    reasoning_provider: str | None = None
    accepted_mime_types: tuple[str, ...] | None = None
    deferred_tool_loading: DeferredToolLoading | None = None


@dataclass(frozen=True, kw_only=True)
class ModelLimits:
    """Size limits of the model.

    Attributes:
        context_window: Context window size in tokens.
        max_output_tokens: Largest output token count the model accepts. Providers that need a
            default for it use it.
    """

    context_window: int | None = None
    max_output_tokens: int | None = None


@dataclass(frozen=True, kw_only=True)
class ModelInfo:
    """Everything the SDK knows about a model.

    Read it from :attr:`strands.models.Model.model_info`.

    Both sections are always present; when nothing is known about one, every field in it is None.

    Attributes:
        capabilities: What the model can do.
        limits: Size limits of the model.
    """

    capabilities: ModelCapabilities = ModelCapabilities()
    limits: ModelLimits = ModelLimits()

    @classmethod
    def merge(cls, *parts: "ModelInfo | None") -> "ModelInfo":
        """Merge partial records, later defined fields winning. None and missing fields inherit.

        Args:
            *parts: Partial records, in order of increasing precedence. None entries are skipped.

        Returns:
            A new record whose unknown fields are None.
        """
        for part in parts:
            if part is not None and not isinstance(part, ModelInfo):
                raise TypeError(f"model_info must be a ModelInfo, not {type(part).__name__}")
        known = [part for part in parts if part]
        return cls(
            capabilities=_merge_section([part.capabilities for part in known], ModelCapabilities()),
            limits=_merge_section([part.limits for part in known], ModelLimits()),
        )


_SectionT = TypeVar("_SectionT", ModelCapabilities, ModelLimits)


def _merge_section(parts: list[_SectionT], empty: _SectionT) -> _SectionT:
    """Merge one section of the records, later defined fields winning; the empty section when nothing is known."""
    merged = empty
    for part in parts:
        known = {
            field.name: getattr(part, field.name) for field in fields(part) if getattr(part, field.name) is not None
        }
        if known:
            merged = replace(merged, **known)
    return merged


def _accepts_mime_type(info: ModelInfo, mime_type: str) -> bool:
    """Report whether a model takes a MIME type in a user message, by ``capabilities.accepted_mime_types``.

    Args:
        info: What the SDK knows about the model, usually :attr:`strands.models.Model.model_info`.
        mime_type: The type to check, such as ``image/png``; parameters (``; charset=utf-8``) are ignored.

    Returns:
        True when the list names the type or its ``type/*``, or when the model has no list.
    """
    accepted = info.capabilities.accepted_mime_types
    # Anything but a tuple or list is unknown, as the loader reads it.
    if not isinstance(accepted, tuple | list):
        return True
    media_type = mime_type.split(";")[0].strip().lower()
    return not {media_type, f"{media_type.split('/')[0]}/*"}.isdisjoint(entry.lower() for entry in accepted)


SERVER_SIDE_SUMMARY_OFF = ModelInfo(capabilities=ModelCapabilities(server_side_summary=False))
"""Turns ``server_side_summary`` off for providers that serve a model the shared info lists it for but have no
server-side summary of their own."""

_CAPABILITY_FIELDS = {
    "stateful": "stateful",
    "promptCaching": "prompt_caching",
    "forcedToolChoice": "forced_tool_choice",
    "nativeStructuredOutput": "native_structured_output",
    "serverSideSummary": "server_side_summary",
    "temporaryMessages": "temporary_messages",
    "reasoningProvider": "reasoning_provider",
    "acceptedMimeTypes": "accepted_mime_types",
    "deferredToolLoading": "deferred_tool_loading",
}
_LIMIT_FIELDS = {"contextWindow": "context_window", "maxOutputTokens": "max_output_tokens"}
# Shared-data values are camelCase; the Python literals are snake_case.
_PROMPT_CACHING_VALUES: dict[str, PromptCaching] = {
    "unsupported": "unsupported",
    "auto": "auto",
    "cachePoints": "cache_points",
}
_DEFERRED_TOOL_LOADING_VALUES: tuple[DeferredToolLoading, ...] = ("unsupported", "native", "stubs")

# Bedrock appends a version to some ids (`claude-3-5-haiku-20241022-v1:0`); the base id carries the facts.
_VERSION_SUFFIX = re.compile(r"-(?:v\d+(?::\d+)?|\d+:\d+)$")
# Dated snapshots (`claude-opus-5-5-20260401`, `claude-haiku-4-5@20251001`, `gpt-5.4-2026-03-05`) share the undated
# model's facts.
_DATE_SUFFIX = re.compile(r"[-@](?:\d{8}|\d{4}-\d{2}-\d{2})$")


def _section(entry: dict[str, Any], name: str, field_names: dict[str, str], section: type[_SectionT]) -> _SectionT:
    """Build one section of an entry, re-casing its camelCase keys and ignoring facts this version does not know.

    Unknown keys and values are skipped rather than rejected: the data file is shared with the TypeScript SDK, so it can
    carry a fact this version has no field for yet. ``test__model_info.py`` validates the file strictly instead.
    """
    raw = entry.get(name)
    if not isinstance(raw, dict):
        return section()
    known = {field_names[key]: value for key, value in raw.items() if key in field_names}
    if "prompt_caching" in known:
        value = known["prompt_caching"]
        known["prompt_caching"] = _PROMPT_CACHING_VALUES.get(value) if isinstance(value, str) else None
    if "accepted_mime_types" in known:
        value = known["accepted_mime_types"]
        known["accepted_mime_types"] = tuple(value) if isinstance(value, list) else None
    if known.get("deferred_tool_loading") not in (None, *_DEFERRED_TOOL_LOADING_VALUES):
        known["deferred_tool_loading"] = None
    return section(**known)


def _load_data() -> tuple[int, dict[str, ModelInfo], dict[str, ChatCompletionsTools], dict[str, SystemPromptPlacement]]:
    """Read the shared model info data, re-casing its camelCase keys onto the record fields.

    The third and fourth items are ``capabilities.chatCompletionsTools`` and ``capabilities.systemPromptPlacement``
    by entry, which ``ModelCapabilities`` does not carry.
    """
    package_copy = resources.files("strands.models").joinpath("model_info.json")
    try:
        raw = package_copy.read_text(encoding="utf-8")
    except FileNotFoundError as error:
        raise FileNotFoundError(
            f"The model info data is missing from the installed package: {package_copy}. "
            "hatch_build.py copies it from shared/model-info.json when the package is installed or "
            "built, so an environment installed before the copy existed does not have it. Re-install "
            "the package (`pip install -e .`, or `hatch env prune` to rebuild hatch environments)."
        ) from error
    try:
        data = json.loads(raw)
        models = {
            model_id: ModelInfo(
                capabilities=_section(entry, "capabilities", _CAPABILITY_FIELDS, ModelCapabilities),
                limits=_section(entry, "limits", _LIMIT_FIELDS, ModelLimits),
            )
            for model_id, entry in data["models"].items()
        }
        chat_completions_tools: dict[str, ChatCompletionsTools] = {
            model_id: entry["capabilities"]["chatCompletionsTools"]
            for model_id, entry in data["models"].items()
            if isinstance(entry.get("capabilities"), dict) and "chatCompletionsTools" in entry["capabilities"]
        }
        system_prompt_placement: dict[str, SystemPromptPlacement] = {
            model_id: entry["capabilities"]["systemPromptPlacement"]
            for model_id, entry in data["models"].items()
            if isinstance(entry.get("capabilities"), dict) and "systemPromptPlacement" in entry["capabilities"]
        }
        return data["defaults"]["limits"]["contextWindow"], models, chat_completions_tools, system_prompt_placement
    except (ValueError, KeyError, TypeError) as error:
        raise ValueError(
            f"The model info data in the installed package is malformed: {package_copy}. "
            "It is a copy of shared/model-info.json; fix the source and re-install the package."
        ) from error


# Context window limit (in tokens) assumed for a model whose window is unknown, and the known models.
DEFAULT_CONTEXT_WINDOW_LIMIT, _MODELS, _CHAT_COMPLETIONS_TOOLS, _SYSTEM_PROMPT_PLACEMENT = _load_data()


def lookup_model(model_id: str) -> ModelInfo | None:
    """Find the entry for a model id.

    Tries the id as given, then without a trailing Bedrock version suffix, then without a trailing
    date, then with each leading ``provider/`` segment removed in turn (``openai/gpt-5.6`` to
    ``gpt-5.6``), then with each leading dot-separated segment removed in turn
    (``us.anthropic.claude-x`` to ``anthropic.claude-x`` to ``claude-x``). One entry therefore serves
    a model across providers and snapshots: ``claude-opus-5-5`` answers for
    ``anthropic.claude-opus-5-5-20260401-v1:0`` too.

    Args:
        model_id: The model id to look up.

    Returns:
        The entry, or None when the id is not in the data.
    """
    key = _lookup_key(model_id)
    return None if key is None else _MODELS[key]


def _lookup_key(model_id: str) -> str | None:
    """Find the key of the entry for a model id, by the rule :func:`lookup_model` documents."""
    candidate = model_id
    while True:
        unversioned = _VERSION_SUFFIX.sub("", candidate)
        for key in (candidate, unversioned, _DATE_SUFFIX.sub("", unversioned)):
            if key in _MODELS:
                return key
        # A `provider/` prefix goes before any dot, so the dot in `openai/gpt-5.6` does not split the model name.
        cut = candidate.find("/") if "/" in candidate else candidate.find(".")
        if cut == -1:
            return None
        candidate = candidate[cut + 1 :]


def lookup_chat_completions_tools(model_id: str) -> ChatCompletionsTools | None:
    """Report whether OpenAI's Chat Completions API accepts tools for a model.

    Args:
        model_id: The model id to look up.

    Returns:
        ``"reasoningOff"`` when only with reasoning off, ``"unsupported"`` when not at all, None when the
        data does not say.
    """
    key = _lookup_key(model_id)
    return None if key is None else _CHAT_COMPLETIONS_TOOLS.get(key)


def lookup_system_prompt_placement(model_id: str) -> SystemPromptPlacement | None:
    """Report where a model's system prompt goes, when not in the provider's system prompt field.

    Args:
        model_id: The model id to look up.

    Returns:
        ``"message"`` when it goes at the start of the messages, None when the data does not say.
    """
    key = _lookup_key(model_id)
    return None if key is None else _SYSTEM_PROMPT_PLACEMENT.get(key)


def lookup_model_info(model_id: object) -> ModelInfo:
    """Report what the shared model info data knows about a model.

    Args:
        model_id: The model id to describe; anything but a string is unknown.

    Returns:
        What the data knows about the model; empty when it knows nothing.
    """
    return ModelInfo.merge(lookup_model(model_id) if isinstance(model_id, str) else None)


def get_context_window_limit(model_id: str) -> int | None:
    """Look up the context window limit for a model id.

    Args:
        model_id: The model id to look up.

    Returns:
        The context window limit in tokens, or None if not known.
    """
    return lookup_model_info(model_id).limits.context_window
