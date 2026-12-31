"""Anthropic Claude model provider.

- Docs: https://docs.anthropic.com/claude/reference/getting-started-with-the-api
- Server tools: https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/overview
"""

import base64
import json
import logging
import os
import re
import threading
import warnings
from collections import Counter
from collections.abc import AsyncGenerator, AsyncIterator, Callable, Collection, Mapping
from contextlib import asynccontextmanager
from dataclasses import dataclass
from importlib.metadata import version
from typing import TYPE_CHECKING, Any, TypeVar, cast
from urllib.parse import urlparse

import anthropic
from pydantic import BaseModel
from typing_extensions import Required, Unpack, override

from ..event_loop.streaming import process_stream
from ..tools._search_tools import (
    SEARCH_TOOLS_TOOL_NAME,
    ToolSearchMode,
    loader_for,
    loader_listing,
    with_tool_listing,
)
from ..tools.structured_output._structured_output_context import json_object_from_message
from ..tools.structured_output.structured_output_utils import _output_json_schema, convert_pydantic_to_tool_spec
from ..types.citations import (
    DocumentCharLocationDict,
    DocumentChunkLocationDict,
    DocumentPageLocationDict,
    SearchResultLocationDict,
    WebLocation,
    WebLocationDict,
)
from ..types.content import ContentBlock, Message, Messages, ServerToolBlock, SummaryBlock, SystemContentBlock
from ..types.event_loop import Usage
from ..types.exceptions import ContextWindowOverflowException, ModelThrottledException
from ..types.streaming import CitationsDelta, StreamEvent
from ..types.tools import ToolChoice, ToolChoiceAuto, ToolChoiceToolDict, ToolResultContent, ToolSpec
from ._cache_points import (
    SectionTTLs,
    cache_control,
    check_section_ttls,
    defaults_tools_point,
    limit_cache_points,
    section_ttls,
)
from ._defaults import DEFAULT_CONTEXT_WINDOW_LIMIT, resolve_config_metadata, resolve_max_tokens
from ._model_info import ModelCapabilities, ModelInfo, _accepts_mime_type, lookup_model_info
from ._native_output import (
    StructuredOutputMechanism,
    handle_rejected_mechanism,
    structured_output_mechanisms,
    to_native_output_schema,
    unsupported_mechanisms,
)
from ._summarize import SummarizeResult, _sum_usage
from ._thinking_binding import (
    THINKING_BINDING_BETA,
    StaleThinking,
    _stale_thinking_lock,
    is_thinking_binding_error,
    record_stale_thinking,
    replayed_thinking_keys,
    thinking_with_drop_block,
)
from ._tool_references import with_tool_reference_text
from ._validation import (
    _has_location_source,
    _log_skipped_blocks,
    _warn_on_deprecated_cache_tools,
    validate_config_keys,
)
from .model import (
    _CANCELLED,
    BaseModelConfig,
    CacheConfig,
    CacheToolsConfig,
    Model,
    _await_unless_cancelled,
    _Cancelled,
    _Exhausted,
    _read_unless_cancelled,
)

if TYPE_CHECKING:
    # AsyncAnthropicBedrockMantle needs anthropic>=0.91, so these are imported for typing only.
    from anthropic import AsyncAnthropicBedrock, AsyncAnthropicBedrockMantle, AsyncAnthropicVertex

    from ..agent.agent_metadata import AgentMetadata

    _AsyncClient = anthropic.AsyncAnthropic | AsyncAnthropicBedrock | AsyncAnthropicBedrockMantle | AsyncAnthropicVertex

COMPACTION_BETA = "compact-2026-09-04"
"""Beta that enables on-demand compaction, and compaction blocks in later requests."""

TURN_SCOPED_SYSTEM_BETA = "mid-conversation-system-clear-at-2026-08-21"
"""Beta that lets a mid-conversation system message carry ``clear_at``.

See https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages
"""


def _format_usage(usage: Mapping[str, Any]) -> Usage:
    """Convert an Anthropic usage payload to a Strands :class:`Usage`."""
    input_tokens = usage["input_tokens"]
    output_tokens = usage["output_tokens"]
    cache_read = usage.get("cache_read_input_tokens") or 0
    cache_write = usage.get("cache_creation_input_tokens") or 0
    # Anthropic's input_tokens excludes tokens read from or written to the cache, so the
    # billed total is the sum of all four counters.
    formatted: Usage = {
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "totalTokens": input_tokens + output_tokens + cache_read + cache_write,
    }
    if cache_read:
        formatted["cacheReadInputTokens"] = cache_read
    if cache_write:
        formatted["cacheWriteInputTokens"] = cache_write
    return formatted


_USAGE_COUNTERS = ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")


def _format_compaction_usage(usage: Mapping[str, Any]) -> Usage:
    """Convert a compaction response's usage, which counts its tokens per iteration and zero at the top level."""
    iterations = usage.get("iterations") or []
    if not iterations:
        return _format_usage(usage)
    return _format_usage({key: sum(iteration.get(key) or 0 for iteration in iterations) for key in _USAGE_COUNTERS})


def _is_compaction(block: ContentBlock) -> bool:
    """Whether ``block`` holds a compaction block Anthropic returned."""
    return "summary" in block and block["summary"].get("provider") == "anthropic"


def _from_last_compaction(messages: Messages) -> Messages:
    """Return the messages from the last compaction block, which stands in for everything before it, or all of them.

    The API rejects any content before a compaction block.
    """
    for index in reversed(range(len(messages))):
        content = messages[index]["content"]
        positions = [position for position, block in enumerate(content) if _is_compaction(block)]
        if positions:
            first = Message(role=messages[index]["role"], content=content[positions[-1] :])
            return [first, *messages[index + 1 :]]
    return messages


logger = logging.getLogger(__name__)

T = TypeVar("T", bound=BaseModel)

# Content blocks for tools Anthropic executes server side. They have no toolUse/toolResult equivalent
# (the agent never runs them), so they are not streamed, but for tool search's, which _ServerToolCollector keeps.
_SERVER_TOOL_BLOCK_TYPES = frozenset(
    {
        "bash_code_execution_tool_result",
        "code_execution_tool_result",
        "container_upload",
        "mcp_tool_result",
        "mcp_tool_use",
        "server_tool_use",
        "text_editor_code_execution_tool_result",
        "tool_search_tool_result",
        "web_fetch_tool_result",
        "web_search_tool_result",
    }
)

# Anthropic pauses a long server-side tool turn with stop_reason=pause_turn and expects the paused
# assistant message to be sent back as-is to resume it. Bounds how many times stream() does so.
_MAX_PAUSE_TURN_CONTINUATIONS = 10

# Same value as MODEL_DEFAULTS.anthropic.maxTokens in the TypeScript SDK.
_DEFAULT_MAX_TOKENS = 64_000

_IMAGE_MEDIA_TYPES = {
    "gif": "image/gif",
    "jpeg": "image/jpeg",
    "jpg": "image/jpeg",
    "png": "image/png",
    "webp": "image/webp",
}

# The media types this provider's formatter sends; it raises on any other media block.
_SENDABLE_MIME_TYPES = (
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "application/pdf",
    "text/csv",
    "text/html",
    "text/markdown",
    "text/plain",
)

# Anthropic document sources accept only pdf (base64) and plain text; these formats are delivered as text.
_TEXT_FILE_FORMATS = frozenset({"csv", "html", "json", "md", "txt", "xml"})

# Anthropic accepts ``cache_control`` on these block types only; any other block is rejected.
# https://docs.claude.com/en/docs/build-with-claude/prompt-caching
_CACHEABLE_BLOCK_TYPES = frozenset({"document", "image", "text", "tool_result", "tool_use"})

# The anthropic SDK added the output_config request parameter in 0.77.0.
_SDK_SUPPORTS_NATIVE_OUTPUT = tuple(int(part) for part in re.findall(r"\d+", anthropic.__version__)[:2]) >= (0, 77)

# anthropic 1.0 removed the sampling parameters from the messages method signatures, so they travel in
# ``extra_body`` (merged into the request body on every SDK version). API version 2026-10-21, the default
# on anthropic 2.x, and later versions reject them outright; earlier versions such as 2023-06-01 accept them.
# https://platform.claude.com/docs/en/api/migration-2026-10-21#sampling-parameters
_SAMPLING_PARAMS = frozenset({"temperature", "top_k", "top_p"})
# InvokeModel on bedrock-runtime takes its own API version in the body, which still accepts the sampling parameters.
# An anthropic_version set in params["extra_body"] wins.
_BEDROCK_INVOKE_MODEL_API_VERSION = "bedrock-2023-05-31"
_BEDROCK_THROTTLING_EVENTS = ("throttlingException", "serviceUnavailableException")
_OVERLOADED_STATUS = 529
_THROTTLING_ERROR_TYPES = (*_BEDROCK_THROTTLING_EVENTS, "overloaded_error")
_LEGACY_API_VERSION = "2023-06-01"
_SAMPLING_PARAMS_REMOVED_VERSION = "2026-10-21"
_API_VERSION_HEADER = "anthropic-version"


def _is_current_api_version(api_version: str | None) -> bool:
    """Whether the API version drops sampling parameters and assistant documents; None means unknown."""
    return api_version is not None and api_version >= _SAMPLING_PARAMS_REMOVED_VERSION


def _with_strands_user_agent(client_args: dict[str, Any]) -> dict[str, Any]:
    """Return the client args with Strands added to the SDK's ``User-Agent``.

    A ``User-Agent`` set in ``default_headers`` or in the ``ANTHROPIC_CUSTOM_HEADERS`` environment variable is kept,
    since the header set here would replace one from the environment variable.
    """
    headers = dict(client_args.get("default_headers") or {})
    custom_headers = os.environ.get("ANTHROPIC_CUSTOM_HEADERS", "")
    if any(name.lower() == "user-agent" for name in headers) or re.search(
        r"^\s*user-agent\s*:", custom_headers, re.IGNORECASE | re.MULTILINE
    ):
        return client_args
    # A default User-Agent header replaces the SDK's own, so this repeats AsyncAnthropic.user_agent on purpose.
    # A unit test compares the two, so an SDK release that changes the format fails it.
    headers["User-Agent"] = f"AsyncAnthropic/Python {anthropic.__version__} strands-agents/{version('strands-agents')}"
    return {**client_args, "default_headers": headers}


def _format_function_tools(
    tool_specs: list[ToolSpec], deferred_tools: Collection[str], loader: str, listing: str | None
) -> list[dict[str, Any]]:
    """Format tool specs as function tools, each deferred one with ``defer_loading``.

    The ``listing`` of the deferred tools goes in the loader's description, since the API hides them until they are
    loaded.
    """
    return [
        {
            "name": spec["name"],
            "description": with_tool_listing(spec["description"], listing)
            if spec["name"] == loader and listing
            else spec["description"],
            "input_schema": spec["inputSchema"]["json"],
            **({"defer_loading": True} if spec["name"] in deferred_tools else {}),
        }
        for spec in tool_specs
    ]


_TOOL_SEARCH_TOOL = {"type": "tool_search_tool_bm25_20251119", "name": "tool_search_tool_bm25"}
"""The provider's tool search, which takes natural-language queries."""

_TOOL_SEARCH_TOOL_NAMES = frozenset({"tool_search_tool_bm25", "tool_search_tool_regex"})
"""Names the API gives its tool search tools in ``server_tool_use`` blocks."""


@dataclass(frozen=True)
class _DeferredToolsRequest:
    """How a request sends its deferred tools.

    Attributes:
        tool_specs: The request's tool specs, the loader left out where the provider's tool search takes its place.
        deferred_tools: The tools sent with ``defer_loading``.
        loader_listing: The listing of the deferred tools for the loader's description.
        system_listing: The listing of the deferred tools for the system prompt, for the provider's tool search.
        server_tools: The server tools the deferred tools need: the provider's tool search, or none.
    """

    tool_specs: list[ToolSpec]
    deferred_tools: Collection[str]
    loader_listing: str | None = None
    system_listing: str | None = None
    server_tools: tuple[dict[str, Any], ...] = ()


def _with_system_tool_listing(system: str | list[dict[str, Any]] | None, listing: str) -> str | list[dict[str, Any]]:
    """The system prompt with the listing of the deferred tools after it, for the provider's tool search to find."""
    text = f"Tools you can search for and load:\n{listing}"
    if system is None:
        return text
    blocks = [{"type": "text", "text": system}] if isinstance(system, str) else system
    return [*blocks, {"type": "text", "text": text}]


def _with_listed_tool_search_results(messages: Messages, listed: Collection[str]) -> Messages:
    """The messages with each tool search result from this API naming only tools the request lists.

    The API rejects a reference to any other tool.
    """

    def unlisted(block: ContentBlock) -> bool:
        return _is_anthropic_server_tool(block) and any(
            name not in listed for name in block["serverTool"]["loadedTools"]
        )

    if not any(unlisted(block) for message in messages for block in message["content"]):
        return messages
    return [
        {
            **message,
            "content": [
                _listed_tool_search_result(block, listed) if unlisted(block) else block for block in message["content"]
            ],
        }
        if any(unlisted(block) for block in message["content"])
        else message
        for message in messages
    ]


def _listed_tool_search_result(block: ContentBlock, listed: Collection[str]) -> ContentBlock:
    """A tool search result with only the references to tools the request lists."""
    server_tool = block["serverTool"]
    data = server_tool["providerData"]["data"]
    content = data["content"]
    references = [
        reference for reference in content.get("tool_references") or [] if reference.get("tool_name") in listed
    ]
    listed_data = {**data, "content": {**content, "tool_references": references}}
    return {
        "serverTool": ServerToolBlock(
            loadedTools=[reference["tool_name"] for reference in references],
            providerData={**server_tool["providerData"], "data": listed_data},
        )
    }


def _format_server_tool(block: ContentBlock, native_deferral: bool) -> dict[str, Any] | None:
    """A server tool block as this API sent it, or None for another provider's.

    Only a model that defers tools natively gets one back, since only such a model has the provider's tool search.
    """
    if native_deferral and _is_anthropic_server_tool(block):
        return dict(block["serverTool"]["providerData"]["data"])
    return None


def _is_anthropic_server_tool(block: ContentBlock) -> bool:
    """Whether a block is a server tool block this API wrote."""
    return "serverTool" in block and block["serverTool"]["providerData"]["provider"] == "anthropic"


class _ServerToolCollector:
    """The server tool blocks of a stream.

    The provider's tool search blocks are collected whole, so each reaches the history: the call, whose input streams
    in parts, and the result, which names the tools it loaded. Every other one is left out, since it has no
    toolUse/toolResult equivalent and the agent never runs the tool.
    """

    def __init__(self, model_id: str, log_skipped: Callable[[Any], None]) -> None:
        """Collect the server tool blocks of a response from ``model_id``, logging each one left out."""
        self._model_id = model_id
        self._log_skipped = log_skipped
        self._skipped: set[int] = set()
        self._collected: dict[int, tuple[dict[str, Any], str]] = {}

    def start(self, index: int, content_block: Any) -> bool:
        """Take the block at this index when it is a server tool block, and report whether it is."""
        is_search_call = (
            content_block.type == "server_tool_use" and getattr(content_block, "name", None) in _TOOL_SEARCH_TOOL_NAMES
        )
        if is_search_call or content_block.type == "tool_search_tool_result":
            self._collected[index] = (content_block.model_dump(exclude_none=True), "")
            return True
        if content_block.type not in _SERVER_TOOL_BLOCK_TYPES:
            return False
        self._skipped.add(index)
        self._log_skipped(content_block)
        return True

    def delta(self, index: int, delta: Any) -> bool:
        """Take a delta of the server tool block at this index, and report whether there is one."""
        collected = self._collected.get(index)
        if collected is not None and getattr(delta, "type", None) == "input_json_delta":
            self._collected[index] = (collected[0], collected[1] + (delta.partial_json or ""))
        return collected is not None or index in self._skipped

    def stop(self, index: int) -> list[StreamEvent] | None:
        """The events of the server tool block at this index once it stops: none for one left out.

        None when the block is not a server tool's.
        """
        if index in self._skipped:
            self._skipped.discard(index)
            return []
        collected = self._collected.pop(index, None)
        if collected is None:
            return None
        block, partial_input = collected
        data = (
            {**block, "input": json.loads(partial_input) if partial_input else {}}
            if block["type"] == "server_tool_use"
            else block
        )
        server_tool = ServerToolBlock(
            loadedTools=_loaded_by_tool_search(block) or [],
            providerData={"provider": "anthropic", "modelId": self._model_id, "data": data},
        )
        return [
            {"contentBlockStart": {"start": {}}},
            {"contentBlockDelta": {"delta": {"serverTool": server_tool}}},
            {"contentBlockStop": {}},
        ]


def _loaded_by_tool_search(block: dict[str, Any]) -> list[str] | None:
    """The tools a tool search result loaded, or None for the call or a failed search.

    A result this can't read names is logged, since its loads then don't reach a model the conversation switches to.
    """
    if block["type"] != "tool_search_tool_result":
        return None
    content = block.get("content") or {}
    if content.get("type") == "tool_search_tool_result_error":
        return None
    references = (
        content.get("tool_references") or [] if content.get("type") == "tool_search_tool_search_result" else None
    )
    names = [reference["tool_name"] for reference in references or [] if isinstance(reference.get("tool_name"), str)]
    if references is None or len(names) < len(references):
        logger.warning(
            "provider=<anthropic>, content_type=<%s> | tool search result names tools in a shape the sdk does not read"
            " | its loads are not tracked",
            content.get("type"),
        )
    return None if references is None else names


def _mechanism_tool_choice(
    mechanism: StructuredOutputMechanism | None, tool_choice: ToolChoice | None
) -> ToolChoice | None:
    """The tool choice to send: the requested one, or auto when the mechanism does not force the tool."""
    if mechanism in ("native", "auto"):
        return cast(ToolChoice, {"auto": ToolChoiceAuto()})
    return tool_choice


def _with_native_output(
    request: dict[str, Any],
    mechanism: StructuredOutputMechanism | None,
    structured_output_model: type[BaseModel] | None,
) -> dict[str, Any]:
    """Constrain the response to the output model's schema, keeping other output_config settings.

    tool_choice none keeps the tools array unchanged while ruling out tool calls, so the response is the JSON object.
    """
    if mechanism != "native" or structured_output_model is None:
        return request
    schema = to_native_output_schema(_output_json_schema(structured_output_model))
    output_config = {**request.get("output_config", {}), "format": {"type": "json_schema", "schema": schema}}
    return {**request, "tool_choice": {"type": "none"}, "output_config": output_config}


def _limit_cache_points(request: dict[str, Any], default_tools_point: bool = False) -> None:
    """Drop ``cache_control`` marks over the request's limit, the earliest first.

    A dropped mark leaves a copy of its block, so a block the caller passed in through ``params`` is never changed.
    """
    system = request.get("system")
    system_blocks = system if isinstance(system, list) else []
    messages = request["messages"]
    contents = [message["content"] if isinstance(message["content"], list) else [] for message in messages]
    limited = limit_cache_points(
        [list(request.get("tools") or []), list(system_blocks), *contents],
        2,
        lambda block: isinstance(block, dict) and block.get("cache_control") is not None,
        lambda block: block["cache_control"].get("ttl"),
        lambda block: {key: value for key, value in block.items() if key != "cache_control"},
        default_tools_point=default_tools_point,
    )
    if limited is None:
        return
    if request.get("tools"):
        request["tools"] = limited[0]
    if system_blocks:
        request["system"] = limited[1]
    request["messages"] = [
        {**message, "content": content} if isinstance(message["content"], list) else message
        for message, content in zip(messages, limited[2:], strict=True)
    ]


@asynccontextmanager
async def _open_unless_cancelled(manager: Any, cancel_signal: threading.Event | None) -> AsyncIterator[Any]:
    """Enter ``manager``, or yield ``_CANCELLED`` when the signal wins before the response arrives.

    A signal that wins after a successful enter still runs the exit, which closes the HTTP response.
    ``messages.stream()`` does not send until enter. Callers that see an already-set signal return before
    calling it, so no request is created.

    Args:
        manager: Context manager returned by ``messages.stream()``.
        cancel_signal: The agent's cancellation signal, or None when the call cannot be cancelled.

    Yields:
        The entered stream, or ``_CANCELLED`` when the signal won before enter completed.
    """
    stream = await _await_unless_cancelled(manager.__aenter__(), cancel_signal)
    if isinstance(stream, _Cancelled):
        yield _CANCELLED
        return
    try:
        yield stream
    finally:
        await manager.__aexit__(None, None, None)


class AnthropicModel(Model):
    """Anthropic model provider implementation."""

    _supports_structured_output = True

    EVENT_TYPES = {
        "message_start",
        "content_block_start",
        "content_block_delta",
        "content_block_stop",
        "message_stop",
    }

    OVERFLOW_MESSAGES = {
        "prompt is too long:",
        "input is too long",
        "input length exceeds context window",
        "input and output tokens exceed your context limit",
        "too much media",
        "too many images and documents",
    }

    class AnthropicConfig(BaseModelConfig, total=False):
        """Configuration options for Anthropic models.

        Attributes:
            cache_config: Configuration for prompt caching. Adds a cache point to the last user message,
                caching everything before it. Caching is off when unset.
            cache_tools: Caches the tool definitions (deprecated, use CacheConfig(tools_ttl=...)). Superseded
                by an explicitly set cache_config.tools_ttl.
            max_tokens: Maximum number of tokens to generate. Defaults to the model's output limit from the
                model info (``model_info.limits.max_output_tokens``), which can move when the shared model
                info is updated; set it explicitly to pin it. Falls back to 64000, with a one-time warning,
                when the model info has no output limit for the model.
            model_id: Claude model ID (e.g., "claude-sonnet-4-6").
                For a complete list of supported models, see
                https://docs.anthropic.com/en/docs/about-claude/models/all-models.
            params: Additional model parameters (e.g., metadata, stop_sequences).
                For a complete list of supported parameters, see https://docs.anthropic.com/en/api/messages.
                Sampling parameters (temperature, top_k, top_p) are rejected from API version 2026-10-21 on;
                pin 2023-06-01 with client_args={"default_headers": {"anthropic-version": "2023-06-01"}}
                (or the same default_headers on a client passed as client=).
            anthropic_tools: Anthropic-specific server-side tools that are not function tools
                (e.g., web_search, web_fetch, code_execution). Appended alongside the agent's function tools.
                Use the standard tools interface for function calling tools.
                For a complete list of supported tools, see
                https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/overview
            use_native_token_count: Whether to use the native Anthropic count_tokens API.
                When True, count_tokens() calls the Anthropic API for accurate counts.
                When False (default), skips the API call and uses the local estimator.
        """

        cache_config: CacheConfig | None
        cache_tools: str | CacheToolsConfig | None
        max_tokens: int
        model_id: Required[str]
        params: dict[str, Any] | None
        anthropic_tools: list[dict[str, Any]]
        use_native_token_count: bool

    def __init__(
        self,
        *,
        client: "_AsyncClient | None" = None,
        client_args: dict[str, Any] | None = None,
        **model_config: Unpack[AnthropicConfig],
    ):
        """Initialize provider instance.

        Args:
            client: A pre-configured Anthropic-compatible async client, e.g. ``anthropic.AsyncAnthropicBedrock()``,
                ``anthropic.AsyncAnthropicBedrockMantle()`` (anthropic>=0.91) or ``anthropic.AsyncAnthropicVertex()``.
                The model does not close it.
            client_args: Arguments for the underlying Anthropic client (e.g., api_key).
                For a complete list of supported arguments, see https://docs.anthropic.com/en/api/client-sdks.
                The client's ``User-Agent`` gets a ``strands-agents/<version>`` suffix unless ``default_headers``
                or ``ANTHROPIC_CUSTOM_HEADERS`` sets one.
            **model_config: Configuration options for the Anthropic model.

        Raises:
            ValueError: If both ``client`` and ``client_args`` are provided.
        """
        if client is not None and client_args:
            raise ValueError("Only one of 'client' or 'client_args' should be provided, not both.")

        validate_config_keys(model_config, self.AnthropicConfig)
        _warn_on_deprecated_cache_tools(model_config, stacklevel=3)
        check_section_ttls(model_config)
        self.config = AnthropicModel.AnthropicConfig(**model_config)
        if self._known_max_tokens(self.config) is None:
            warnings.warn(
                f"max_tokens=<{_DEFAULT_MAX_TOKENS}> | using default max_tokens, which is subject to change"
                " | set max_tokens explicitly to pin the value",
                stacklevel=2,
            )

        if "anthropic_tools" in self.config:
            self._validate_anthropic_tools(self.config["anthropic_tools"])

        logger.debug("config=<%s> | initializing", self.config)

        self.client: _AsyncClient = (
            client if client is not None else anthropic.AsyncAnthropic(**_with_strands_user_agent(client_args or {}))
        )
        self._stale_thinking: StaleThinking = {}

    @override
    def update_config(self, **model_config: Unpack[AnthropicConfig]) -> None:  # type: ignore[override]
        """Update the Anthropic model configuration with the provided arguments.

        Args:
            **model_config: Configuration overrides.
        """
        validate_config_keys(model_config, self.AnthropicConfig)

        if "anthropic_tools" in model_config:
            self._validate_anthropic_tools(model_config["anthropic_tools"])

        check_section_ttls({**self.config, **model_config})
        _warn_on_deprecated_cache_tools(model_config, stacklevel=3)
        self.config.update(model_config)

    @property
    @override
    def model_info(self) -> ModelInfo:
        """Everything the SDK knows about the configured model, with ``temporary_messages`` on for supported Claude.

        ``deferred_tool_loading`` is ``"native"`` where the shared model info says so (Claude 4.5 and later), since this
        provider sends the deferral flag.

        ``accepted_mime_types`` keeps only the media types this provider sends, plus JSON and XML when the model
        accepts plain text. ``temporary_messages`` follows the model id, not the client, so it is also on through the
        Bedrock and Vertex clients. If those reject the turn-scoped system messages, set
        ``model_info=ModelInfo(capabilities=ModelCapabilities(temporary_messages=False))``.
        See :attr:`strands.models.Model.model_info`.
        """
        shared = lookup_model_info(self.config.get("model_id"))
        capabilities = shared.capabilities
        accepted_mime_types = tuple(t for t in _SENDABLE_MIME_TYPES if _accepts_mime_type(shared, t))
        if _accepts_mime_type(shared, "text/plain"):
            accepted_mime_types += ("application/json", "application/xml")
        return ModelInfo.merge(
            super().model_info,
            ModelInfo(
                capabilities=ModelCapabilities(
                    temporary_messages=capabilities.temporary_messages,
                    deferred_tool_loading=capabilities.deferred_tool_loading,
                    accepted_mime_types=accepted_mime_types,
                    # Claude signatures are bound to the vendor, so any Claude model or endpoint takes them back.
                    reasoning_provider="anthropic",
                )
            ),
            self.get_config().get("model_info"),
        )

    @override
    def get_config(self) -> AnthropicConfig:
        """Get the Anthropic model configuration, with ``max_tokens`` resolved when it was not set.

        Passing the result back to ``update_config`` pins ``max_tokens`` to the resolved value, so it no longer
        follows ``model_id`` changes.

        Returns:
            The Anthropic model configuration.
        """
        config = resolve_config_metadata(self.config, self.config["model_id"])
        return {**config, "max_tokens": self._resolve_max_tokens(self.config)}

    @staticmethod
    def _resolve_max_tokens(config: AnthropicConfig) -> int:
        """The ``max_tokens`` to send: the known value, else the fixed default."""
        max_tokens = AnthropicModel._known_max_tokens(config)
        return _DEFAULT_MAX_TOKENS if max_tokens is None else max_tokens

    @staticmethod
    def _known_max_tokens(config: AnthropicConfig) -> int | None:
        """``params["max_tokens"]``, else configured, else the model info's limit, else None.

        ``params`` comes first because ``format_request`` spreads it last, so it is what goes on the wire. An
        explicit ``None`` counts as unset.
        """
        params_max_tokens = (config.get("params") or {}).get("max_tokens")
        if params_max_tokens is not None:
            return cast(int, params_max_tokens)

        without_none = {key: value for key, value in config.items() if key != "max_tokens" or value is not None}
        return resolve_max_tokens(without_none, config["model_id"])

    def _format_request_message_content(self, content: ContentBlock) -> dict[str, Any] | None:
        """Format an Anthropic content block.

        Args:
            content: Message content.

        Returns:
            Anthropic formatted content block, or None if Anthropic cannot accept the block.

        Raises:
            TypeError: If the content block type or document format cannot be converted to an
                Anthropic-compatible format.
        """
        if "summary" in content:
            return self._format_summary(content["summary"])

        if "document" in content:
            document_format = content["document"]["format"]
            if document_format == "pdf":
                source: dict[str, Any] = {
                    "data": base64.b64encode(content["document"]["source"]["bytes"]).decode("utf-8"),
                    "media_type": "application/pdf",
                    "type": "base64",
                }
            elif document_format in _TEXT_FILE_FORMATS:
                try:
                    text_data = content["document"]["source"]["bytes"].decode("utf-8")
                except UnicodeDecodeError as decode_error:
                    raise TypeError(
                        f"content_type=<document>, format=<{document_format}> | document is not valid utf-8 text"
                    ) from decode_error
                source = {
                    "data": text_data,
                    "media_type": "text/plain",
                    "type": "text",
                }
            else:
                raise TypeError(f"content_type=<document>, format=<{document_format}> | unsupported format")

            return {
                "source": source,
                "title": content["document"]["name"],
                "type": "document",
            }

        if "image" in content:
            image_format = content["image"]["format"]
            if image_format not in _IMAGE_MEDIA_TYPES:
                raise TypeError(f"content_type=<image>, format=<{image_format}> | unsupported format")

            return {
                "source": {
                    "data": base64.b64encode(content["image"]["source"]["bytes"]).decode("utf-8"),
                    "media_type": _IMAGE_MEDIA_TYPES[image_format],
                    "type": "base64",
                },
                "type": "image",
            }

        if "reasoningContent" in content:
            reasoning_text = content["reasoningContent"].get("reasoningText", {})
            if signature := reasoning_text.get("signature"):
                return {
                    "signature": signature,
                    "thinking": reasoning_text.get("text", ""),
                    "type": "thinking",
                }

            if redacted_content := content["reasoningContent"].get("redactedContent"):
                return {
                    "data": base64.b64encode(redacted_content).decode("utf-8"),
                    "type": "redacted_thinking",
                }

            # Anthropic rejects reasoning text without a signature, which is how other model families emit it.
            return None

        if "text" in content:
            return {"text": content["text"], "type": "text"}

        if "citationsContent" in content:
            text = "".join(c["text"] for c in content["citationsContent"].get("content", []) if "text" in c)
            return {"text": text, "type": "text"}

        if "toolUse" in content:
            return {
                "id": content["toolUse"]["toolUseId"],
                "input": content["toolUse"]["input"],
                "name": content["toolUse"]["name"],
                "type": "tool_use",
            }

        if "toolResult" in content:
            formatted_results = [
                self._format_tool_result_content(tool_result_content)
                for tool_result_content in content["toolResult"]["content"]
            ]
            return {
                "content": [block for block in formatted_results if block is not None],
                "is_error": content["toolResult"]["status"] == "error",
                "tool_use_id": content["toolResult"]["toolUseId"],
                "type": "tool_result",
            }

        raise TypeError(f"content_type=<{next(iter(content))}> | unsupported type")

    def _format_tool_result_content(self, content: ToolResultContent) -> dict[str, Any] | None:
        """Format one item of a tool result's content."""
        if "json" in content:
            return self._format_request_message_content({"text": json.dumps(content["json"], ensure_ascii=False)})
        if "toolReference" in content:
            return {"type": "tool_reference", "tool_name": content["toolReference"]["name"]}
        return self._format_request_message_content(cast(ContentBlock, content))

    def _format_request_messages(
        self, messages: Messages, cache_target_idx: int | None = None, dynamic_trailing_blocks: int = 0
    ) -> list[dict[str, Any]]:
        """Format an Anthropic messages array.

        Args:
            messages: List of message objects to be processed by the model.
            cache_target_idx: Index of the message that owns the managed cache point while
                ``cache_config`` is set. Automatic placement applies to that message only when nothing in
                it already carries the cache point.
            dynamic_trailing_blocks: How many trailing blocks of the cache-target message are rebuilt on
                every call, so the cache point stays ahead of them.

        Returns:
            An Anthropic messages array.
        """
        configured_ttl = self._section_ttls().messages
        formatted_messages: list[tuple[dict[str, Any], Message]] = []
        dropped_unsigned_reasoning = False
        skipped: Counter[str] = Counter()
        drop_assistant_documents = _is_current_api_version(self._api_version())

        for message_idx, message in enumerate(messages):
            formatted_contents: list[dict[str, Any]] = []
            marked = False

            for content in message["content"]:
                if "injected" in content:
                    continue

                if "cachePoint" in content:
                    ttl = content["cachePoint"].get("ttl")
                    if not ttl and message_idx == cache_target_idx:
                        ttl = configured_ttl

                    if self._attach_cache_control(formatted_contents, ttl):
                        marked = True
                    elif message_idx == cache_target_idx:
                        logger.warning(
                            "msg_idx=<%d> | nothing ahead of the placed cache point can carry one, "
                            "falling back to automatic placement",
                            message_idx,
                        )
                    else:
                        logger.warning("no preceding block accepts a cache point | skipped cache point")
                    continue

                # Check for location sources in image, document, video, or audio content
                if _has_location_source(content):
                    skipped["Location sources are not supported by Anthropic | skipping content block"] += 1
                    continue

                if drop_assistant_documents and message["role"] == "assistant" and "document" in content:
                    skipped[
                        "Assistant document blocks are not supported by this API version | skipping content block"
                    ] += 1
                    continue

                if "serverTool" in content:
                    native = self.model_info.capabilities.deferred_tool_loading == "native"
                    if (server_tool := _format_server_tool(content, native)) is not None:
                        formatted_contents.append(server_tool)
                    continue

                formatted_content = self._format_request_message_content(content)
                if formatted_content is None:
                    dropped_unsigned_reasoning = True
                    continue
                formatted_contents.append(formatted_content)

            # Automatic placement runs once the whole message is formatted, so the cache point lands on a
            # block that survived translation. It is skipped when a caller-placed point already marked one.
            # Per-call trailing blocks apply only to the cache-target message, which is where a producer
            # appends content rebuilt every call.
            if message_idx == cache_target_idx and not marked:
                if self._attach_cache_control(formatted_contents, configured_ttl, dynamic_trailing_blocks):
                    logger.debug("msg_idx=<%d> | added cache point to last user message", message_idx)
                else:
                    logger.debug("msg_idx=<%d> | no cacheable content block, skipped cache point", message_idx)

            if formatted_contents:
                formatted_messages.append(({"content": formatted_contents, "role": message["role"]}, message))

        if dropped_unsigned_reasoning:
            logger.warning("Unsigned reasoning content is not supported by Anthropic | skipped content blocks")

        _log_skipped_blocks(logger, skipped)
        return _request_messages(formatted_messages, self.model_info.capabilities.temporary_messages is True)

    @classmethod
    def _attach_cache_control(
        cls, formatted_contents: list[dict[str, Any]], ttl: str | None, skip_trailing: int = 0
    ) -> bool:
        """Mark the last already-formatted block that the API accepts ``cache_control`` on.

        Scans backwards because the nearest block may be a type the API rejects (a ``thinking`` block,
        for example) or may have been dropped in translation.

        Args:
            formatted_contents: Blocks formatted so far for the current message. Mutated in place.
            ttl: Optional TTL duration carried by the cache point.
            skip_trailing: Trailing blocks rebuilt every call; the cache point stays ahead of them, since a
                prefix that changes every call is written every call and never read.

        Returns:
            True when a block was marked, False when none of the blocks can carry a cache point.
        """
        durable = formatted_contents[: len(formatted_contents) - skip_trailing]
        for block in reversed(durable):
            if block.get("type") in _CACHEABLE_BLOCK_TYPES:
                block["cache_control"] = cache_control(ttl)
                return True

        return False

    def _auto_caching_unsupported(self) -> bool:
        """Whether the default ``"auto"`` strategy must skip caching for this model.

        ``"auto"`` defers to the model info: a model it says does not support prompt caching gets no
        cache points. An explicit strategy caches regardless.
        """
        cache_config = self.config.get("cache_config")
        if cache_config is None or cache_config.strategy != "auto":
            return False

        if self.model_info.capabilities.prompt_caching != "unsupported":
            return False

        # Caller depth varies, so stacklevel=1 pins dedup to this line (once per process).
        warnings.warn(
            "cache_config is enabled but the model info says this model does not support prompt caching;"
            " prompt caching is disabled",
            stacklevel=1,
        )
        return True

    def _section_ttls(self) -> SectionTTLs:
        """The TTL of each cache section, the deprecated ``cache_tools`` standing in for an unset ``tools_ttl``."""
        cache_config = self.config.get("cache_config")
        if cache_config is None:
            return SectionTTLs(None, None, None)
        return section_ttls(cache_config, self.config.get("cache_tools"))

    def _resolve_tools_cache(self) -> dict[str, Any] | None:
        """Return the Anthropic ``cache_control`` payload for tool definitions, if enabled.

        An explicitly set ``cache_config.tools_ttl`` takes precedence; when it is left unset (None) the
        deprecated model-level ``cache_tools`` applies if it is set, so existing configs keep working, and the
        tools are cached otherwise.
        """
        cache_config = self.config.get("cache_config")
        if cache_config is None or (cache_config.tools_ttl is None and self.config.get("cache_tools")):
            return None if self._auto_caching_unsupported() else self._resolve_deprecated_cache_tools()

        if cache_config.tools_ttl is False or cache_config.strategy not in ("auto", "anthropic"):
            return None

        if self._auto_caching_unsupported():
            return None

        return cache_control(self._section_ttls().tools)

    def _resolve_deprecated_cache_tools(self) -> dict[str, Any] | None:
        """Resolve tool caching from the deprecated model-level ``cache_tools`` option.

        Reached when ``cache_tools`` stands in for an unset ``cache_config.tools_ttl``, or without a ``cache_config``.
        """
        cache_tools = self.config.get("cache_tools")
        if not cache_tools:
            return None

        ttl = cache_tools.ttl if isinstance(cache_tools, CacheToolsConfig) else None
        if not ttl:
            cache_config = self.config.get("cache_config")
            if cache_config and cache_config.strategy in ("auto", "anthropic"):
                ttl = self._section_ttls().tools
        return cache_control(ttl)

    def _manage_cache_points(self, messages: Messages) -> tuple[Messages, int | None]:
        """Return a copy of messages carrying at most one cache point, and the message that owns it.

        A cache point in the last user message is kept where it sits; extras there, and points in earlier
        messages, are stripped so they cannot accumulate one per turn against the API's shared budget.

        Args:
            messages: List of message objects to manage cache points for.

        Returns:
            A new list of messages and the index of the message that owns the cache point, or None when no
            user message can carry one. The input is never modified.
        """
        cache_config = self.config.get("cache_config")
        if not cache_config:
            return messages, None

        strategy: str = cache_config.strategy
        if strategy not in ("auto", "anthropic"):
            # Caller depth varies, so stacklevel=1 pins dedup to this line (once per distinct strategy value).
            warnings.warn(
                f"cache_config.strategy={strategy!r} is an unknown cache strategy; prompt caching is disabled",
                stacklevel=1,
            )
            return messages, None

        if self._auto_caching_unsupported() or cache_config.messages_ttl is False:
            return messages, None

        target_idx = next(
            (
                idx
                for idx in reversed(range(len(messages)))
                if messages[idx]["role"] == "user"
                and any("cachePoint" not in block for block in messages[idx]["content"])
            ),
            None,
        )
        if target_idx is None:
            logger.debug("no user message with content | skipped cache point")

        copied: list[Message] = []
        stripped = 0
        for msg_idx, message in enumerate(messages):
            content: list[ContentBlock] = []
            honored = False
            for block in message["content"]:
                if "cachePoint" not in block:
                    content.append(block)
                elif msg_idx == target_idx and not honored:
                    honored = True
                    content.append(block)
                else:
                    stripped += 1
            copied.append({"role": message["role"], "content": content})

        if stripped:
            logger.warning(
                "count=<%d> | stripped extra cache points, cache_config keeps the first cache point in the "
                "last user message; unset cache_config to keep every cache point",
                stripped,
            )

        return copied, target_idx

    def format_request(
        self,
        messages: Messages,
        tool_specs: list[ToolSpec] | None = None,
        system_prompt: str | None = None,
        tool_choice: ToolChoice | None = None,
        dynamic_trailing_blocks: int = 0,
        *,
        system_prompt_content: list[SystemContentBlock] | None = None,
        deferred_tools: Collection[str] = frozenset(),
        tool_search: ToolSearchMode | None = None,
    ) -> dict[str, Any]:
        """Format an Anthropic streaming request.

        Args:
            messages: List of message objects to be processed by the model.
            tool_specs: List of tool specifications to make available to the model.
            system_prompt: Plain string system prompt. Ignored when system_prompt_content is provided.
            tool_choice: Selection strategy for tool invocation.
            dynamic_trailing_blocks: How many trailing blocks of the last user message are rebuilt on
                every call, so the cache point stays ahead of them.
            system_prompt_content: Structured system prompt content blocks, which can carry a cache point.
            deferred_tools: Set by the SDK's deferred tool loading: names of the tools in ``tool_specs`` the request
                defers. A model that defers tools natively gets them with ``defer_loading``; every other model
                ignores it.
            tool_search: Set by the SDK's deferred tool loading: how the request's deferred tools are searched. Under
                ``"auto"`` or ``"server"``, the provider's tool search takes the place of ``search_tools`` on a model
                that defers natively.

        Returns:
            An Anthropic streaming request.

        Raises:
            TypeError: If a message contains a content block type that cannot be converted to an Anthropic-compatible
                format.
            ValueError: If params sets a sampling parameter both directly and in extra_body, or sets one while the
                request uses API version 2026-10-21 or later.
        """
        if self.model_info.capabilities.server_side_summary is True:
            messages = _from_last_compaction(messages)
        deferral = self._deferred_tools_request(tool_specs or [], deferred_tools, tool_search)
        tool_specs, deferred_tools = deferral.tool_specs, deferral.deferred_tools
        # Requests that skip ModelProxy, such as server-side summaries and native token counts, can carry references.
        messages = with_tool_reference_text(messages, tool_specs, deferred_tools)
        messages = _with_listed_tool_search_results(messages, {spec["name"] for spec in tool_specs})
        messages, cache_target_idx = self._manage_cache_points(messages)

        tools = _format_function_tools(tool_specs, deferred_tools, loader_for(tool_search), deferral.loader_listing)

        params = self._format_request_params()
        server_tools = [*(self.config.get("anthropic_tools") or []), *(params.get("tools") or [])]
        # A request takes one tool search, so one the caller configured stands in for the provider's.
        has_tool_search = any(str(tool.get("type", "")).startswith("tool_search_tool_") for tool in server_tools)
        needed = [] if has_tool_search else list(deferral.server_tools)
        # Forcing a tool means this turn must call a function tool, so server tools are left out.
        if tool_choice is None or "auto" in tool_choice:
            # Copied so the cache_control below never lands on the caller's config.
            tools.extend(dict(tool) for tool in [*server_tools, *needed])
        elif server_tools:
            logger.warning(
                "tool_choice=<%s>, server_tools=<%s> | forced tool call, omitting server tools",
                next(iter(tool_choice), None),
                [tool.get("name") for tool in server_tools],
            )

        # A cache_control on the final tool caches all of them, so one cache point suffices. Deferred tools are left
        # out of the cached prefix and the API rejects cache_control on them.
        cached_tools = [tool for tool in tools if not tool.get("defer_loading")]
        tools_cache_control = self._resolve_tools_cache() if cached_tools else None
        if tools_cache_control:
            cached_tools[-1]["cache_control"] = tools_cache_control

        system = self._format_system_prompt(system_prompt, system_prompt_content)
        if deferral.system_listing:
            system = _with_system_tool_listing(system, deferral.system_listing)

        request = {
            "max_tokens": self._resolve_max_tokens(self.config),
            "messages": self._format_request_messages(messages, cache_target_idx, dynamic_trailing_blocks),
            "model": self.config["model_id"],
            **(self._format_tool_choice(tool_choice)),
            **({"system": system} if system else {}),
            **params,
            "tools": tools,
        }

        _limit_cache_points(
            request,
            bool(tools_cache_control)
            and defaults_tools_point(self.config.get("cache_config"), self.config.get("cache_tools")),
        )

        if self.model_info.capabilities.server_side_summary is True and any(
            _is_compaction(block) for message in messages for block in message["content"]
        ):
            request = self._with_beta(request, COMPACTION_BETA)
        if any("clear_at" in message for message in request["messages"]):
            request = self._with_beta(request, TURN_SCOPED_SYSTEM_BETA)
        if self._stale_thinking and not self._stale_thinking.keys().isdisjoint(
            replayed_thinking_keys(self.config["model_id"], request["messages"])
        ):
            request = self._request_with_drop_block(request) or request
        if isinstance(self.client, anthropic.AsyncAnthropicBedrock):
            request["extra_body"] = {
                "anthropic_version": _BEDROCK_INVOKE_MODEL_API_VERSION,
                **request.get("extra_body", {}),
            }

        return request

    def _deferred_tools_request(
        self, tool_specs: list[ToolSpec], deferred_tools: Collection[str], tool_search: ToolSearchMode | None
    ) -> _DeferredToolsRequest:
        """How a request sends its deferred tools.

        A model that defers natively gets them with ``defer_loading``, and a listing of them, since the API hides them
        until they are loaded: in the loader's description, or in the system prompt when the provider's tool search
        takes the loader's place.
        """
        if self.model_info.capabilities.deferred_tool_loading != "native":
            deferred_tools = frozenset()
        deferred = [spec for spec in tool_specs if spec["name"] in deferred_tools]
        if not deferred:
            return _DeferredToolsRequest(tool_specs, deferred_tools)
        context_window = self.model_info.limits.context_window or DEFAULT_CONTEXT_WINDOW_LIMIT
        listing = loader_listing(tool_search, deferred, context_window)
        if tool_search not in ("auto", "server"):
            return _DeferredToolsRequest(tool_specs, deferred_tools, loader_listing=listing)
        return _DeferredToolsRequest(
            [spec for spec in tool_specs if spec["name"] != SEARCH_TOOLS_TOOL_NAME],
            deferred_tools,
            system_listing=listing,
            server_tools=(_TOOL_SEARCH_TOOL,),
        )

    def _format_summary(self, summary: SummaryBlock) -> dict[str, Any]:
        """Format a summary as a compaction block when Anthropic wrote it and compaction is enabled, else as text."""
        if summary.get("provider") != "anthropic" or self.model_info.capabilities.server_side_summary is not True:
            return {"type": "text", "text": summary["text"]}
        signature = summary.get("signature")
        return {"type": "compaction", "content": summary["text"], **({"signature": signature} if signature else {})}

    def _with_beta(self, request: dict[str, Any], beta: str) -> dict[str, Any]:
        """Return the request with ``beta`` added to its ``anthropic-beta`` header."""
        extra_headers = dict(request.get("extra_headers") or {})
        # Request headers replace client headers of the same name, so betas set on the client are carried over.
        configured = extra_headers.get("anthropic-beta") or self.client.default_headers.get("anthropic-beta")
        betas = [value.strip() for value in configured.split(",")] if isinstance(configured, str) else []
        if beta not in betas:
            betas.append(beta)
        extra_headers["anthropic-beta"] = ",".join(value for value in betas if value)
        return {**request, "extra_headers": extra_headers}

    def _format_request_params(self) -> dict[str, Any]:
        """Return the config params with sampling parameters routed through ``extra_body``.

        Returns:
            The params to spread into the request.

        Raises:
            ValueError: If a sampling parameter is set both in params and in params["extra_body"], or if sampling
                parameters are set while the request uses API version 2026-10-21 or later.
        """
        params = dict(self.config.get("params") or {})
        sampling_params = {key: params.pop(key) for key in _SAMPLING_PARAMS & params.keys()}
        extra_body = dict(params.get("extra_body") or {})

        if conflicts := sampling_params.keys() & extra_body.keys():
            raise ValueError(f"params=<{sorted(conflicts)}> | set both in params and in params['extra_body']")
        if sampling_params:
            params["extra_body"] = extra_body = {**sampling_params, **extra_body}

        sent_sampling_params = _SAMPLING_PARAMS & extra_body.keys()
        api_version = self._api_version()
        if sent_sampling_params and _is_current_api_version(api_version):
            raise ValueError(
                f"params=<{sorted(sent_sampling_params)}>, anthropic_version=<{api_version}> | sampling parameters "
                f"are not accepted by this API version; remove them, or pin the API version with "
                f'client_args={{"default_headers": {{"anthropic-version": "{_LEGACY_API_VERSION}"}}}} '
                "(or set the same default_headers on your client=) "
                "(Claude 4.6 and earlier honor them; Claude 4.7 and later accept only the defaults)"
            )
        return params

    def _api_version(self) -> str | None:
        """The ``anthropic-version`` the request will send; None when the client is a stub without real headers."""
        request_headers = (self.config.get("params") or {}).get("extra_headers") or {}
        client_headers = getattr(self.client, "default_headers", None)
        # The SDK lists its own lowercase default after any user header, so the first match is the user's.
        for headers in (request_headers, client_headers):
            if not isinstance(headers, Mapping):
                continue
            for name, value in headers.items():
                if name.lower() == _API_VERSION_HEADER and isinstance(value, str):
                    return value
        return None

    def _request_with_drop_block(self, request: dict[str, Any]) -> dict[str, Any] | None:
        """Return the request with stale thinking blocks dropped, or None if it cannot change."""
        tool_forced = request.get("tool_choice", {}).get("type") in ("any", "tool")
        thinking = thinking_with_drop_block(request.get("thinking"), tool_forced)
        if thinking is None:
            return None
        return {**self._with_beta(request, THINKING_BINDING_BETA), "thinking": thinking}

    def _format_system_prompt(
        self, system_prompt: str | None, system_prompt_content: list[SystemContentBlock] | None
    ) -> str | list[dict[str, Any]] | None:
        """Format the system prompt for the Anthropic API, auto-injecting a cache point at its end.

        Args:
            system_prompt: Plain string system prompt. Ignored when system_prompt_content is provided.
            system_prompt_content: Structured system prompt content blocks.

        Returns:
            The API system value (string or text blocks), or None when no system prompt is given.
        """
        cache_config = self.config.get("cache_config")
        if (
            cache_config is None
            or cache_config.strategy not in ("auto", "anthropic")
            or self._auto_caching_unsupported()
        ):
            managed_ttl: str | None = None
            auto_inject = False
        else:
            system_prompt_ttl = cache_config.system_prompt_ttl
            managed_ttl = self._section_ttls().system_prompt
            auto_inject = system_prompt_ttl is not False

        if system_prompt_content is None:
            if not system_prompt:
                return None
            if not auto_inject:
                return system_prompt
            return [{"type": "text", "text": system_prompt, "cache_control": cache_control(managed_ttl)}]

        formatted: list[dict[str, Any]] = []
        placed = False
        for block in system_prompt_content:
            if "cachePoint" in block:
                if formatted and "cache_control" in formatted[-1]:
                    logger.warning("stripped an extra system cache point | keeping the earlier point on the block")
                elif self._attach_cache_control(formatted, block["cachePoint"].get("ttl") or managed_ttl):
                    placed = True
                continue
            if "text" in block:
                formatted.append({"type": "text", "text": block["text"]})

        if not formatted:
            return None
        if auto_inject and not placed:
            formatted[-1]["cache_control"] = cache_control(managed_ttl)
        return formatted

    @staticmethod
    def _validate_anthropic_tools(anthropic_tools: list[dict[str, Any]]) -> None:
        """Validate that anthropic_tools does not contain function tool definitions.

        Args:
            anthropic_tools: List of Anthropic tools to validate.

        Raises:
            ValueError: If any tool carries an input_schema.
        """
        for tool in anthropic_tools:
            if "input_schema" in tool:
                raise ValueError(
                    "anthropic_tools should not contain function tool definitions. "
                    "Use the standard tools interface for function calling tools. "
                    "anthropic_tools is reserved for Anthropic server-side tools like "
                    "web_search, web_fetch, and code_execution."
                )

    @staticmethod
    def _format_citation(citation: dict[str, Any]) -> CitationsDelta:
        """Format an Anthropic citation into a Strands citation delta.

        Args:
            citation: An Anthropic citation object from a `citations_delta` event.

        Returns:
            The formatted citation delta.
        """
        formatted: CitationsDelta = {}

        if title := citation.get("title") or citation.get("document_title"):
            formatted["title"] = title

        if cited_text := citation.get("cited_text"):
            formatted["sourceContent"] = [{"text": cited_text}]

        match citation.get("type"):
            case "web_search_result_location":
                url = citation.get("url") or ""
                web: WebLocation = {"url": url}
                if domain := urlparse(url).hostname:
                    web["domain"] = domain
                web_location: WebLocationDict = {"web": web}
                formatted["location"] = web_location

            case "search_result_location":
                search_location: SearchResultLocationDict = {
                    "searchResultLocation": {
                        "searchResultIndex": citation.get("search_result_index", 0),
                        "start": citation.get("start_block_index", 0),
                        "end": citation.get("end_block_index", 0),
                    }
                }
                formatted["location"] = search_location

            case "char_location":
                char_location: DocumentCharLocationDict = {
                    "documentChar": {
                        "documentIndex": citation.get("document_index", 0),
                        "start": citation.get("start_char_index", 0),
                        "end": citation.get("end_char_index", 0),
                    }
                }
                formatted["location"] = char_location

            case "page_location":
                page_location: DocumentPageLocationDict = {
                    "documentPage": {
                        "documentIndex": citation.get("document_index", 0),
                        "start": citation.get("start_page_number", 0),
                        "end": citation.get("end_page_number", 0),
                    }
                }
                formatted["location"] = page_location

            case "content_block_location":
                chunk_location: DocumentChunkLocationDict = {
                    "documentChunk": {
                        "documentIndex": citation.get("document_index", 0),
                        "start": citation.get("start_block_index", 0),
                        "end": citation.get("end_block_index", 0),
                    }
                }
                formatted["location"] = chunk_location

            case unknown_type:
                logger.warning("citation_type=<%s> | unsupported citation location | skipping", unknown_type)

        return formatted

    @staticmethod
    def _log_server_tool_block(content_block: Any) -> None:
        """Log a skipped server-side tool block, at warning level when the tool returned an error.

        Args:
            content_block: The `content_block` of a `content_block_start` event.
        """
        error_code = getattr(getattr(content_block, "content", None), "error_code", None)
        if error_code is not None:
            logger.warning("block_type=<%s>, error_code=<%s> | server-side tool failed", content_block.type, error_code)
        else:
            logger.debug("block_type=<%s> | skipping server-side tool block", content_block.type)

    @staticmethod
    def _format_tool_choice(tool_choice: ToolChoice | None) -> dict:
        if tool_choice is None:
            return {}

        if "any" in tool_choice:
            return {"tool_choice": {"type": "any"}}
        elif "auto" in tool_choice:
            return {"tool_choice": {"type": "auto"}}
        elif "tool" in tool_choice:
            return {"tool_choice": {"type": "tool", "name": cast(ToolChoiceToolDict, tool_choice)["tool"]["name"]}}
        else:
            return {}

    def format_chunk(self, event: dict[str, Any]) -> StreamEvent:
        """Format the Anthropic response events into standardized message chunks.

        Args:
            event: A response event from the Anthropic model.

        Returns:
            The formatted chunk.

        Raises:
            RuntimeError: If chunk_type is not recognized.
                This error should never be encountered as we control chunk_type in the stream method.
        """
        match event["type"]:
            case "message_start":
                return {"messageStart": {"role": "assistant"}}

            case "content_block_start":
                content = event["content_block"]

                if content["type"] == "tool_use":
                    return {
                        "contentBlockStart": {
                            "contentBlockIndex": event["index"],
                            "start": {
                                "toolUse": {
                                    "name": content["name"],
                                    "toolUseId": content["id"],
                                }
                            },
                        }
                    }

                return {"contentBlockStart": {"contentBlockIndex": event["index"], "start": {}}}

            case "content_block_delta":
                delta = event["delta"]

                match delta["type"]:
                    case "signature_delta":
                        return {
                            "contentBlockDelta": {
                                "contentBlockIndex": event["index"],
                                "delta": {
                                    "reasoningContent": {
                                        "signature": delta["signature"],
                                        # Bound to the vendor, so any Claude model takes it back.
                                        "providerData": {
                                            "provider": "anthropic",
                                            "modelId": self.config["model_id"],
                                            "data": {},
                                        },
                                    },
                                },
                            },
                        }

                    case "thinking_delta":
                        return {
                            "contentBlockDelta": {
                                "contentBlockIndex": event["index"],
                                "delta": {
                                    "reasoningContent": {
                                        "text": delta["thinking"],
                                    },
                                },
                            },
                        }

                    case "input_json_delta":
                        return {
                            "contentBlockDelta": {
                                "contentBlockIndex": event["index"],
                                "delta": {
                                    "toolUse": {
                                        "input": delta["partial_json"],
                                    },
                                },
                            },
                        }

                    case "text_delta":
                        return {
                            "contentBlockDelta": {
                                "contentBlockIndex": event["index"],
                                "delta": {
                                    "text": delta["text"],
                                },
                            },
                        }

                    case "citations_delta":
                        return {
                            "contentBlockDelta": {
                                "contentBlockIndex": event["index"],
                                "delta": {
                                    "citation": self._format_citation(delta["citation"]),
                                },
                            },
                        }

                    case _:
                        raise RuntimeError(
                            f"event_type=<content_block_delta>, delta_type=<{delta['type']}> | unknown type"
                        )

            case "content_block_stop":
                return {"contentBlockStop": {"contentBlockIndex": event["index"]}}

            case "message_stop":
                message = event["message"]

                return {"messageStop": {"stopReason": message["stop_reason"]}}

            case "metadata":
                return {
                    "metadata": {
                        "usage": _format_usage(event["usage"]),
                        "metrics": {
                            "latencyMs": 0,  # TODO
                        },
                    }
                }

            case _:
                raise RuntimeError(f"event_type=<{event['type']} | unknown type")

    @override
    async def count_tokens(
        self,
        messages: Messages,
        tool_specs: list[ToolSpec] | None = None,
        system_prompt: str | None = None,
        system_prompt_content: list[SystemContentBlock] | None = None,
        *,
        deferred_tools: Collection[str] = frozenset(),
        tool_search: ToolSearchMode | None = None,
    ) -> int:
        """Count tokens using Anthropic's native count_tokens API.

        Uses the same message format as the Messages API to get accurate token counts
        directly from the Anthropic service.

        Args:
            messages: List of message objects to count tokens for.
            tool_specs: List of tool specifications to include in the count.
            system_prompt: Plain string system prompt. Ignored if system_prompt_content is provided.
            system_prompt_content: Structured system prompt content blocks.
            deferred_tools: Set by the SDK: names of the tools in ``tool_specs`` the request defers.
            tool_search: Set by the SDK: how the request's deferred tools are searched.

        Returns:
            Total input token count.
        """
        if self.model_info.capabilities.server_side_summary is True:
            # Count what a request sends, which starts at the last compaction block.
            messages = _from_last_compaction(messages)
        if self.config.get("use_native_token_count") is not True:
            return await super().count_tokens(
                messages,
                tool_specs,
                system_prompt,
                system_prompt_content,
                deferred_tools=deferred_tools,
                tool_search=tool_search,
            )

        try:
            request = self.format_request(
                messages,
                tool_specs,
                system_prompt,
                system_prompt_content=system_prompt_content,
                deferred_tools=deferred_tools,
                tool_search=tool_search,
            )
            # Keep only fields accepted by count_tokens; strip inference params (max_tokens, temperature, etc.)
            count_tokens_fields = {"model", "messages", "tools", "tool_choice", "system", "extra_headers"}
            request = {k: request[k] for k in request.keys() & count_tokens_fields}

            response = await self.client.messages.count_tokens(**request)
            total_tokens: int = response.input_tokens

            logger.debug(
                "model_id=<%s>, total_tokens=<%d> | native token count",
                self.config["model_id"],
                total_tokens,
            )
            return total_tokens
        except Exception as e:
            logger.debug(
                "model_id=<%s>, error=<%s> | native token counting failed, falling back to estimation",
                self.config["model_id"],
                e,
            )
            return await super().count_tokens(
                messages,
                tool_specs,
                system_prompt,
                system_prompt_content,
                deferred_tools=deferred_tools,
                tool_search=tool_search,
            )

    @override
    async def stream(
        self,
        messages: Messages,
        tool_specs: list[ToolSpec] | None = None,
        system_prompt: str | None = None,
        *,
        tool_choice: ToolChoice | None = None,
        system_prompt_content: list[SystemContentBlock] | None = None,
        structured_output_model: type[BaseModel] | None = None,
        cancel_signal: threading.Event | None = None,
        **kwargs: Any,
    ) -> AsyncGenerator[StreamEvent, None]:
        """Stream conversation with the Anthropic model.

        Args:
            messages: List of message objects to be processed by the model.
            tool_specs: List of tool specifications to make available to the model.
            system_prompt: Plain string system prompt. Ignored when system_prompt_content is provided.
            tool_choice: Selection strategy for tool invocation.
            system_prompt_content: Structured system prompt content blocks, which can carry a cache point.
            structured_output_model: Output model the call must produce; the request is then sent with the strongest
                structured output mechanism the model supports.
            cancel_signal: Event that aborts the request. Once it is set the stream stops waiting for the response
                or its next event and ends, closing the HTTP response. A signal that is already set sends no request.
            **kwargs: Additional keyword arguments for future extensibility.

        Yields:
            Formatted message chunks from the model.

        A server-side tool turn that Anthropic pauses is resumed with follow-up requests inside this call, so
        an error raised by one of those requests can surface after earlier chunks were already yielded.

        Raises:
            ContextWindowOverflowException: If the input exceeds the model's context window.
            ModelThrottledException: If the request is throttled by Anthropic.
            RuntimeError: If a paused server-side tool turn is still paused after the continuation limit.
            ValueError: If params sets a sampling parameter both directly and in extra_body, or sets one while the
                request uses API version 2026-10-21 or later.
        """
        mechanism = self._structured_output_mechanism(structured_output_model, tool_choice)

        logger.debug("formatting request")
        request = self.format_request(
            messages,
            tool_specs,
            system_prompt,
            system_prompt_content=system_prompt_content,
            tool_choice=_mechanism_tool_choice(mechanism, tool_choice),
            dynamic_trailing_blocks=kwargs.get("dynamic_trailing_blocks", 0),
            deferred_tools=kwargs.get("deferred_tools", frozenset()),
            tool_search=kwargs.get("tool_search"),
        )
        request = _with_native_output(request, mechanism, structured_output_model)
        logger.debug("request=<%s>", request)

        logger.debug("invoking model")
        usage: dict[str, int] = {}
        block_index_offset = 0
        continuations = 0
        retry_with_drop_block = False
        new_stale_thinking: set[tuple[str, str | bytes]] = set()
        retry_with_next_mechanism = False
        try:
            while True:
                if cancel_signal is not None and cancel_signal.is_set():
                    return
                async with _open_unless_cancelled(self.client.messages.stream(**request), cancel_signal) as stream:
                    if isinstance(stream, _Cancelled):
                        return
                    logger.debug("got response from model")
                    server_tools = _ServerToolCollector(self.config["model_id"], self._log_server_tool_block)
                    next_block_index = block_index_offset
                    stop_reason: str | None = None
                    events = aiter(stream)
                    while True:
                        event = await _read_unless_cancelled(events, cancel_signal)
                        if isinstance(event, _Exhausted):
                            break
                        if isinstance(event, _Cancelled):
                            return
                        if event.type not in AnthropicModel.EVENT_TYPES:
                            continue
                        if event.type == "message_start":
                            if continuations == 0:
                                yield self.format_chunk(event.model_dump())
                            continue
                        if event.type == "message_stop":
                            stop_reason = event.message.stop_reason
                            continue
                        if event.type == "content_block_start" and server_tools.start(event.index, event.content_block):
                            continue
                        if event.type == "content_block_delta" and server_tools.delta(event.index, event.delta):
                            continue
                        if event.type == "content_block_stop":
                            if (collected := server_tools.stop(event.index)) is not None:
                                for chunk in collected:
                                    yield chunk
                                continue
                            payload: dict[str, Any] = {"type": "content_block_stop", "index": event.index}
                        else:
                            payload = event.model_dump()

                        payload["index"] += block_index_offset
                        next_block_index = max(next_block_index, payload["index"] + 1)
                        yield self.format_chunk(payload)

                    message_snapshot = None
                    try:
                        snapshot = await _await_unless_cancelled(stream.get_final_message(), cancel_signal)
                    except AssertionError as e:
                        logger.warning(
                            "error=<%s> | failed to retrieve message snapshot, usage metadata unavailable", e
                        )
                    else:
                        if isinstance(snapshot, _Cancelled):
                            return
                        message_snapshot = snapshot
                        for key, value in message_snapshot.usage.model_dump().items():
                            if isinstance(value, int):
                                usage[key] = usage.get(key, 0) + value

                if stop_reason == "pause_turn":
                    if continuations >= _MAX_PAUSE_TURN_CONTINUATIONS:
                        raise RuntimeError(
                            f"server-side tool turn did not complete after {continuations} continuations"
                        )
                    if message_snapshot is not None:
                        continuations += 1
                        block_index_offset = next_block_index
                        request = {
                            **request,
                            "messages": [
                                *request["messages"],
                                {"role": "assistant", "content": message_snapshot.content},
                            ],
                        }
                        logger.debug("continuation=<%d> | resuming paused server-side tool turn", continuations)
                        continue
                    logger.warning(
                        "continuations=<%d> | paused server-side tool turn not resumed, ending turn", continuations
                    )
                    stop_reason = "end_turn"

                if stop_reason is not None:
                    # Build dict directly to avoid Pydantic serialization warnings
                    # when the message contains ParsedTextBlock objects (issue #1746)
                    yield self.format_chunk({"type": "message_stop", "message": {"stop_reason": stop_reason}})
                if usage:
                    yield self.format_chunk({"type": "metadata", "usage": usage})
                break

        except anthropic.RateLimitError as error:
            raise ModelThrottledException(str(error)) from error

        except anthropic.BadRequestError as error:
            if any(overflow_message in str(error).lower() for overflow_message in AnthropicModel.OVERFLOW_MESSAGES):
                raise ContextWindowOverflowException(str(error)) from error

            if (
                continuations == 0
                and is_thinking_binding_error(error)
                and self._request_with_drop_block(request) is not None
            ):
                new_stale_thinking = (
                    replayed_thinking_keys(self.config["model_id"], request["messages"]) - self._stale_thinking.keys()
                )
            retry_with_drop_block = bool(new_stale_thinking)
            # A mechanism is rejected on a turn's first request, before any chunk is yielded; continuations reuse an
            # accepted one. So the request can be resent with the next mechanism, the same order BedrockModel tries
            # in a loop.
            retry_with_next_mechanism = not retry_with_drop_block and self._record_rejected_mechanism(
                error, mechanism, structured_output_model
            )
            if not (retry_with_drop_block or retry_with_next_mechanism):
                raise error

        except (anthropic.APIStatusError, ValueError) as error:
            # An error that arrives mid-stream is an event on the 200 response, not an HTTP status: anthropic raises
            # it as APIStatusError, or as a bare ValueError before 1.0.
            message = str(error)
            body = getattr(error, "body", None)
            error_type = ((body.get("error") or {}) if isinstance(body, dict) else {}).get("type")
            throttled = (
                error.status_code == _OVERLOADED_STATUS or error_type in _THROTTLING_ERROR_TYPES
                if isinstance(error, anthropic.APIStatusError)
                else any(name in message for name in _BEDROCK_THROTTLING_EVENTS)
            )
            if throttled:
                raise ModelThrottledException(message) from error
            if any(overflow in message.lower() for overflow in AnthropicModel.OVERFLOW_MESSAGES):
                raise ContextWindowOverflowException(message) from error
            raise

        if retry_with_drop_block:
            # Stale blocks stay in history, so drop_block stays on for every later request that replays them.
            logger.warning(
                "model_id=<%s> | history edit invalidated replayed thinking blocks, retrying with drop_block",
                self.config["model_id"],
            )
            record_stale_thinking(self._stale_thinking, new_stale_thinking)
        if retry_with_drop_block or retry_with_next_mechanism:
            yielded = False
            try:
                async for chunk in self.stream(
                    messages,
                    tool_specs,
                    system_prompt,
                    tool_choice=tool_choice,
                    system_prompt_content=system_prompt_content,
                    structured_output_model=structured_output_model,
                    cancel_signal=cancel_signal,
                    **kwargs,
                ):
                    yielded = True
                    yield chunk
            except Exception:
                # A rejected retry must not leave drop_block on for later requests.
                if not yielded:
                    with _stale_thinking_lock:
                        for stale_key in new_stale_thinking:
                            self._stale_thinking.pop(stale_key, None)
                raise
            return

        logger.debug("finished streaming response from model")

    @override
    async def summarize(
        self,
        messages: Messages,
        *,
        tool_specs: list[ToolSpec] | None = None,
        system_prompt: str | None = None,
        system_prompt_content: list[SystemContentBlock] | None = None,
        instructions: str | None = None,
        cancel_signal: threading.Event | None = None,
        agent_metadata: "AgentMetadata | None" = None,
        **kwargs: Any,
    ) -> SummarizeResult:
        """Summarize ``messages`` with Anthropic on-demand compaction.

        Sends the request unchanged under beta ``compact-2026-09-04``, so the thinking kept after a summary of the
        live conversation stays valid. The returned compaction block is stored as a ``summary`` block holding its
        text and signature; later requests from a model with ``server_side_summary`` rebuild the compaction block
        from it and start from it, and requests without it send the summary text. Uses the base
        :meth:`Model.summarize` when ``model_info.capabilities.server_side_summary`` is not True, when the compaction
        request fails with an API error (a rejection, an overload, a timeout or a connection error), or when the
        response holds no compaction block.

        Args:
            messages: The request to summarize, left unmodified.
            tool_specs: The request's tool specifications.
            system_prompt: The request's plain string system prompt.
            system_prompt_content: The request's structured system prompt.
            instructions: Summarization instructions replacing the API's own prompt.
            cancel_signal: Event that aborts the compaction request and the base implementation's call. A cancel is
                not a failed compaction.
            agent_metadata: Stable identity of the invoking agent, passed to the base implementation.
            **kwargs: Additional keyword arguments for future extensibility.

        Returns:
            The summary and the usage of every call made for it.
        """
        base_kwargs: dict[str, Any] = {
            "tool_specs": tool_specs,
            "system_prompt": system_prompt,
            "system_prompt_content": system_prompt_content,
            "instructions": instructions,
            "cancel_signal": cancel_signal,
            "agent_metadata": agent_metadata,
            **kwargs,
        }
        if self.model_info.capabilities.server_side_summary is not True:
            return await super().summarize(messages, **base_kwargs)

        try:
            result = await self._compact(
                messages,
                tool_specs,
                system_prompt,
                system_prompt_content,
                instructions,
                cancel_signal,
                kwargs.get("deferred_tools", frozenset()),
                kwargs.get("tool_search"),
            )
        except anthropic.APIError as error:
            # A cancel aborts the request; the base implementation then sends nothing, so this is no failure.
            if cancel_signal is not None and cancel_signal.is_set():
                result = SummarizeResult()
            else:
                logger.warning(
                    "model_id=<%s>, error=<%s> | compaction request failed | summarizing client-side",
                    self.config["model_id"],
                    error,
                )
                result = SummarizeResult()
        if result.content:
            return result

        fallback = await super().summarize(messages, **base_kwargs)
        return SummarizeResult(content=fallback.content, usage=_sum_usage(result.usage, fallback.usage))

    async def _compact(
        self,
        messages: Messages,
        tool_specs: list[ToolSpec] | None,
        system_prompt: str | None,
        system_prompt_content: list[SystemContentBlock] | None,
        instructions: str | None,
        cancel_signal: threading.Event | None = None,
        deferred_tools: Collection[str] = frozenset(),
        tool_search: ToolSearchMode | None = None,
    ) -> SummarizeResult:
        """Send ``messages`` as a compaction request; the result is empty when the response holds no compaction."""
        if cancel_signal is not None and cancel_signal.is_set():
            return SummarizeResult()
        request = self.format_request(
            messages,
            tool_specs,
            system_prompt,
            system_prompt_content=system_prompt_content,
            deferred_tools=deferred_tools,
            tool_search=tool_search,
        )
        # The API rejects these on a compaction request.
        request.pop("stop_sequences", None)
        request.pop("context_management", None)
        compaction: dict[str, Any] = {"type": "summarize", **({"instructions": instructions} if instructions else {})}
        request["extra_body"] = {**(request.get("extra_body") or {}), "compaction": compaction}
        request = self._with_beta(request, COMPACTION_BETA)

        # The Bedrock/Vertex beta resources alias the first-party stream method, which mypy rejects as a self type.
        async with _open_unless_cancelled(self.client.beta.messages.stream(**request), cancel_signal) as stream:  # type: ignore[misc]
            if isinstance(stream, _Cancelled):
                return SummarizeResult()
            final = await _await_unless_cancelled(stream.get_final_message(), cancel_signal)
            if isinstance(final, _Cancelled):
                return SummarizeResult()
            response = cast(dict[str, Any], final.to_dict())
        usage = _format_compaction_usage(response["usage"]) if response.get("usage") else None

        block = next((block for block in response.get("content") or [] if block.get("type") == "compaction"), None)
        if response.get("stop_reason") != "compaction" or not block or not block.get("content"):
            logger.debug(
                "model_id=<%s>, stop_reason=<%s> | compaction returned no summary | summarizing client-side",
                self.config["model_id"],
                response.get("stop_reason"),
            )
            return SummarizeResult(usage=usage)
        signature = block.get("signature")
        summary = SummaryBlock(
            provider="anthropic", signature=signature if isinstance(signature, str) else None, text=block["content"]
        )
        return SummarizeResult(content=[ContentBlock(summary=summary)], usage=usage)

    def _record_rejected_mechanism(
        self,
        error: anthropic.BadRequestError,
        mechanism: StructuredOutputMechanism | None,
        structured_output_model: type[BaseModel] | None,
    ) -> bool:
        """Record a structured output rejection, so the request should be resent with the next mechanism.

        Returns:
            True if the rejection was recorded; False if the error is unrelated and should surface unchanged.
        """
        if mechanism is None or structured_output_model is None:
            return False
        return handle_rejected_mechanism(
            "anthropic", self.config["model_id"], mechanism, structured_output_model, str(error)
        )

    def _structured_output_mechanism(
        self, structured_output_model: type[BaseModel] | None, tool_choice: ToolChoice | None
    ) -> StructuredOutputMechanism | None:
        """Choose the strongest structured output mechanism not yet rejected for this model."""
        if structured_output_model is None:
            return None
        mechanism = structured_output_mechanisms(
            unsupported_mechanisms("anthropic", self.config["model_id"], structured_output_model),
            cast(dict[str, Any] | None, tool_choice),
            structured_output_model,
            self.model_info,
        )[0]
        if mechanism == "native" and not _SDK_SUPPORTS_NATIVE_OUTPUT:
            warnings.warn(
                "Native structured output requires anthropic>=0.77.0; using auto tool choice instead",
                stacklevel=2,
            )
            return "auto"
        return mechanism

    @override
    async def structured_output(
        self, output_model: type[T], prompt: Messages, system_prompt: str | None = None, **kwargs: Any
    ) -> AsyncGenerator[dict[str, T | Any], None]:
        """Get structured output from the model.

        Args:
            output_model: The output model to use for the agent.
            prompt: The prompt messages to use for the agent.
            system_prompt: System prompt to provide context to the model.
            **kwargs: Additional keyword arguments for future extensibility.

        Yields:
            Model events with the last being the structured output.
        """
        tool_spec = convert_pydantic_to_tool_spec(output_model)

        response = self.stream(
            messages=prompt,
            tool_specs=[tool_spec],
            system_prompt=system_prompt,
            tool_choice=cast(ToolChoice, {"any": {}}),
            structured_output_model=output_model,
            **kwargs,
        )
        async for event in process_stream(response):
            yield event

        stop_reason, messages, _, _ = event["stop"]

        # Native structured output returns the result as JSON text instead of a tool call.
        if stop_reason == "end_turn" and (data := json_object_from_message(messages)) is not None:
            yield {"output": output_model(**data)}
            return

        if stop_reason != "tool_use":
            raise ValueError(f'Model returned stop_reason: {stop_reason} instead of "tool_use".')

        content = messages["content"]
        output_response: dict[str, Any] | None = None
        for block in content:
            # if the tool use name doesn't match the tool spec name, skip, and if the block is not a tool use, skip.
            # if the tool use name never matches, raise an error.
            if block.get("toolUse") and block["toolUse"]["name"] == tool_spec["name"]:
                output_response = block["toolUse"]["input"]
            else:
                continue

        if output_response is None:
            raise ValueError("No valid tool use or tool use input was found in the Anthropic response.")

        yield {"output": output_model(**output_response)}


def _request_messages(kept: list[tuple[dict[str, Any], Message]], temporary_messages: bool) -> list[dict[str, Any]]:
    """Return the formatted messages; with ``temporary_messages``, each user message's injected text follows it.

    Args:
        kept: The formatted messages left non-empty, each with the message it was formatted from.
        temporary_messages: Whether to send injected text as turn-scoped system messages.

    Returns:
        The messages to send.
    """
    if not temporary_messages:
        return [formatted for formatted, _ in kept]
    request_messages: list[dict[str, Any]] = []
    for index, (formatted, source) in enumerate(kept):
        request_messages.append(formatted)
        system_message = _turn_scoped_system_message(source)
        next_is_user = index + 1 < len(kept) and kept[index + 1][0]["role"] == "user"
        # The API rejects one followed directly by a user message. No assistant turn can have read it.
        if system_message and formatted["role"] == "user" and not next_is_user:
            request_messages.append(system_message)
    return request_messages


def _turn_scoped_system_message(message: Message) -> dict[str, Any] | None:
    """The message's injected text as a system message the model reads only until a later user message exists.

    Once cleared, it stays in the request but renders nothing, so the history before every later assistant turn is
    sent unchanged. Never carries ``cache_control``: a cleared message is not part of any cache key.

    Args:
        message: A message of the conversation.

    Returns:
        The system message, or None when the message has no injected text.
    """
    content = [
        {"type": "text", "text": block["injected"]["text"]} for block in message["content"] if "injected" in block
    ]
    if not content:
        return None
    return {"role": "system", "content": content, "clear_at": "next_user_message"}
