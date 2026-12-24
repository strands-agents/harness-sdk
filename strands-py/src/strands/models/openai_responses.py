"""OpenAI model provider using the Responses API.

Built-in tools (e.g. web_search, file_search, code_interpreter) can be passed via the
``params`` configuration and will be merged with any agent function tools in the request.

All built-in tools produce text responses that stream correctly. Limitations on tool-specific
metadata:

- web_search (supported): Full support including URL citations.
- file_search (partial): File citation annotations not emitted (no matching CitationLocation variant).
- code_interpreter (partial): Executed code and stdout/stderr not surfaced.
- mcp (partial): Approval flow and ``mcp_list_tools``/``mcp_call`` events not surfaced.
- shell (partial): Local (client-executed) mode not supported.
- tool_search (not supported): Requires ``defer_loading`` on function tools, which is not supported.
- image_generation (not supported): Requires image content block delta support in the event loop.
- computer_use_preview (not supported): Requires a developer-managed screenshot/action loop.

Docs: https://platform.openai.com/docs/api-reference/responses
"""

import base64
import json
import logging
import mimetypes
import os
from collections import Counter
from collections.abc import AsyncGenerator, AsyncIterator, Collection
from contextlib import asynccontextmanager
from dataclasses import dataclass
from importlib.metadata import version as get_package_version
from types import SimpleNamespace
from typing import Any, Protocol, TypedDict, TypeVar, cast
from urllib.parse import urlparse

from packaging.version import Version
from pydantic import BaseModel
from typing_extensions import NotRequired, Unpack, override

# Validate OpenAI SDK version at import time - Responses API requires v2.0.0+
# A major version bump is proposed in https://github.com/strands-agents/harness-sdk/pull/1370
_MIN_OPENAI_VERSION = Version("2.0.0")

try:
    _openai_version = Version(get_package_version("openai"))
    if _openai_version < _MIN_OPENAI_VERSION:
        raise ImportError(
            f"OpenAIResponsesModel requires openai>={_MIN_OPENAI_VERSION} (found {_openai_version}). "
            "Install/upgrade with: pip install -U openai. "
            "For older SDKs, use OpenAIModel (Chat Completions)."
        )
except ImportError:
    # Re-raise ImportError as-is (covers both our explicit raise above and missing openai package)
    raise
except Exception as e:
    raise ImportError(
        f"OpenAIResponsesModel requires openai>={_MIN_OPENAI_VERSION}. Install with: pip install -U openai"
    ) from e

import openai  # noqa: E402 - must import after version check

from ..agent.agent_metadata import AgentMetadata  # noqa: E402
from ..tools._search_tools import (  # noqa: E402
    SEARCH_TOOLS_TOOL_NAME,
    ToolSearchMode,
    loader_for,
    loader_listing,
    with_tool_listing,
)
from ..types.citations import WebLocationDict  # noqa: E402
from ..types.content import (  # noqa: E402
    ContentBlock,
    ContentBlockStartToolUse,
    Messages,
    ReasoningContentBlock,
    ReasoningProviderData,
    Role,
    ServerToolBlock,
    SystemContentBlock,
)
from ..types.event_loop import Usage  # noqa: E402
from ..types.exceptions import ContextWindowOverflowException, ModelThrottledException  # noqa: E402
from ..types.media import ImageContent  # noqa: E402
from ..types.streaming import StreamEvent  # noqa: E402
from ..types.tools import ToolChoice, ToolResult, ToolSpec, ToolUse  # noqa: E402
from ._defaults import DEFAULT_CONTEXT_WINDOW_LIMIT, resolve_config_metadata  # noqa: E402
from ._model_info import (  # noqa: E402
    SERVER_SIDE_SUMMARY_OFF,
    ModelCapabilities,
    ModelInfo,
    lookup_model_info,
    lookup_system_prompt_placement,
)
from ._openai_bedrock import BedrockMantleConfig, resolve_bedrock_client_args  # noqa: E402
from ._openai_cache import CACHE_LIFETIMES, apply_cache_config  # noqa: E402
from ._openai_errors import classify_openai_error  # noqa: E402
from ._tool_references import (  # noqa: E402
    reference_text,
    stub,
    with_tool_reference_text,
)
from ._validation import _has_location_source, _log_skipped_blocks, validate_config_keys  # noqa: E402
from .model import BaseModelConfig, CacheConfig, Model  # noqa: E402
from .openai import _format_document_filename  # noqa: E402

logger = logging.getLogger(__name__)

T = TypeVar("T", bound=BaseModel)

# Maximum file size for media content in tool results (20MB)
_MAX_MEDIA_SIZE_BYTES = 20 * 1024 * 1024
_MAX_MEDIA_SIZE_LABEL = "20MB"
_DEFAULT_MIME_TYPE = "application/octet-stream"
_CONTEXT_WINDOW_OVERFLOW_MSG = "OpenAI Responses API threw context window overflow error"
_RATE_LIMIT_MSG = "OpenAI Responses API threw rate limit error"
# Input content types that accept prompt_cache_breakpoint (gpt-5.6+).
_CACHEABLE_INPUT_TYPES = frozenset({"input_text", "input_image", "input_file"})
_REASONING_PROVIDER = "openai_responses"
"""The ``providerData.provider`` tag of the reasoning items and server tool blocks this provider captures."""
_ENCRYPTED_REASONING = "reasoning.encrypted_content"


def _set_encrypted_reasoning(request: dict[str, Any], requested: bool) -> None:
    """Add encrypted reasoning to a stateless request's include, or remove it, even the caller's, once rejected.

    An explicit ``None`` include opts out of the SDK default.
    """
    include = request.get("include", [])
    if requested and include is not None:
        # The encrypted reasoning is what lets the next stateless request continue from it.
        if _ENCRYPTED_REASONING not in include:
            request["include"] = [*include, _ENCRYPTED_REASONING]
        return
    kept = [value for value in include or [] if value != _ENCRYPTED_REASONING]
    if kept:
        request["include"] = kept
    else:
        request.pop("include", None)


class _OpenAIResponsesStreamError(RuntimeError):
    """Error reported by a terminal OpenAI Responses API stream event."""

    def __init__(self, message: str | None, code: str | None) -> None:
        super().__init__(message or "OpenAI Responses API response failed")
        self.code = code


async def _close_response_stream(response: Any) -> None:
    """Release the Responses stream after iteration stops.

    ``AsyncStream`` closes the socket in ``close()``. A bare async iterator only has ``aclose()``.
    """
    close = getattr(response, "close", None)
    if close is None:
        close = response.aclose
    await close()


def _encode_media_to_data_url(data: bytes, format_ext: str, media_type: str = "image") -> str:
    """Encode media bytes to a base64 data URL with size validation.

    Args:
        data: Raw bytes of the media content.
        format_ext: File format extension (e.g., "png", "pdf").
        media_type: Type of media for error messages ("image" or "document").

    Returns:
        Base64-encoded data URL string.

    Raises:
        ValueError: If the media size exceeds the maximum allowed size.
    """
    if len(data) > _MAX_MEDIA_SIZE_BYTES:
        raise ValueError(
            f"{media_type.capitalize()} size {len(data)} bytes exceeds maximum of"
            f" {_MAX_MEDIA_SIZE_BYTES} bytes ({_MAX_MEDIA_SIZE_LABEL})"
        )
    mime_type = mimetypes.types_map.get(f".{format_ext}", _DEFAULT_MIME_TYPE)
    encoded_data = base64.b64encode(data).decode("utf-8")
    return f"data:{mime_type};base64,{encoded_data}"


def _format_input_image(image: ImageContent) -> dict[str, Any]:
    """Format an image block as a Responses API input_image part.

    Args:
        image: Image content block.

    Returns:
        Responses API input_image part.

    Raises:
        ValueError: If the image size exceeds the maximum allowed size.
    """
    input_image: dict[str, Any] = {
        "type": "input_image",
        "image_url": _encode_media_to_data_url(image["source"]["bytes"], image["format"], "image"),
    }
    if image.get("detail") is not None:
        input_image["detail"] = image["detail"]
    return input_image


class _ToolCallInfo(TypedDict):
    """Internal type for tracking tool call information during streaming."""

    name: str
    arguments: str
    call_id: str
    item_id: str
    namespace: NotRequired[str | None]


@dataclass(frozen=True)
class _DeferredToolsRequest:
    """How a request to a model that defers tools natively sends its deferred tools and their loads.

    With ``defer_loading``, and loaded by the provider's tool search, or by the SDK's loader as a client tool search.

    Attributes:
        deferred: The tools the request defers.
        on_server: Whether the API searches the deferred tools itself, in place of the loader.
        tool_specs: The request's tool specs by name, which a client tool search output loads.
        listing: The listing of the deferred tools, which the client tool search shows.
        search_calls: IDs of the loader calls in the messages that loaded tools, which go as client tool searches.
        search_loaded: The tools those client tool searches loaded, which the API puts each in a namespace of its own.
    """

    deferred: Collection[str]
    on_server: bool
    tool_specs: dict[str, ToolSpec]
    listing: str
    search_calls: frozenset[str]
    search_loaded: frozenset[str]


def _function_tool(spec: ToolSpec, deferred: bool) -> dict[str, Any]:
    """A tool spec as a function tool."""
    return {
        "type": "function",
        "name": spec["name"],
        "description": spec.get("description", ""),
        "parameters": spec["inputSchema"]["json"],
        **({"defer_loading": True} if deferred else {}),
    }


def _format_tools(
    tool_specs: list[ToolSpec], deferral: _DeferredToolsRequest | None, existing_tools: list[Any]
) -> list[dict[str, Any]]:
    """The request's tools: a function per spec, each deferred one with ``defer_loading``.

    When the request defers tools, ``search_tools`` becomes a client tool search, or the provider's tool search takes
    its place under ``tool_search`` "auto" or "server" or when the caller configured one, since a request takes one tool
    search.
    """
    deferred = deferral.deferred if deferral else frozenset()
    configured = any(isinstance(tool, dict) and tool.get("type") == "tool_search" for tool in existing_tools)
    tools: list[dict[str, Any]] = []
    for spec in tool_specs:
        if deferral is None or not deferred or spec["name"] != SEARCH_TOOLS_TOOL_NAME:
            tools.append(_function_tool(spec, spec["name"] in deferred))
        elif not deferral.on_server and not configured:
            # The loader as a client tool search that lists the deferred tools, since the model can't see them.
            description = with_tool_listing(spec["description"], deferral.listing)
            tools.append(
                {
                    "type": "tool_search",
                    "execution": "client",
                    "description": description,
                    "parameters": spec["inputSchema"]["json"],
                }
            )
    if deferral is not None and deferral.on_server and not configured:
        tools.append({"type": "tool_search"})
    return tools


def _deferred_tools_request(
    messages: Messages,
    tool_specs: list[ToolSpec],
    deferred_tools: Collection[str],
    tool_search: ToolSearchMode | None,
    model_info: ModelInfo,
) -> _DeferredToolsRequest | None:
    """How the request sends deferred tools and their loads, or None when it doesn't defer them natively.

    None when the model doesn't, or the model loads by name: a deferred function loads only through tool search, so
    only a call that searches (``search_tools``) defers natively.
    """
    if model_info.capabilities.deferred_tool_loading != "native" or tool_search is None:
        return None
    context_window = model_info.limits.context_window or DEFAULT_CONTEXT_WINDOW_LIMIT
    search_calls, search_loaded = _loading_search_calls(messages)
    return _DeferredToolsRequest(
        deferred=deferred_tools,
        on_server=bool(deferred_tools) and tool_search != "client",
        tool_specs={spec["name"]: spec for spec in tool_specs},
        listing=loader_listing(
            tool_search, [spec for spec in tool_specs if spec["name"] in deferred_tools], context_window
        ),
        search_calls=search_calls,
        search_loaded=search_loaded,
    )


def _with_stubs(
    tool_specs: list[ToolSpec],
    deferred_tools: Collection[str],
    tool_search: ToolSearchMode | None,
    model_info: ModelInfo,
) -> list[ToolSpec]:
    """The call's tool specs, each deferred one as a stub when the model defers natively but the call loads by name.

    As on a model that takes stubs; a model that takes stubs already got them from the agent.
    """
    loads_by_name = model_info.capabilities.deferred_tool_loading == "native" and tool_search is None
    if not deferred_tools or not loads_by_name:
        return tool_specs
    loader = loader_for(tool_search)
    return [stub(spec, loader) if spec["name"] in deferred_tools else spec for spec in tool_specs]


def _loading_search_calls(messages: Messages) -> tuple[frozenset[str], frozenset[str]]:
    """IDs of the loader calls whose result loaded tools, since it holds only tool references, and the tools loaded.

    Any other loader call, such as a failed load, goes as a function call with its text.
    """
    searches: set[str] = set()
    search_calls: set[str] = set()
    search_loaded: set[str] = set()
    for block in (block for message in messages for block in message["content"]):
        if "toolUse" in block and block["toolUse"]["name"] == SEARCH_TOOLS_TOOL_NAME:
            searches.add(block["toolUse"]["toolUseId"])
        tool_result = block.get("toolResult")
        if (
            tool_result is not None
            and tool_result["content"]
            and all("toolReference" in content for content in tool_result["content"])
            and tool_result["toolUseId"] in searches
        ):
            search_calls.add(tool_result["toolUseId"])
            search_loaded.update(content["toolReference"]["name"] for content in tool_result["content"])
    return frozenset(search_calls), frozenset(search_loaded)


def _format_server_tool(block: ServerToolBlock, deferral: _DeferredToolsRequest | None) -> list[dict[str, Any]]:
    """A server tool block this API wrote, as the item it came as; another provider's is left out.

    Only a model that defers tools natively gets one back, since the API rejects a tool search item for a model without
    tool search.
    """
    if deferral is not None and block["providerData"]["provider"] == _REASONING_PROVIDER:
        return [dict(block["providerData"]["data"])]
    return []


def _tool_search_output(tool_result: ToolResult, deferral: _DeferredToolsRequest) -> dict[str, Any]:
    """A loader result as the client tool search output that loads its tools, each the request still has."""
    tools = [
        _function_tool(deferral.tool_specs[content["toolReference"]["name"]], True)
        for content in tool_result["content"]
        if "toolReference" in content and content["toolReference"]["name"] in deferral.tool_specs
    ]
    return {
        "type": "tool_search_output",
        "call_id": tool_result["toolUseId"],
        "execution": "client",
        "status": "completed",
        "tools": tools,
    }


def _loaded_functions(tools: list[Any]) -> list[str]:
    """Names of the functions a tool search output loaded, those in a namespace included.

    An output whose tools yield no name is logged, since its loads then don't reach a model the conversation switches
    to.
    """
    names: list[str] = []
    for tool in tools:
        if tool.get("type") == "function":
            names.append(tool["name"])
        elif tool.get("type") == "namespace":
            names.extend(inner["name"] for inner in tool.get("tools") or [] if inner.get("type") == "function")
    if tools and not names:
        logger.warning(
            "provider=<openai>, tool_types=<%s> | tool search output loaded no function the sdk reads"
            " | its loads are not tracked",
            ",".join(str(tool.get("type")) for tool in tools),
        )
    return names


class Client(Protocol):
    """Protocol defining the OpenAI Responses API interface for the underlying provider client."""

    @property
    # pragma: no cover
    def responses(self) -> Any:
        """Responses interface."""
        ...


class OpenAIResponsesModel(Model):
    """OpenAI Responses API model provider implementation."""

    client: Client
    client_args: dict[str, Any]

    class OpenAIResponsesConfig(BaseModelConfig, total=False):
        """Configuration options for OpenAI Responses API models.

        Attributes:
            model_id: Model ID (e.g., "gpt-4o").
                For a complete list of supported models, see https://platform.openai.com/docs/models.
            params: Model parameters (e.g., max_output_tokens, temperature, etc.).
                For a complete list of supported parameters, see
                https://platform.openai.com/docs/api-reference/responses/create.
            stateful: Whether to enable server-side conversation state management.
                When True, the server stores conversation history and the client does not need to
                send the full message history with each request. Defaults to False.
            use_native_token_count: Whether to use the native OpenAI input_tokens.count API.
                When True, count_tokens() calls the OpenAI API for accurate counts.
                When False (default), skips the API call and uses the local estimator.
            cache_config: Prompt-caching configuration. OpenAI routes cache reads on
                ``cache_key`` (mapped to ``prompt_cache_key``) and honors ``ttl`` when it names an
                OpenAI retention value (``prompt_cache_retention``). On models whose ``model_info`` says
                they take cache points (GPT-5.6 and later), message checkpoints keep per-call injected
                content out of the cache; ``strategy="auto"`` or ``"anthropic"`` places them and
                ``messages_ttl=False`` disables them. There, a ``"30m"``/``"12h"`` ``messages_ttl`` sets
                each checkpoint's ``ttl`` and such a ``ttl`` sets ``prompt_cache_options.ttl``.
                ``tools_ttl`` and ``system_prompt_ttl`` have no effect. Native caching fields in
                ``params`` take precedence.
        """

        model_id: str
        params: dict[str, Any] | None
        stateful: bool
        use_native_token_count: bool
        cache_config: CacheConfig | None

    def __init__(
        self,
        client_args: dict[str, Any] | None = None,
        bedrock_mantle_config: BedrockMantleConfig | None = None,
        *,
        client: Client | None = None,
        **model_config: Unpack[OpenAIResponsesConfig],
    ) -> None:
        """Initialize provider instance.

        Args:
            client_args: Arguments for the OpenAI client.
                For a complete list of supported arguments, see https://pypi.org/project/openai/.
                May be combined with ``bedrock_mantle_config``; when both are set, the config
                derives ``base_url`` and ``api_key`` (which must not appear in ``client_args``).
            bedrock_mantle_config: Route requests through one of Amazon Bedrock's
                OpenAI-compatible endpoints, ``bedrock-mantle`` (the default) or
                ``bedrock-runtime`` via the config's ``endpoint`` key. See
                :class:`BedrockMantleConfig` for accepted keys. When set, a fresh bearer
                token is minted on every request. Cannot be combined with ``client``.
            client: Pre-configured OpenAI-compatible async client to reuse across requests, e.g. an
                ``openai.AsyncOpenAI`` pointed at an Amazon Bedrock endpoint. The model does not close it,
                and it should not be shared across asyncio event loops.
            **model_config: Configuration options for the OpenAI Responses API model.

        Raises:
            ValueError: If ``client`` is combined with ``client_args`` or ``bedrock_mantle_config``.
        """
        validate_config_keys(model_config, self.OpenAIResponsesConfig)
        self.config = dict(model_config)

        if client is not None and client_args:
            raise ValueError("Only one of 'client' or 'client_args' should be provided, not both.")
        if client is not None and bedrock_mantle_config is not None:
            raise ValueError("'bedrock_mantle_config' cannot be combined with a pre-built 'client'.")

        self._custom_client = client
        self.client_args = client_args or {}
        self._bedrock_mantle_config = bedrock_mantle_config
        # The model id whose encrypted reasoning the endpoint rejected; it is not requested or replayed again.
        self._rejected_reasoning_model_id: str | None = None

        if bedrock_mantle_config is not None and client_args:
            conflicting = [k for k in ("api_key", "base_url") if k in client_args]
            if conflicting:
                raise ValueError(
                    f"client_args must not contain {conflicting} when bedrock_mantle_config is set; "
                    "these are derived from the Mantle config automatically."
                )

        logger.debug("config=<%s> | initializing", self.config)

    def _resolve_client_args(self) -> dict[str, Any]:
        """Return the kwargs to pass to ``openai.AsyncOpenAI`` for the current request.

        Delegates to :func:`resolve_bedrock_client_args` when ``bedrock_mantle_config`` is set.
        """
        if self._bedrock_mantle_config is not None:
            return resolve_bedrock_client_args(
                self._bedrock_mantle_config, self.client_args, model_id=str(self.config.get("model_id", ""))
            )
        return self.client_args

    @asynccontextmanager
    async def _get_client(self) -> AsyncIterator[Any]:
        """Yield the injected client, or a per-request ``AsyncOpenAI`` that is closed afterwards."""
        if self._custom_client is not None:
            yield self._custom_client
        else:
            async with openai.AsyncOpenAI(**self._resolve_client_args()) as client:
                yield client

    @property
    @override
    def model_info(self) -> ModelInfo:
        """Adds whether server-side conversation storage is enabled and the reasoning this provider takes back.

        Server-side summary is reported as off. Storage is taken from the ``stateful`` configuration option. Only
        reasoning from the configured model is replayed, which the request formatting checks. Native deferred tools
        are back on for the models the shared model info lists, on the OpenAI API, where they were measured with tool
        search; a deferred function loads only through tool search, so a call that loads by name (``load_tools``)
        sends stubs. A ``model_info`` override still wins over all of these.
        """
        deferred_tool_loading = (
            lookup_model_info(self.config.get("model_id")).capabilities.deferred_tool_loading
            if urlparse(self._base_url() or "").hostname == "api.openai.com"
            else None
        )
        capabilities = ModelCapabilities(
            stateful=bool(self.config.get("stateful")),
            reasoning_provider=_REASONING_PROVIDER,
            deferred_tool_loading=deferred_tool_loading,
        )
        return ModelInfo.merge(
            super().model_info,
            SERVER_SIDE_SUMMARY_OFF,
            ModelInfo(capabilities=capabilities),
            cast(ModelInfo | None, self.config.get("model_info")),
        )

    def _base_url(self) -> str | None:
        """The base URL requests go to: the injected client's, or the one ``openai.AsyncOpenAI`` would use."""
        if self._custom_client is not None:
            base_url = getattr(self._custom_client, "base_url", None)
            return None if base_url is None else str(base_url)
        if self._bedrock_mantle_config is not None:
            return None
        return str(self.client_args.get("base_url") or os.environ.get("OPENAI_BASE_URL") or "https://api.openai.com/v1")

    @override
    def update_config(self, **model_config: Unpack[OpenAIResponsesConfig]) -> None:  # type: ignore[override]
        """Update the OpenAI Responses API model configuration with the provided arguments.

        Args:
            **model_config: Configuration overrides.
        """
        validate_config_keys(model_config, self.OpenAIResponsesConfig)
        self.config.update(model_config)

    @override
    def get_config(self) -> OpenAIResponsesConfig:
        """Get the OpenAI Responses API model configuration.

        Returns:
            The OpenAI Responses API model configuration.
        """
        return cast(
            OpenAIResponsesModel.OpenAIResponsesConfig,
            resolve_config_metadata(self.config, str(self.config.get("model_id", ""))),
        )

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
        """Count tokens using the OpenAI Responses API input_tokens.count endpoint.

        Uses the same message format as the Responses API to get accurate token counts
        directly from the OpenAI service.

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
        if tool_specs and deferred_tools:
            sent_specs = _with_stubs(tool_specs, deferred_tools, tool_search, self.model_info)
            # A call that loads by name sends stubs, so the count measures them in place of the deferred specs.
            if sent_specs is not tool_specs:
                tool_specs, deferred_tools = sent_specs, frozenset()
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
            # system_prompt_content is not used; this provider only accepts system_prompt as a plain string,
            # matching the behavior of stream(). The caller always provides system_prompt alongside
            # system_prompt_content, so the plain string is always available.
            request = self._format_request(
                messages, tool_specs, system_prompt, deferred_tools=deferred_tools, tool_search=tool_search
            )
            # Keep only fields accepted by input_tokens.count
            count_tokens_fields = {"model", "input", "instructions", "tools"}
            request = {k: request[k] for k in request.keys() & count_tokens_fields}

            async with self._get_client() as client:
                response = await client.responses.input_tokens.count(**request)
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
        model_state: dict[str, Any] | None = None,
        agent_metadata: AgentMetadata | None = None,
        **kwargs: Any,
    ) -> AsyncGenerator[StreamEvent, None]:
        """Stream conversation with the OpenAI Responses API model.

        Args:
            messages: List of message objects to be processed by the model.
            tool_specs: List of tool specifications to make available to the model.
            system_prompt: System prompt to provide context to the model.
            tool_choice: Selection strategy for tool invocation.
            model_state: Runtime state for model providers (e.g., server-side response ids).
            agent_metadata: Invoking agent's metadata.
            **kwargs: Additional keyword arguments for future extensibility.

        Yields:
            Formatted message chunks from the model.

        Raises:
            ContextWindowOverflowException: If the input exceeds the model's context window.
            ModelThrottledException: If the request is throttled by OpenAI (rate limits).
        """
        logger.debug("formatting request for OpenAI Responses API")
        request = self._format_request(
            messages,
            tool_specs,
            system_prompt,
            tool_choice,
            model_state,
            agent_metadata,
            dynamic_trailing_blocks=kwargs.get("dynamic_trailing_blocks", 0),
            deferred_tools=kwargs.get("deferred_tools", frozenset()),
            tool_search=kwargs.get("tool_search"),
        )
        self._move_new_fields_to_extra_body(request)
        logger.debug("formatted request=<%s>", request)

        logger.debug("invoking OpenAI Responses API model")

        async with self._get_client() as client:
            try:
                try:
                    response = await client.responses.create(**request)
                except openai.BadRequestError as rejection:
                    retry = self._without_rejected_reasoning(request, rejection)
                    if retry is None:
                        raise
                    # History keeps the reasoning for another model or a new instance; this one stops replaying it.
                    logger.warning(
                        "error=<%s> | endpoint rejected encrypted reasoning"
                        " | retrying and no longer requesting or replaying it",
                        rejection,
                    )
                    self._rejected_reasoning_model_id = str(self.config["model_id"])
                    request = retry
                    response = await client.responses.create(**request)

                try:
                    logger.debug("streaming response from OpenAI Responses API model")

                    yield self._format_chunk({"chunk_type": "message_start"})

                    tool_calls: dict[str, _ToolCallInfo] = {}
                    # Stateless only: a stored conversation keeps its reasoning server-side.
                    capture_reasoning = not request["store"]
                    # Ids of the reasoning items already captured, so the terminal output only adds the rest.
                    captured: set[str] = set()
                    final_usage = None
                    data_type: str | None = None
                    stop_reason: str | None = None

                    async for event in response:
                        if hasattr(event, "type"):
                            if event.type == "response.created":
                                # Capture response id for server-side conversation chaining
                                if hasattr(event, "response"):
                                    response_id = getattr(event.response, "id", None)
                                    if model_state is not None and response_id:
                                        model_state["response_id"] = response_id

                            elif event.type in (
                                "response.reasoning_text.delta",
                                "response.reasoning_summary_text.delta",
                                "response.reasoning.delta",
                            ):
                                # Reasoning content streaming:
                                # - reasoning_text: full chain-of-thought (gpt-oss models)
                                # - reasoning_summary_text: condensed summary (o-series models)
                                # - reasoning: the reasoning_text variant some OpenAI-compatible servers stream
                                chunks, data_type = self._stream_switch_content("reasoning_content", data_type)
                                for chunk in chunks:
                                    yield chunk
                                if hasattr(event, "delta") and isinstance(event.delta, str):
                                    yield self._format_chunk(
                                        {
                                            "chunk_type": "content_delta",
                                            "data_type": "reasoning_content",
                                            "data": event.delta,
                                        }
                                    )

                            elif event.type == "response.output_text.delta":
                                # Text content streaming
                                chunks, data_type = self._stream_switch_content("text", data_type)
                                for chunk in chunks:
                                    yield chunk
                                if hasattr(event, "delta") and isinstance(event.delta, str):
                                    yield self._format_chunk(
                                        {"chunk_type": "content_delta", "data_type": "text", "data": event.delta}
                                    )

                            elif event.type == "response.output_text.annotation.added":
                                # openai 3 parses the annotation into a model; openai 2 leaves it a dict.
                                annotation = getattr(event, "annotation", None)
                                if isinstance(annotation, BaseModel):
                                    annotation = annotation.model_dump()
                                if isinstance(annotation, dict):
                                    if annotation.get("type") == "url_citation":
                                        yield self._format_chunk(
                                            {
                                                "chunk_type": "content_delta",
                                                "data_type": "citation",
                                                "data": annotation,
                                            }
                                        )
                                    else:
                                        logger.warning(
                                            "annotation_type=<%s> | unsupported annotation type",
                                            annotation.get("type"),
                                        )

                            elif event.type == "response.output_item.done":
                                if capture_reasoning:
                                    chunks, data_type = self._capture_reasoning([event.item], captured, data_type)
                                    for chunk in chunks:
                                        yield chunk
                                events, data_type = self._tool_search_item_events(event.item, tool_calls, data_type)
                                for search_event in events:
                                    yield search_event

                            elif event.type == "response.output_item.added":
                                # Tool call started
                                if (
                                    hasattr(event, "item")
                                    and hasattr(event.item, "type")
                                    and event.item.type == "function_call"
                                ):
                                    call_id = getattr(event.item, "call_id", "unknown")
                                    tool_calls[call_id] = {
                                        "name": getattr(event.item, "name", ""),
                                        "arguments": "",
                                        "call_id": call_id,
                                        "item_id": getattr(event.item, "id", ""),
                                        "namespace": getattr(event.item, "namespace", None),
                                    }

                            elif event.type == "response.function_call_arguments.delta":
                                # Tool arguments streaming - accumulate deltas by item_id
                                if hasattr(event, "delta") and hasattr(event, "item_id"):
                                    for _call_id, call_info in tool_calls.items():
                                        if call_info["item_id"] == event.item_id:
                                            call_info["arguments"] += event.delta
                                            break

                            elif event.type == "response.function_call_arguments.done":
                                # Tool arguments complete - use final arguments as source of truth
                                if hasattr(event, "arguments") and hasattr(event, "item_id"):
                                    for _call_id, call_info in tool_calls.items():
                                        if call_info["item_id"] == event.item_id:
                                            call_info["arguments"] = event.arguments
                                            break

                            elif event.type == "response.failed":
                                error = getattr(event.response, "error", None)
                                raise _OpenAIResponsesStreamError(
                                    getattr(error, "message", None), getattr(error, "code", None)
                                )

                            elif event.type == "error":
                                raise _OpenAIResponsesStreamError(
                                    getattr(event, "message", None), getattr(event, "code", None)
                                )

                            elif event.type == "response.incomplete":
                                # Response stopped early (e.g., max tokens reached)
                                if hasattr(event, "response"):
                                    if hasattr(event.response, "usage"):
                                        final_usage = event.response.usage
                                    # Check if stopped due to max_output_tokens or a content filter
                                    incomplete_reason = (
                                        getattr(event.response.incomplete_details, "reason", None)
                                        if getattr(event.response, "incomplete_details", None)
                                        else None
                                    )
                                    if incomplete_reason == "max_output_tokens":
                                        stop_reason = "length"
                                    elif incomplete_reason == "content_filter":
                                        stop_reason = "content_filter"
                                    if capture_reasoning:
                                        output = getattr(event.response, "output", None)
                                        chunks, data_type = self._capture_reasoning(output, captured, data_type)
                                        for chunk in chunks:
                                            yield chunk
                                break

                            elif event.type == "response.completed":
                                # Response complete
                                if hasattr(event, "response") and hasattr(event.response, "usage"):
                                    final_usage = event.response.usage
                                if capture_reasoning and hasattr(event, "response"):
                                    output = getattr(event.response, "output", None)
                                    chunks, data_type = self._capture_reasoning(output, captured, data_type)
                                    for chunk in chunks:
                                        yield chunk
                                break
                finally:
                    await _close_response_stream(response)
            except (openai.APIError, _OpenAIResponsesStreamError) as error:
                error_kind = classify_openai_error(error)
                if error_kind == "throttling":
                    logger.warning(_RATE_LIMIT_MSG)
                    raise ModelThrottledException(str(error)) from error
                if error_kind == "context_overflow":
                    logger.warning(_CONTEXT_WINDOW_OVERFLOW_MSG)
                    raise ContextWindowOverflowException(str(error)) from error
                raise

            # Close current content block if we had any
            if data_type:
                yield self._format_chunk({"chunk_type": "content_stop", "data_type": data_type})

            # Emit tool calls with complete arguments.
            # We emit a single delta per tool containing the full arguments rather than streaming
            # incremental argument deltas. The Responses API streams argument chunks via separate
            # events (response.function_call_arguments.delta) which we accumulate above, then use
            # the final arguments from response.function_call_arguments.done. This approach ensures
            # we emit valid, complete JSON arguments rather than partial fragments.
            for call_info in tool_calls.values():
                tool_call = SimpleNamespace(
                    function=SimpleNamespace(name=call_info["name"], arguments=call_info["arguments"]),
                    id=call_info["call_id"],
                    namespace=call_info.get("namespace"),
                )

                yield self._format_chunk({"chunk_type": "content_start", "data_type": "tool", "data": tool_call})
                yield self._format_chunk({"chunk_type": "content_delta", "data_type": "tool", "data": tool_call})
                yield self._format_chunk({"chunk_type": "content_stop", "data_type": "tool"})

            # Determine finish reason: max_tokens (length) or content_filter > tool_calls > normal stop.
            # A function call that is still in flight when the response is cut off has truncated
            # arguments, so it must surface as the cut-off reason rather than be executed.
            if stop_reason in ("length", "content_filter"):
                finish_reason = stop_reason
            elif tool_calls:
                finish_reason = "tool_calls"
            else:
                finish_reason = "stop"
            yield self._format_chunk({"chunk_type": "message_stop", "data": finish_reason})

            if final_usage:
                yield self._format_chunk({"chunk_type": "metadata", "data": final_usage})

        logger.debug("finished streaming response from OpenAI Responses API model")

    @override
    async def structured_output(
        self, output_model: type[T], prompt: Messages, system_prompt: str | None = None, **kwargs: Any
    ) -> AsyncGenerator[dict[str, T | Any], None]:
        """Get structured output from the OpenAI Responses API model.

        Args:
            output_model: The output model to use for the agent.
            prompt: The prompt messages to use for the agent.
            system_prompt: System prompt to provide context to the model.
            **kwargs: Additional keyword arguments for future extensibility.

        Yields:
            Model events with the last being the structured output.

        Raises:
            ContextWindowOverflowException: If the input exceeds the model's context window.
            ModelThrottledException: If the request is throttled by OpenAI (rate limits).
        """
        async with self._get_client() as client:
            try:
                request = self._format_request(prompt, system_prompt=system_prompt)
                request.pop("stream", None)
                self._move_new_fields_to_extra_body(request)
                response = await client.responses.parse(**request, text_format=output_model)
            except openai.APIError as error:
                error_kind = classify_openai_error(error)
                if error_kind == "throttling":
                    logger.warning(_RATE_LIMIT_MSG)
                    raise ModelThrottledException(str(error)) from error
                if error_kind == "context_overflow":
                    logger.warning(_CONTEXT_WINDOW_OVERFLOW_MSG)
                    raise ContextWindowOverflowException(str(error)) from error
                raise

        if response.output_parsed:
            yield {"output": response.output_parsed}
        else:
            raise ValueError("No valid parsed output found in the OpenAI Responses API response.")

    def _format_request(
        self,
        messages: Messages,
        tool_specs: list[ToolSpec] | None = None,
        system_prompt: str | None = None,
        tool_choice: ToolChoice | None = None,
        model_state: dict[str, Any] | None = None,
        agent_metadata: AgentMetadata | None = None,
        *,
        dynamic_trailing_blocks: int = 0,
        deferred_tools: Collection[str] = frozenset(),
        tool_search: ToolSearchMode | None = None,
    ) -> dict[str, Any]:
        """Format an OpenAI Responses API compatible response streaming request.

        Args:
            messages: List of message objects to be processed by the model.
            tool_specs: List of tool specifications to make available to the model.
            system_prompt: System prompt to provide context to the model.
            tool_choice: Selection strategy for tool invocation.
            model_state: Runtime state for model providers (e.g., server-side response ids).
            agent_metadata: Invoking agent's metadata.
            dynamic_trailing_blocks: Number of temporary trailing blocks in the final user message.
            deferred_tools: Names of the tools in ``tool_specs`` the request defers.
            tool_search: How the request's deferred tools are searched; set, a model that defers natively sends
                ``search_tools`` as a client tool search, or the provider's tool search in its place.

        Returns:
            An OpenAI Responses API compatible response streaming request.

        Raises:
            TypeError: If a message contains a content block type that cannot be converted to an OpenAI-compatible
                format.
        """
        cache_config = cast(CacheConfig | None, self.config.get("cache_config"))
        model_info = self.model_info
        cache_points = cache_config is not None and model_info.capabilities.prompt_caching == "cache_points"
        cache_messages = (
            cache_points
            and cache_config is not None
            and cache_config.messages_ttl is not False
            # A native input override stays under the caller's control.
            and "input" not in cast(dict[str, Any], self.config.get("params") or {})
        )
        stateful = bool(model_info.capabilities.stateful)
        # A stored conversation already has its reasoning, so only a stateless request replays it.
        model_id = str(self.config["model_id"])
        reasoning_model_id = None if stateful or model_id == self._rejected_reasoning_model_id else model_id
        deferral = _deferred_tools_request(messages, tool_specs or [], deferred_tools, tool_search, model_info)
        # A model that defers natively gets tool references as they are; on a call that loads by name they go as text.
        if deferral is None and model_info.capabilities.deferred_tool_loading == "native":
            messages = with_tool_reference_text(messages, tool_specs or [])
        input_items, explicit_cache = (
            self._format_cacheable_request_messages(
                messages,
                dynamic_trailing_blocks,
                cast(CacheConfig, cache_config).messages_ttl,
                reasoning_model_id=reasoning_model_id,
                deferral=deferral,
            )
            if cache_messages
            else (
                self._format_request_messages(messages, reasoning_model_id=reasoning_model_id, deferral=deferral),
                False,
            )
        )
        request: dict[str, Any] = {
            "model": self.config["model_id"],
            "input": input_items,
            "stream": True,
            **cast(dict[str, Any], self.config.get("params") or {}),
            "store": stateful,
        }

        response_id = model_state.get("response_id") if model_state else None
        if response_id and stateful:
            request["previous_response_id"] = response_id
        elif not stateful:
            _set_encrypted_reasoning(request, requested=model_id != self._rejected_reasoning_model_id)

        if system_prompt:
            request.update(self._format_request_system_prompt(system_prompt, request))

        # Add tools if provided
        if tool_specs:
            # Merge function tools with any built-in tools (e.g. web_search) carried in from params.
            # Build a new list rather than extending in place: ** unpacking above aliases
            # self.config["params"]["tools"] by reference, so mutating it would duplicate every tool
            # spec into the stored config on each call.
            existing_tools = request.get("tools", [])
            sent_specs = _with_stubs(tool_specs, deferred_tools, tool_search, model_info)
            request["tools"] = [*existing_tools, *_format_tools(sent_specs, deferral, existing_tools)]
            request.update(self._format_request_tool_choice(tool_choice))

        apply_cache_config(request, cache_config, agent_metadata, supports_message_caching=cache_points)
        if explicit_cache:
            # Caller-supplied mode, TTL and diagnostics take precedence.
            request["prompt_cache_options"] = {"mode": "explicit", **request.get("prompt_cache_options", {})}

        return request

    def _format_request_system_prompt(self, system_prompt: str, request: dict[str, Any]) -> dict[str, Any]:
        """Format the system prompt as ``instructions``, or as a leading developer message where they never cache.

        Some models append ``instructions`` after the input, past every cache breakpoint. A stored conversation
        keeps ``instructions`` because it would store every resent message, and a native input stays the caller's.

        Args:
            system_prompt: System prompt to provide context to the model.
            request: The request so far, with its model and input.

        Returns:
            The request fields that carry the system prompt.
        """
        if (
            self.stateful
            or "input" in cast(dict[str, Any], self.config.get("params") or {})
            or lookup_system_prompt_placement(request["model"]) != "message"
        ):
            return {"instructions": system_prompt}
        developer = {"role": "developer", "content": [{"type": "input_text", "text": system_prompt}]}
        return {"input": [developer, *request["input"]]}

    @classmethod
    def _format_request_tool_choice(cls, tool_choice: ToolChoice | None) -> dict[str, Any]:
        """Format a tool choice for OpenAI Responses API compatibility.

        Args:
            tool_choice: Tool choice configuration.

        Returns:
            OpenAI Responses API compatible tool choice format.
        """
        if not tool_choice:
            return {}

        match tool_choice:
            case {"auto": _}:
                return {"tool_choice": "auto"}
            case {"any": _}:
                return {"tool_choice": "required"}
            case {"tool": {"name": tool_name}}:
                return {"tool_choice": {"type": "function", "name": tool_name}}
            case _:
                # Default to auto for unknown formats
                return {"tool_choice": "auto"}

    @staticmethod
    def _move_new_fields_to_extra_body(request: dict[str, Any]) -> None:
        """Send wire fields newer than the minimum supported OpenAI client through ``extra_body``.

        ``prompt_cache_options`` is a named kwarg only in recent clients; older supported clients
        reject it on ``create`` and ``parse``. Keys in a caller-supplied ``extra_body.prompt_cache_options``
        win, while keys it leaves unset (such as ``mode``) keep the SDK default.
        """
        if "prompt_cache_options" in request:
            extra_body = dict(request.get("extra_body") or {})
            extra_body["prompt_cache_options"] = {
                **request.pop("prompt_cache_options"),
                **extra_body.get("prompt_cache_options", {}),
            }
            request["extra_body"] = extra_body

    @classmethod
    def _format_cacheable_request_messages(
        cls,
        messages: Messages,
        dynamic_trailing_blocks: int,
        messages_ttl: bool | str | None = None,
        *,
        reasoning_model_id: str | None = None,
        deferral: _DeferredToolsRequest | None = None,
    ) -> tuple[list[dict[str, Any]], bool]:
        """Format messages with a cache checkpoint on the last input part of each durable user message.

        The final user message's last ``dynamic_trailing_blocks`` blocks are temporary: they go after the
        checkpoint and after any tool outputs, so a changing injection never shifts the cached prefix.
        A ``messages_ttl`` naming a cache lifetime becomes each checkpoint's ``ttl``.

        Returns:
            The input items, and whether the request should default ``prompt_cache_options.mode`` to explicit.
            Without a checkpoint or a temporary suffix, implicit caching stays so the request still caches.
        """
        checkpoint = (
            {"mode": "explicit", "ttl": messages_ttl} if messages_ttl in CACHE_LIFETIMES else {"mode": "explicit"}
        )
        input_items: list[dict[str, Any]] = []
        has_checkpoints = False
        skipped: Counter[str] = Counter()
        for index, message in enumerate(messages):
            role, content = message["role"], message["content"]
            dynamic_count = dynamic_trailing_blocks if role == "user" and index == len(messages) - 1 else 0
            boundary = max(0, len(content) - dynamic_count)
            items = cls._format_request_messages(
                [{"role": role, "content": content[:boundary]}],
                skipped_blocks=skipped,
                reasoning_model_id=reasoning_model_id,
                deferral=deferral,
            )
            cls._normalize_tool_outputs(items)
            part = cls._last_cacheable_part(items) if role == "user" else None
            if part is not None:
                # Mark every durable user message, not just the latest: the provider bounds lookups and
                # writes itself, and earlier markers keep the previous request's cache entry reachable.
                part["prompt_cache_breakpoint"] = dict(checkpoint)
                has_checkpoints = True
            if dynamic_count:
                tail = cls._format_request_messages(
                    [{"role": "user", "content": content[boundary:]}],
                    skipped_blocks=skipped,
                    reasoning_model_id=reasoning_model_id,
                    deferral=deferral,
                )
                cls._normalize_tool_outputs(tail)
                cls._append_dynamic_content(items, tail)
            input_items.extend(items)
        _log_skipped_blocks(logger, skipped)
        return input_items, has_checkpoints or dynamic_trailing_blocks > 0

    @staticmethod
    def _normalize_tool_outputs(items: list[dict[str, Any]]) -> None:
        """Send text tool outputs as one input_text block, so they can carry a checkpoint and replay identically.

        An empty output stays a string: an empty text block would be a meaningless checkpoint.
        """
        for item in items:
            if item.get("type") == "function_call_output" and isinstance(item["output"], str) and item["output"]:
                item["output"] = [{"type": "input_text", "text": item["output"]}]

    @staticmethod
    def _last_cacheable_part(items: list[dict[str, Any]]) -> dict[str, Any] | None:
        """Find the final input part (text, image, or file) in a formatted, normalized durable user message."""
        parts = [
            part
            for item in items
            for part in (item.get("output") if item.get("type") == "function_call_output" else item.get("content"))
            or []
        ]
        return next((part for part in reversed(parts) if part.get("type") in _CACHEABLE_INPUT_TYPES), None)

    @staticmethod
    def _append_dynamic_content(items: list[dict[str, Any]], tail: list[dict[str, Any]]) -> None:
        """Merge temporary content into the durable user message; after tool outputs, it becomes its own message."""
        if tail and items and "role" in tail[0] and "role" in items[-1]:
            items[-1]["content"].extend(tail.pop(0)["content"])
        items.extend(tail)

    @classmethod
    def _format_request_messages(
        cls,
        messages: Messages,
        *,
        skipped_blocks: Counter[str] | None = None,
        reasoning_model_id: str | None = None,
        deferral: _DeferredToolsRequest | None = None,
    ) -> list[dict[str, Any]]:
        """Format an OpenAI compatible messages array.

        This API's own tool items, such as the provider's tool search, go as they came, ahead of the turn's tool calls;
        a loader call that loaded tools goes as a client tool search.

        Args:
            messages: List of message objects to be processed by the model.
            skipped_blocks: Caller-owned counter for unsupported blocks. When given, the caller logs
                the skips once for the whole request; otherwise they are logged here.
            reasoning_model_id: Replay the reasoning items this adapter captured from this model, ahead of the
                rest of their turn; ``None`` replays none.
            deferral: How the request sends its deferred tools; None when it doesn't defer them natively.

        Returns:
            An OpenAI compatible messages array.
        """
        formatted_messages: list[dict[str, Any]] = []
        skipped: Counter[str] = Counter() if skipped_blocks is None else skipped_blocks

        for message in messages:
            role = message["role"]
            contents = message["content"]

            filtered_contents = []
            reasoning_items = []
            for content in contents:
                if "reasoningContent" in content:
                    reasoning_item = cls._format_reasoning_item(content["reasoningContent"], reasoning_model_id)
                    if reasoning_item is None:
                        skipped[
                            "reasoningContent from another provider or model cannot be replayed to OpenAI Responses"
                            " | skipping content block"
                        ] += 1
                    else:
                        reasoning_items.append(reasoning_item)
                    continue
                if "cachePoint" in content:
                    skipped["cachePoint content block is not supported by OpenAI Responses | skipping"] += 1
                    continue
                if "toolResult" in content or "toolUse" in content or "serverTool" in content:
                    continue
                if _has_location_source(content):
                    skipped["Location sources are not supported by OpenAI Responses | skipping content block"] += 1
                    continue
                filtered_contents.append(content)

            formatted_contents = [
                cls._format_request_message_content(content, role=role) for content in filtered_contents
            ]

            server_items = [
                item
                for content in contents
                if "serverTool" in content
                for item in _format_server_tool(content["serverTool"], deferral)
            ]

            formatted_tool_calls = [
                cls._format_request_message_tool_call(content["toolUse"], deferral)
                for content in contents
                if "toolUse" in content
            ]

            formatted_tool_messages = [
                _tool_search_output(content["toolResult"], deferral)
                if deferral is not None and content["toolResult"]["toolUseId"] in deferral.search_calls
                else cls._format_request_tool_message(
                    content["toolResult"],
                    skipped_blocks=skipped,
                    tool_specs=deferral.tool_specs if deferral else None,
                )
                for content in contents
                if "toolResult" in content
            ]

            # A reasoning item must be followed by the output it produced, a message or a function call.
            if (
                reasoning_items
                and not formatted_tool_calls
                and not any(part.get("type") == "output_text" and part.get("text") for part in formatted_contents)
            ):
                skipped["reasoningContent without a message or tool call in its turn | skipping content block"] += len(
                    reasoning_items
                )
                reasoning_items = []
            formatted_messages.extend(reasoning_items)
            # Tool outputs must immediately follow their calls, before any user text in the same message.
            formatted_messages.extend(formatted_tool_messages)
            if formatted_contents:
                if role == "assistant":
                    # Only the string EasyInputMessage form is a valid assistant *input* shape
                    # without the full output-item metadata (id/status/annotations) that has
                    # already been discarded by this point. Replaying verbatim output items is
                    # tracked in https://github.com/strands-agents/harness-sdk/issues/3389.
                    dropped_types = [
                        part.get("type", "unknown") for part in formatted_contents if part.get("type") != "output_text"
                    ]
                    if dropped_types:
                        logger.warning(
                            "content_type=<%s> | non-text assistant history content has no valid "
                            "Responses API input shape | dropping",
                            ", ".join(dropped_types),
                        )
                    text = "\n".join(part["text"] for part in formatted_contents if part.get("type") == "output_text")
                    if text:
                        formatted_messages.append({"role": "assistant", "content": text})
                else:
                    formatted_messages.append(
                        {
                            "role": role,  # "user"
                            "content": formatted_contents,
                        }
                    )

            formatted_messages.extend(server_items)
            formatted_messages.extend(formatted_tool_calls)

        if skipped_blocks is None:
            _log_skipped_blocks(logger, skipped)

        return [
            message
            for message in formatted_messages
            if message.get("content")
            or message.get("type")
            in ["function_call", "function_call_output", "reasoning", "tool_search_call", "tool_search_output"]
        ]

    @staticmethod
    def _format_reasoning_item(reasoning: ReasoningContentBlock, model_id: str | None) -> dict[str, Any] | None:
        """The reasoning input item for a block this adapter captured from ``model_id``, else None."""
        provider_data = reasoning.get("providerData")
        if (
            not provider_data
            or provider_data["provider"] != _REASONING_PROVIDER
            or provider_data["modelId"] != model_id
        ):
            return None
        data = provider_data["data"]
        # A fixed key order keeps the replayed prefix byte-identical across requests, so it stays cached.
        item: dict[str, Any] = {"type": "reasoning", "summary": data.get("summary", [])}
        for key in ("id", "content", "encrypted_content"):
            if key in data:
                item[key] = data[key]
        return item

    @classmethod
    def _format_request_message_content(cls, content: ContentBlock, *, role: Role = "user") -> dict[str, Any]:
        """Format an OpenAI compatible content block.

        Args:
            content: Message content.
            role: Message role ("user" or "assistant"). Controls text content
                type: "input_text" for user, "output_text" for assistant.

        Returns:
            OpenAI compatible content block.

        Raises:
            TypeError: If the content block type cannot be converted to an OpenAI-compatible format.
            ValueError: If the image or document size exceeds the maximum allowed size (20MB).
        """
        if "document" in content:
            doc = content["document"]
            data_url = _encode_media_to_data_url(doc["source"]["bytes"], doc["format"], "document")
            filename = _format_document_filename(doc.get("name", "document"), doc["format"])
            return {"type": "input_file", "filename": filename, "file_data": data_url}

        if "image" in content:
            return _format_input_image(content["image"])

        if "text" in content:
            text_type = "output_text" if role == "assistant" else "input_text"
            return {"type": text_type, "text": content["text"]}

        if "citationsContent" in content:
            text = "".join(c["text"] for c in content["citationsContent"].get("content", []) if "text" in c)
            text_type = "output_text" if role == "assistant" else "input_text"
            return {"type": text_type, "text": text}

        raise TypeError(f"content_type=<{next(iter(content))}> | unsupported type")

    @classmethod
    def _format_request_message_tool_call(
        cls, tool_use: ToolUse, deferral: _DeferredToolsRequest | None = None
    ) -> dict[str, Any]:
        """Format an OpenAI compatible tool call, with its namespace, or as a client tool search that loaded tools.

        Args:
            tool_use: Tool use requested by the model.
            deferral: How the request sends its deferred tools; None when it doesn't defer them natively.

        Returns:
            OpenAI compatible tool call.
        """
        if deferral is not None and tool_use["toolUseId"] in deferral.search_calls:
            return {
                "type": "tool_search_call",
                "call_id": tool_use["toolUseId"],
                "execution": "client",
                "status": "completed",
                "arguments": tool_use["input"],
            }
        call = {
            "type": "function_call",
            "call_id": tool_use["toolUseId"],
            "name": tool_use["name"],
            "arguments": json.dumps(tool_use["input"], ensure_ascii=False),
        }
        provider_data = tool_use.get("providerData")
        reported = (
            provider_data["data"].get("namespace")
            if provider_data and provider_data["provider"] == _REASONING_PROVIDER
            else None
        )
        if isinstance(reported, str):
            return {**call, "namespace": reported}
        # A call another model made has no namespace, which the API wants for a tool a client tool search loaded.
        if deferral is not None and tool_use["name"] in deferral.search_loaded:
            return {**call, "namespace": tool_use["name"]}
        return call

    @classmethod
    def _format_request_tool_message(
        cls,
        tool_result: ToolResult,
        skipped_blocks: Counter[str] | None = None,
        tool_specs: dict[str, ToolSpec] | None = None,
    ) -> dict[str, Any]:
        """Format an OpenAI compatible tool message.

        Args:
            tool_result: Tool result collected from a tool execution.
            skipped_blocks: Caller-owned counter for unsupported blocks. When given, the caller logs
                the counts; otherwise they are logged before returning.
            tool_specs: The request's tool specs by name, whose parameters a tool reference goes as.

        Returns:
            OpenAI compatible tool message.

        Raises:
            ValueError: If the image or document size exceeds the maximum allowed size (20MB).

        Note:
            The Responses API's function_call_output can be either a string (typically JSON encoded)
            or an array of content objects when returning images/files.
            See: https://platform.openai.com/docs/guides/function-calling
        """
        skipped: Counter[str] = Counter() if skipped_blocks is None else skipped_blocks
        output_parts: list[dict[str, Any]] = []
        has_media = False

        for content in tool_result["content"]:
            if _has_location_source(cast(ContentBlock, content)):
                skipped["Location sources are not supported by OpenAI Responses | skipping content block"] += 1
                continue
            if "json" in content:
                output_parts.append({"type": "input_text", "text": json.dumps(content["json"], ensure_ascii=False)})
            elif "text" in content:
                output_parts.append({"type": "input_text", "text": content["text"]})
            elif "toolReference" in content:
                # A function call output can't load a tool, so a reference goes as its parameters.
                name = content["toolReference"]["name"]
                output_parts.append({"type": "input_text", "text": reference_text(name, (tool_specs or {}).get(name))})
            elif "image" in content:
                has_media = True
                output_parts.append(_format_input_image(content["image"]))
            elif "document" in content:
                has_media = True
                doc = content["document"]
                data_url = _encode_media_to_data_url(doc["source"]["bytes"], doc["format"], "document")
                filename = _format_document_filename(doc.get("name", "document"), doc["format"])
                output_parts.append({"type": "input_file", "filename": filename, "file_data": data_url})

        # Return array if has media content, otherwise join as string for simpler text-only cases
        output: list[dict[str, Any]] | str
        if has_media:
            output = output_parts
        else:
            output = "\n".join(part.get("text", "") for part in output_parts) if output_parts else ""

        if skipped_blocks is None:
            _log_skipped_blocks(logger, skipped)

        return {
            "type": "function_call_output",
            "call_id": tool_result["toolUseId"],
            "output": output,
        }

    def _stream_switch_content(self, data_type: str, prev_data_type: str | None) -> tuple[list[StreamEvent], str]:
        """Handle switching to a new content stream.

        Args:
            data_type: The next content data type.
            prev_data_type: The previous content data type.

        Returns:
            Tuple containing:
            - Stop block for previous content and the start block for the next content.
            - Next content data type.
        """
        chunks: list[StreamEvent] = []
        if data_type != prev_data_type:
            if prev_data_type is not None:
                chunks.append(self._format_chunk({"chunk_type": "content_stop", "data_type": prev_data_type}))
            chunks.append(self._format_chunk({"chunk_type": "content_start", "data_type": data_type}))

        return chunks, data_type

    @staticmethod
    def _without_rejected_reasoning(request: dict[str, Any], error: openai.BadRequestError) -> dict[str, Any] | None:
        """Drop the replayed reasoning and its encrypted include, or return None when the error rejects neither."""
        message = str(error).lower()
        encrypted = "encrypted" in message
        replayed = any(isinstance(item, dict) and item.get("type") == "reasoning" for item in request["input"])
        requested = _ENCRYPTED_REASONING in (request.get("include") or [])
        # Non-reasoning models reject the include itself: "Encrypted content is not supported with this model."
        if not (replayed and (encrypted or "reasoning" in message)) and not (requested and encrypted):
            return None
        retry = {**request, "input": [item for item in request["input"] if item.get("type") != "reasoning"]}
        _set_encrypted_reasoning(retry, requested=False)
        return retry

    def _capture_reasoning(
        self, items: list[Any] | None, captured: set[str], data_type: str | None
    ) -> tuple[list[StreamEvent], str | None]:
        """Emit each new reasoning output item as its own reasoning block, carrying what replaying it needs.

        Reasoning text already streamed into the open reasoning block stays there; an item whose text was not
        streamed gets it from its ``content`` or ``summary``.

        Args:
            items: Response output items; only reasoning items not in ``captured`` are emitted.
            captured: Ids of the reasoning items emitted so far, updated in place.
            data_type: The open content block's data type.

        Returns:
            The chunks to yield, and the open content block's data type afterwards.
        """
        chunks: list[StreamEvent] = []
        for item in items if isinstance(items, list) else []:
            data = item.model_dump(exclude_none=True) if isinstance(item, BaseModel) else item
            if not isinstance(data, dict) or data.get("type") != "reasoning" or data.get("id") in captured:
                continue
            if data.get("id"):
                captured.add(data["id"])
            replay = {key: data[key] for key in ("id", "summary", "content", "encrypted_content") if data.get(key)}
            text = "\n".join(part.get("text", "") for part in data.get("content") or data.get("summary") or [])
            replayable = "content" in replay or "encrypted_content" in replay
            if data_type != "reasoning_content":
                if not text and not replayable:
                    continue
                switch, data_type = self._stream_switch_content("reasoning_content", data_type)
                chunks.extend(switch)
                if text:
                    chunks.append(
                        self._format_chunk(
                            {"chunk_type": "content_delta", "data_type": "reasoning_content", "data": text}
                        )
                    )
            if replayable:
                provider_data: ReasoningProviderData = {
                    "provider": _REASONING_PROVIDER,
                    "modelId": str(self.config["model_id"]),
                    "data": replay,
                }
                chunks.append({"contentBlockDelta": {"delta": {"reasoningContent": {"providerData": provider_data}}}})
            chunks.append(self._format_chunk({"chunk_type": "content_stop", "data_type": "reasoning_content"}))
            data_type = None
        return chunks, data_type

    def _tool_search_item_events(
        self, item: Any, tool_calls: dict[str, _ToolCallInfo], data_type: str | None
    ) -> tuple[list[StreamEvent], str | None]:
        """The events for a finished tool search item, and the open content block's data type afterwards.

        A client tool search is a call to the loader the agent runs, sent with the other calls at the end; the API's own
        search becomes a server tool block where it happened.
        """
        data = item.model_dump(exclude_unset=True) if isinstance(item, BaseModel) else item
        if not isinstance(data, dict) or data.get("type") not in ("tool_search_call", "tool_search_output"):
            return [], data_type
        if data["type"] == "tool_search_call" and data.get("execution") == "client":
            call_id = data.get("call_id") or data["id"]
            tool_calls[call_id] = {
                "name": SEARCH_TOOLS_TOOL_NAME,
                "arguments": json.dumps(data.get("arguments") or {}),
                "call_id": call_id,
                "item_id": data["id"],
            }
            return [], data_type
        chunks: list[StreamEvent] = []
        if data_type is not None:
            chunks.append(self._format_chunk({"chunk_type": "content_stop", "data_type": data_type}))
        loaded = _loaded_functions(data.get("tools") or []) if data["type"] == "tool_search_output" else []
        server_tool = ServerToolBlock(
            loadedTools=loaded,
            providerData={"provider": _REASONING_PROVIDER, "modelId": str(self.config["model_id"]), "data": data},
        )
        chunks.extend(
            [
                {"contentBlockStart": {"start": {}}},
                {"contentBlockDelta": {"delta": {"serverTool": server_tool}}},
                {"contentBlockStop": {}},
            ]
        )
        return chunks, None

    def _format_chunk(self, event: dict[str, Any]) -> StreamEvent:
        """Format an OpenAI response event into a standardized message chunk.

        Args:
            event: A response event from the OpenAI compatible model.

        Returns:
            The formatted chunk.

        Raises:
            RuntimeError: If chunk_type is not recognized.
                This error should never be encountered as chunk_type is controlled in the stream method.
        """
        match event["chunk_type"]:
            case "message_start":
                return {"messageStart": {"role": "assistant"}}

            case "content_start":
                if event["data_type"] == "tool":
                    tool_use: ContentBlockStartToolUse = {
                        "name": event["data"].function.name,
                        "toolUseId": event["data"].id,
                    }
                    namespace = getattr(event["data"], "namespace", None)
                    if isinstance(namespace, str) and namespace:
                        tool_use["providerData"] = {
                            "provider": _REASONING_PROVIDER,
                            "modelId": str(self.config["model_id"]),
                            "data": {"namespace": namespace},
                        }
                    return {"contentBlockStart": {"start": {"toolUse": tool_use}}}

                return {"contentBlockStart": {"start": {}}}

            case "content_delta":
                if event["data_type"] == "tool":
                    return {
                        "contentBlockDelta": {"delta": {"toolUse": {"input": event["data"].function.arguments or ""}}}
                    }

                if event["data_type"] == "reasoning_content":
                    return {"contentBlockDelta": {"delta": {"reasoningContent": {"text": event["data"]}}}}

                if event["data_type"] == "citation":
                    web_location: WebLocationDict = {"web": {"url": event["data"].get("url", "")}}
                    return {
                        "contentBlockDelta": {
                            "delta": {
                                "citation": {
                                    "title": event["data"].get("title", ""),
                                    "location": web_location,
                                }
                            }
                        }
                    }

                return {"contentBlockDelta": {"delta": {"text": event["data"]}}}

            case "content_stop":
                return {"contentBlockStop": {}}

            case "message_stop":
                match event["data"]:
                    case "tool_calls":
                        return {"messageStop": {"stopReason": "tool_use"}}
                    case "length":
                        return {"messageStop": {"stopReason": "max_tokens"}}
                    case "content_filter":
                        return {"messageStop": {"stopReason": "content_filtered"}}
                    case _:
                        return {"messageStop": {"stopReason": "end_turn"}}

            case "metadata":
                # Responses API uses input_tokens/output_tokens naming convention
                usage_data: Usage = {
                    "inputTokens": getattr(event["data"], "input_tokens", 0),
                    "outputTokens": getattr(event["data"], "output_tokens", 0),
                    "totalTokens": getattr(event["data"], "total_tokens", 0),
                }

                if tokens_details := getattr(event["data"], "input_tokens_details", None):
                    cached = getattr(tokens_details, "cached_tokens", None)
                    if isinstance(cached, int):
                        usage_data["cacheReadInputTokens"] = cached

                    # Reported first-party from GPT-5.6
                    cache_write = getattr(tokens_details, "cache_write_tokens", None)
                    if isinstance(cache_write, int):
                        usage_data["cacheWriteInputTokens"] = cache_write

                return {
                    "metadata": {
                        "usage": usage_data,
                        "metrics": {
                            "latencyMs": 0,  # TODO
                        },
                    },
                }

            case _:
                raise RuntimeError(f"chunk_type=<{event['chunk_type']}> | unknown type")
