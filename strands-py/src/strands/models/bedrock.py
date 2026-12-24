"""AWS Bedrock model provider.

- Docs: https://aws.amazon.com/bedrock/
"""

import asyncio
import json
import logging
import os
import threading
import warnings
from collections.abc import AsyncGenerator, Callable, Collection, Iterable, ValuesView
from typing import Any, Literal, TypeVar, cast

import boto3
from botocore import UNSIGNED
from botocore.config import Config as BotocoreConfig
from botocore.exceptions import ClientError
from pydantic import BaseModel
from typing_extensions import Unpack, override

from strands.types.media import S3Location, SourceLocation

from .._exception_notes import add_exception_note
from ..event_loop import streaming
from ..tools import convert_pydantic_to_tool_spec
from ..tools._search_tools import ToolSearchMode
from ..tools._tool_helpers import noop_tool
from ..tools.structured_output._structured_output_context import json_object_from_message
from ..tools.structured_output.structured_output_utils import _output_json_schema
from ..types.content import (
    CachePoint,
    ContentBlock,
    Messages,
    ReasoningContentBlock,
    ReasoningProviderData,
    SystemContentBlock,
)
from ..types.exceptions import (
    ContextWindowOverflowException,
    ModelThrottledException,
    ProviderTokenCountError,
)
from ..types.streaming import CitationsDelta, StreamEvent
from ..types.tools import ToolChoice, ToolChoiceAuto, ToolSpec
from ._cache_points import (
    MAX_CACHE_POINTS,
    SectionTTLs,
    cache_point,
    check_section_ttls,
    defaults_tools_point,
    limit_cache_points,
    section_ttls,
    step_back_over_documents,
)
from ._defaults import resolve_config_metadata, resolve_max_tokens
from ._model_info import SERVER_SIDE_SUMMARY_OFF, ModelCapabilities, ModelInfo, _accepts_mime_type
from ._native_output import (
    StructuredOutputMechanism,
    handle_rejected_mechanism,
    structured_output_mechanisms,
    to_native_output_schema,
    unsupported_mechanisms,
)
from ._strict_schema import ensure_strict_json_schema, find_unsupported_strict_keywords
from ._thinking_binding import (
    THINKING_BINDING_BETA,
    StaleThinking,
    is_thinking_binding_error,
    record_stale_thinking,
    replayed_thinking_keys,
    thinking_with_drop_block,
)
from ._validation import _warn_on_deprecated_cache_tools, validate_config_keys
from .model import _CANCEL_POLL_INTERVAL, BaseModelConfig, CacheConfig, CacheToolsConfig, Model

logger = logging.getLogger(__name__)

# See: `BedrockModel._get_default_model_with_warning` for why we need both
DEFAULT_BEDROCK_MODEL_ID = "global.anthropic.claude-sonnet-4-6"
_DEFAULT_BEDROCK_MODEL_ID = "{}.anthropic.claude-sonnet-4-6"
DEFAULT_BEDROCK_REGION = "us-west-2"

_BEDROCK_VIDEO_FORMAT_ALIASES = {
    "3gp": "three_gp",
    "3g2": "three_gp",
    "3gpp": "three_gp",
}

BEDROCK_CONTEXT_WINDOW_OVERFLOW_MESSAGES = [
    "Input is too long for requested model",
    "input length and `max_tokens` exceed context limit",
    "too many total text bytes",
    "prompt is too long",
    "This model's maximum context length is",
    "Input Tokens Exceeded",
    "Too much media",
    "too many images and documents",
    "image inputs but this model supports at most",
]

# Bedrock reports this exact substring for the Converse incompatibility tracked in #1223.
_TOOL_RESULT_TURN_VALIDATION_MESSAGE = "Conversation blocks and tool result blocks cannot be provided in the same turn."

# Bedrock reports this substring when a model rejects tool use over streaming Converse
# but accepts it over unary Converse (e.g. Llama), tracked in #4857 / #5445.
_STREAMING_TOOL_USE_UNSUPPORTED_MESSAGE = "doesn't support tool use in streaming mode"

# Bedrock reports an output content-filter block mid-stream as a validationException carrying this substring.
_CONTENT_FILTER_STREAM_ERROR_MESSAGE = "Output blocked by content filtering policy"

# Models Bedrock documents as supporting the toolResult status field. Deliberately an allow-list: undocumented
# models may accept it (Llama 4) or reject it with a ValidationException (Writer).
# https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ToolResultBlock.html
_MODELS_INCLUDE_STATUS = [
    "amazon.nova",
    "anthropic.claude",
]

# Models that hallucinate when receiving JSON content blocks in tool results
_MODELS_CONVERT_JSON_TO_TEXT = [
    "amazon.nova",
]

# Models that reject any reasoningText block replayed in history ("User messages cannot contain reasoning content")
_MODELS_REJECT_REASONING_TEXT = [
    "amazon.nova-lite",
    "amazon.nova-pro",
    "google.gemma",
    "meta.llama",
    "mistral.devstral",
    "mistral.ministral",
    "mistral.mistral-large",
    "nvidia.nemotron-nano-9b",
    "nvidia.nemotron-super",
    "openai.gpt-5",
    "openai.gpt-6",
    "openai.gpt-daybreak",
    "qwen.qwen3-235b",
    "qwen.qwen3-coder",
    "writer.palmyra",
    "xai.grok",
]

# Cache of model IDs for which CountTokens API calls should be skipped.
_SKIP_COUNT_TOKENS_MODELS: set[str] = set()

# The regions Converse refused cache points in, by OpenAI GPT model ID. Requests to a model in one of its regions go
# without cache points for the lifetime of the process.
_CACHE_POINTS_REFUSED: dict[str, set[str]] = {}

# The AccessDeniedException message Converse refuses every cache point for a model with.
_CACHE_POINTS_REFUSED_MESSAGE = "did not allow prompt caching"

# The Nova models Converse caches at cache points (measured on Converse). Nova Premier is end-of-life and Nova 2 Pro
# is not in the Bedrock prompt-caching docs, so neither is listed.
_NOVA_CACHE_POINT_MODELS = (
    "amazon.nova-pro-v1",
    "amazon.nova-lite-v1",
    "amazon.nova-micro-v1",
    "amazon.nova-2-lite-v1",
)

# With one point on the system prompt, that is the four Converse accepts.
_NOVA_CONVERSATION_CACHE_POINTS = 3

_IMPLICIT_CACHE = ModelInfo(capabilities=ModelCapabilities(prompt_caching="auto"))
_CACHE_POINTS = ModelInfo(capabilities=ModelCapabilities(prompt_caching="cache_points"))


def _converse_limits_cache_points(model_id: str) -> bool:
    """Whether Converse limits where this model takes cache points.

    Nova takes a cache point only directly after text: it rejects one after the tool definitions or directly after
    an image, PDF, video, ``toolResult`` or ``toolUse`` block, and rejects any ``ttl`` (measured on Converse).
    """
    model_id = model_id.lower()
    return any(nova in model_id for nova in _NOVA_CACHE_POINT_MODELS)


def _converse_cache_model_info(model_id: str) -> ModelInfo | None:
    """How Converse caches this model, where it differs from the shared model info.

    The shared info lists cache points for the OpenAI models' own APIs, but Converse caches OpenAI GPT (not gpt-oss,
    which it does not cache) and xAI implicitly. The shared info lists no caching for Nova, which takes cache points.
    """
    model_id = model_id.lower()
    if _is_openai_gpt(model_id) or "xai." in model_id:
        return _IMPLICIT_CACHE
    return _CACHE_POINTS if _converse_limits_cache_points(model_id) else None


def _converse_takes_gpt_cache_points(model_id: str, model_info: ModelInfo) -> bool:
    """Whether BedrockModel places cache points on Converse for this OpenAI GPT model (GPT-5.6 and later).

    These are the GPT models the model info, before the Converse caching override, lists with cache points. Converse
    takes them under the Nova limits (measured on Converse) but documents no support, so BedrockModel falls back to
    implicit caching when Converse refuses them.
    """
    return _is_openai_gpt(model_id.lower()) and model_info.capabilities.prompt_caching == "cache_points"


def _is_openai_gpt(lowercase_model_id: str) -> bool:
    return "openai." in lowercase_model_id and "gpt-oss" not in lowercase_model_id


def _step_back_to_text(content: list[dict[str, Any]], idx: int) -> int:
    """Step a cache point index back to directly after the nearest text block ahead of it, or 0 when there is none."""
    while idx > 0 and "text" not in content[idx - 1]:
        idx -= 1
    return idx


def _nova_cache_point_positions(
    messages: list[dict[str, Any]], last_user_idx: int, dynamic_trailing_blocks: int, count: int
) -> list[tuple[int, int]]:
    """Where the Nova conversation cache points go, newest first, as ``(msg_idx, block_idx)``.

    Directly after the last text block of each of the last ``count`` user messages that have one, ahead of the
    final message's per-call blocks. Nova takes a cache point only directly after text and reads an entry only at
    a position an earlier call marked too, so the points on earlier turns are what let a new turn read. More than
    one of them helps on a cross-region inference profile, where a call only finds entries written in the region
    that serves it. In a tool loop, whose user messages hold tool results, the points stay where they are.
    """
    positions: list[tuple[int, int]] = []
    for msg_idx in range(last_user_idx, -1, -1):
        if len(positions) >= count:
            break
        message = messages[msg_idx]
        if message.get("role") != "user":
            continue
        content = message.get("content", [])
        end = max(0, len(content) - dynamic_trailing_blocks) if msg_idx == last_user_idx else len(content)
        block_idx = _step_back_to_text(content, end)
        if block_idx > 0:
            positions.append((msg_idx, block_idx))
    return positions


def _strip_blank_json_keys(value: Any) -> Any:
    """Drop empty/whitespace-only object keys (recursively) for Bedrock Converse.

    Bedrock rejects toolUse.input and toolResult json objects that contain blank keys
    at any depth with a ValidationException. Models can emit such keys; a @tool with a
    Pydantic input model ignores them, so the tool may succeed while a later
    replay of the same history fails.

    A key is blank when ``str.strip()`` leaves nothing. That also drops keys made only
    of a few characters Bedrock accepts, such as U+00A0, which is simpler than tracking
    Bedrock's undocumented set of rejected characters.
    """
    if isinstance(value, dict):
        return {
            key: _strip_blank_json_keys(child)
            for key, child in value.items()
            if isinstance(key, str) and key.strip() != ""
        }
    if isinstance(value, list):
        return [_strip_blank_json_keys(child) for child in value]
    return value


def _normalize_bedrock_tool_input(tool_input: Any) -> dict[str, Any]:
    """Normalize toolUse.input before sending it to Bedrock Converse.

    Non-dict inputs become ``{}`` (see #4625). Dict inputs also have blank keys
    stripped, since Bedrock rejects them (#5667).
    """
    if not isinstance(tool_input, dict):
        return {}
    stripped: dict[str, Any] = _strip_blank_json_keys(tool_input)
    return stripped


def _clear_skip_count_tokens_cache() -> None:
    """Clear the cache of model IDs for which CountTokens API calls should be skipped."""
    _SKIP_COUNT_TOKENS_MODELS.clear()


def _native_output_config(structured_output_model: type[BaseModel]) -> dict[str, Any]:
    """Build the Converse outputConfig that constrains the response to the output model's schema."""
    schema = to_native_output_schema(_output_json_schema(structured_output_model))
    return {
        "textFormat": {
            "type": "json_schema",
            "structure": {"jsonSchema": {"schema": json.dumps(schema), "name": structured_output_model.__name__}},
        }
    }


def _is_unsupported_mechanism_error(
    error: ClientError, mechanism: StructuredOutputMechanism, model_id: str, output_model: type[BaseModel]
) -> bool:
    """Whether Bedrock rejected the request because the model does not support the mechanism for this output model."""
    details = error.response.get("Error", {})
    if details.get("Code") != "ValidationException":
        return False
    return handle_rejected_mechanism("bedrock", model_id, mechanism, output_model, details.get("Message", ""))


def _suppress_task_exception(task: "asyncio.Task[None]") -> None:
    """Consume exception from orphaned stream task to silence 'never retrieved' warning."""
    if not task.cancelled():
        task.exception()


async def _poll_cancel_signal(cancel_signal: threading.Event) -> None:
    """Complete once the cancellation signal is set."""
    # threading.Event has no async notification hook. Poll on this loop rather than running
    # Event.wait() in an executor: cancelling that await cannot stop a worker already blocked
    # in Event.wait(), so completed streams could strand worker threads.
    while not cancel_signal.is_set():
        await asyncio.sleep(_CANCEL_POLL_INTERVAL)


async def _next_stream_event(
    queue: "asyncio.Queue[StreamEvent | None]", cancel_poll: "asyncio.Future[None] | None"
) -> "StreamEvent | None":
    """Wait for the worker thread's next event, giving up if cancellation gets there first.

    Args:
        queue: Queue the worker thread publishes events to.
        cancel_poll: Future that completes on cancellation, or None when the caller supplied no
            cancellation signal.

    Returns:
        The next event, or None when the worker is done or cancellation won the race.
    """
    if cancel_poll is None:
        return await queue.get()

    # Fast path: skip the race machinery whenever an event is already available.
    try:
        return queue.get_nowait()
    except asyncio.QueueEmpty:
        pass

    get_event = asyncio.ensure_future(queue.get())
    pending: set[asyncio.Future[Any]] = {get_event, cancel_poll}
    try:
        await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
    except BaseException:
        get_event.cancel()
        raise

    if get_event.done():
        return get_event.result()

    get_event.cancel()
    return None


def _is_content_filter_stream_error(error: ClientError) -> bool:
    """Whether a Converse stream error is Bedrock's content filter blocking the model's output."""
    error_details = error.response.get("Error", {})
    return error_details.get("Code", "").lower() == "validationexception" and (
        _CONTENT_FILTER_STREAM_ERROR_MESSAGE in error_details.get("Message", "")
    )


def _is_text_block_open(chunk: dict[str, Any], was_open: bool) -> bool:
    """Whether a text block is still open after this Converse stream chunk.

    Citations arrive as deltas inside a text block. Tool use and reasoning blocks never count as open text.
    """
    if "contentBlockDelta" in chunk:
        delta = chunk["contentBlockDelta"]["delta"]
        return "text" in delta or "citation" in delta
    if "contentBlockStart" in chunk or "contentBlockStop" in chunk:
        return False
    return was_open


T = TypeVar("T", bound=BaseModel)

DEFAULT_READ_TIMEOUT = 120


def _request_with_drop_block(request: dict[str, Any]) -> dict[str, Any] | None:
    """Return the request with stale thinking blocks dropped, or None if it cannot change."""
    fields = request.get("additionalModelRequestFields") or {}
    tool_choice = request.get("toolConfig", {}).get("toolChoice", {})
    thinking = thinking_with_drop_block(fields.get("thinking"), "any" in tool_choice or "tool" in tool_choice)
    if thinking is None:
        return None
    betas = list(fields.get("anthropic_beta") or [])
    if THINKING_BINDING_BETA not in betas:
        betas.append(THINKING_BINDING_BETA)
    return {**request, "additionalModelRequestFields": {**fields, "anthropic_beta": betas, "thinking": thinking}}


def _strict_input_schema(tool_name: str, input_schema: dict[str, Any]) -> dict[str, Any]:
    """Return the strict-mode copy of a tool's input schema, warning when it keeps keywords strict mode rejects."""
    strict_schema = ensure_strict_json_schema(input_schema)
    unsupported = find_unsupported_strict_keywords(strict_schema)
    if unsupported:
        # Caller depth varies, so stacklevel=1 pins dedup to this line (once per tool and keyword set).
        warnings.warn(
            f"tool=<{tool_name}>, keywords=<{','.join(unsupported)}> | tool schema uses keywords bedrock strict mode"
            " rejects, request may fail",
            stacklevel=1,
        )
    return strict_schema


def _is_cache_points_refusal(error: ClientError) -> bool:
    """Whether Converse refused the request because the model takes no cache points at all."""
    details = error.response.get("Error", {})
    return details.get("Code") == "AccessDeniedException" and _CACHE_POINTS_REFUSED_MESSAGE in details.get(
        "Message", ""
    )


def _request_without_cache_points(request: dict[str, Any]) -> dict[str, Any] | None:
    """Return the request with every cache point removed from the system prompt, messages and tools, or None."""
    system = request.get("system")
    messages = request.get("messages")
    tool_config = request.get("toolConfig") or {}
    tools = tool_config.get("tools")
    blocks = [
        *(system or []),
        *(tools or []),
        *(block for message in messages or [] for block in message.get("content", [])),
    ]
    if not any("cachePoint" in block for block in blocks):
        return None
    stripped = {**request}
    if system is not None:
        stripped["system"] = [block for block in system if "cachePoint" not in block]
    if messages is not None:
        stripped["messages"] = [
            {**message, "content": [block for block in message.get("content", []) if "cachePoint" not in block]}
            for message in messages
        ]
    if tools is not None:
        stripped["toolConfig"] = {**tool_config, "tools": [tool for tool in tools if "cachePoint" not in tool]}
    return stripped


def _limit_cache_points(request: dict[str, Any], default_tools_point: bool = False) -> None:
    """Drop cache point blocks over the request's limit, the earliest first.

    Each point is a block of its own, so dropping one removes the block. The lists are replaced, never changed.
    """
    tool_config = request.get("toolConfig") or {}
    messages = request["messages"]
    limited = limit_cache_points(
        [list(tool_config.get("tools") or []), list(request.get("system") or []), *(m["content"] for m in messages)],
        2,
        lambda block: "cachePoint" in block,
        lambda block: block["cachePoint"].get("ttl"),
        lambda block: None,
        default_tools_point=default_tools_point,
    )
    if limited is None:
        return
    if tool_config.get("tools"):
        request["toolConfig"] = {**tool_config, "tools": limited[0]}
    if request.get("system"):
        request["system"] = limited[1]
    request["messages"] = [
        {**message, "content": content} for message, content in zip(messages, limited[2:], strict=True)
    ]


class BedrockModel(Model):
    """AWS Bedrock model provider implementation.

    The implementation handles Bedrock-specific features such as:

    - Tool configuration for function calling
    - Guardrails integration
    - Caching points for system prompts and tools
    - Streaming responses
    - Context window overflow detection
    """

    _supports_structured_output = True

    class BedrockConfig(BaseModelConfig, total=False):
        """Configuration options for Bedrock models.

        Attributes:
            additional_args: Any additional arguments to include in the request. Spread over the built request;
                an ``inferenceConfig`` here is merged per key over the one built from the typed options, so the
                caller's keys win.
            additional_request_fields: Additional fields to include in the Bedrock request
            additional_response_field_paths: Additional response field paths to extract
            cache_prompt: Cache point type for the system prompt (deprecated, use cache_config)
            cache_config: Configuration for prompt caching. Use CacheConfig(strategy="auto") for automatic caching.
            cache_tools: Cache point type for tools (deprecated, use CacheConfig(tools_ttl=...)). Pass a string
                (e.g. "default") to cache the tools with no explicit TTL, or a CacheToolsConfig instance to set
                both type and TTL (e.g. "1h"). Inherits cache_config.ttl if specified, otherwise it takes the
                Bedrock default. Superseded by an explicitly set cache_config.tools_ttl.
            guardrail_id: ID of the guardrail to apply. Must be set together with guardrail_version.
            guardrail_trace: Guardrail trace mode. Defaults to enabled.
            guardrail_version: Version of the guardrail to apply. Must be set together with guardrail_id.
            guardrail_stream_processing_mode: The guardrail processing mode
            guardrail_redact_input: Flag to redact input if a guardrail is triggered. Defaults to True.
            guardrail_redact_input_message: If a Bedrock Input guardrail triggers, replace the input with this message.
            guardrail_redact_output: Flag to redact output if guardrail is triggered. Defaults to False.
            guardrail_redact_output_message: If a Bedrock Output guardrail triggers, replace output with this message.
            guardrail_latest_message: Flag to send only the latest user message to guardrails.
                Defaults to False.
            max_tokens: Maximum number of tokens to generate in the response. Defaults to the model's
                output limit from the model info (``model_info.limits.max_output_tokens``) when known;
                otherwise ``maxTokens`` is not sent and Bedrock's per-model default applies. Pass ``None`` to
                opt out of the default and leave ``maxTokens`` unset.
            model_id: The Bedrock model ID (e.g., "global.anthropic.claude-sonnet-4-6")
            include_tool_result_status: Flag to include status field in tool results.
                True includes status, False removes status, "auto" determines based on model_id. Defaults to "auto".
            request_metadata: Key-value metadata to attach to the request for cost tracking and attribution.
                Appears in model invocation logs when invocation logging is enabled.
                See https://docs.aws.amazon.com/bedrock/latest/userguide/cost-mgmt-request-metadata.html
            service_tier: Service tier for the request, controlling the trade-off between latency and cost.
                Valid values: "default" (standard), "priority" (faster, premium), "flex" (cheaper, slower).
                Please check https://docs.aws.amazon.com/bedrock/latest/userguide/service-tiers-inference.html for
                supported service tiers, models, and regions
            stop_sequences: List of sequences that will stop generation when encountered
            streaming: Flag to enable/disable streaming. Defaults to True.
            strict_tools: Flag to enable structured output enforcement on tool definitions.
                When True, adds strict: true to each tool spec and automatically injects
                "additionalProperties": false into all object types in tool input schemas.
                Numeric, length and array size bounds (minimum/maximum, exclusiveMinimum/exclusiveMaximum,
                multipleOf, minLength/maxLength, maxItems, minItems above 1) are moved into the
                field's description in the copy sent to Bedrock. A @tool function still enforces the bounds
                declared with Field(...), on a parameter or inside a Pydantic model it takes, when it validates
                its input. Bounds that only a JSON schema carries, such as a tool's explicit inputSchema or an
                MCP tool's schema, are not validated by the SDK, so for those they become a hint to the model.
                Bedrock's strict mode compiles tool schemas into a constrained-decoding grammar and
                restricts which other JSON Schema features tool input schemas may use (for example, "oneOf"
                and tuples via "prefixItems" are unsupported and optional parameters are capped across all
                tools in the request). A schema that uses an unsupported feature fails at request time with a
                ValidationException; the SDK warns first for "prefixItems" or an open additionalProperties.
                See https://docs.aws.amazon.com/bedrock/latest/userguide/structured-output.html
                Reports ``deferred_tool_loading="unsupported"``, so ``Offload.defer`` and the
                ``deferred_tool_loading`` preset send every full spec, or under ``search="client"`` only
                ``search_tools`` and the tools it loaded; a ``model_info`` override of ``deferred_tool_loading``
                still wins.
            temperature: Controls randomness in generation (higher = more random)
            top_p: Controls diversity via nucleus sampling (alternative to temperature)
            use_native_token_count: Whether to use the native Bedrock CountTokens API.
                When True, count_tokens() calls the Bedrock API for accurate counts.
                When False (default), skips the API call and uses the local estimator.
        """

        additional_args: dict[str, Any] | None
        additional_request_fields: dict[str, Any] | None
        additional_response_field_paths: list[str] | None
        cache_prompt: str | None
        cache_config: CacheConfig | None
        cache_tools: str | CacheToolsConfig | None
        guardrail_id: str | None
        guardrail_trace: Literal["enabled", "disabled", "enabled_full"] | None
        guardrail_stream_processing_mode: Literal["sync", "async"] | None
        guardrail_version: str | None
        guardrail_redact_input: bool | None
        guardrail_redact_input_message: str | None
        guardrail_redact_output: bool | None
        guardrail_redact_output_message: str | None
        guardrail_latest_message: bool | None
        max_tokens: int | None
        model_id: str
        include_tool_result_status: Literal["auto"] | bool | None
        request_metadata: dict[str, str] | None
        service_tier: str | None
        stop_sequences: list[str] | None
        streaming: bool | None
        strict_tools: bool | None
        temperature: float | None
        top_p: float | None
        use_native_token_count: bool

    def __init__(
        self,
        *,
        boto_session: boto3.Session | None = None,
        boto_client_config: BotocoreConfig | None = None,
        region_name: str | None = None,
        endpoint_url: str | None = None,
        api_key: str | None = None,
        **model_config: Unpack[BedrockConfig],
    ):
        """Initialize provider instance.

        Args:
            boto_session: Boto Session to use when calling the Bedrock Model.
            boto_client_config: Configuration to use when creating the Bedrock-Runtime Boto Client.
                A `read_timeout` left unset falls back to the SDK default of 120 seconds.
            region_name: AWS region to use for the Bedrock service.
                Defaults to the AWS_REGION environment variable if set, or "us-west-2" if not set.
            endpoint_url: Custom endpoint URL for VPC endpoints (PrivateLink)
            api_key: Amazon Bedrock API key for bearer token authentication.
                When provided, requests use the API key instead of SigV4 signing.
            **model_config: Configuration options for the Bedrock model.
        """
        if region_name and boto_session:
            raise ValueError("Cannot specify both `region_name` and `boto_session`.")

        session = boto_session or boto3.Session()
        resolved_region = region_name or session.region_name or os.environ.get("AWS_REGION") or DEFAULT_BEDROCK_REGION
        self.config = BedrockModel.BedrockConfig(
            model_id=BedrockModel._get_default_model_with_warning(resolved_region, model_config),
            include_tool_result_status="auto",
        )
        self._tool_result_turn_separation_model_id: str | None = None
        self._streaming_tool_use_unsupported_model_id: str | None = None
        self._stale_thinking: StaleThinking = {}
        self.update_config(**model_config)

        logger.debug("config=<%s> | initializing", self.config)

        # Add strands-agents to the request user agent
        if boto_client_config:
            existing_user_agent = getattr(boto_client_config, "user_agent_extra", None)

            # Append 'strands-agents' to existing user_agent_extra or set it if not present
            if existing_user_agent:
                new_user_agent = f"{existing_user_agent} strands-agents"
            else:
                new_user_agent = "strands-agents"

            # merge() only carries over options the caller set, so an explicit read_timeout (None included) wins.
            client_config = (
                BotocoreConfig(read_timeout=DEFAULT_READ_TIMEOUT)
                .merge(boto_client_config)
                .merge(
                    BotocoreConfig(
                        user_agent_extra=new_user_agent,
                        **({"signature_version": UNSIGNED} if api_key else {}),
                    )
                )
            )
        else:
            client_config = BotocoreConfig(
                user_agent_extra="strands-agents",
                read_timeout=DEFAULT_READ_TIMEOUT,
                **({"signature_version": UNSIGNED} if api_key else {}),
            )

        self.client = session.client(
            service_name="bedrock-runtime",
            config=client_config,
            endpoint_url=endpoint_url,
            region_name=resolved_region,
        )

        if api_key:

            def set_bearer_auth(request: Any, **_: Any) -> None:
                request.headers["Authorization"] = f"Bearer {api_key}"

            self.client.meta.events.register("before-send.bedrock-runtime.*", set_bearer_auth)

        logger.debug("region=<%s> | bedrock client created", self.client.meta.region_name)

    @property
    @override
    def model_info(self) -> ModelInfo:
        """Reports server-side summary as off, Converse caching, reasoning, and text document aliases.

        Under ``strict_tools`` it also turns deferred tool loading off: strict mode needs each tool's full input schema,
        so it can't take a deferred tool as a stub.

        Claude-signed reasoning is taken back on a Claude model id, and on a model id that names no vendor, such as an
        application inference profile ARN. Reasoning produced through such an id is not tagged, so it is not kept from
        other vendors. JSON and XML documents are accepted whenever the model accepts plain text because Converse
        receives them with the ``txt`` format. A ``model_info`` override still wins over all of these.
        """
        # A foundation-model or system profile ARN ends in a vendor-qualified id; an application profile's does not.
        model_id = self.config.get("model_id")
        names_no_vendor = isinstance(model_id, str) and "." not in model_id.rsplit("/", 1)[-1]
        info = super().model_info
        accepted_mime_types = info.capabilities.accepted_mime_types
        accepted_mime_types_with_text_aliases = (
            tuple(dict.fromkeys((*accepted_mime_types, "application/json", "application/xml")))
            if accepted_mime_types is not None and _accepts_mime_type(info, "text/plain")
            else None
        )
        capabilities = ModelCapabilities(
            reasoning_provider="anthropic" if self._names_anthropic() or names_no_vendor else None,
            accepted_mime_types=accepted_mime_types_with_text_aliases,
        )
        return ModelInfo.merge(
            info,
            SERVER_SIDE_SUMMARY_OFF,
            None
            if self._takes_gpt_cache_points(info)
            else _converse_cache_model_info(str(self.config.get("model_id", ""))),
            ModelInfo(capabilities=capabilities),
            ModelInfo(capabilities=ModelCapabilities(deferred_tool_loading="unsupported"))
            if self.config.get("strict_tools")
            else None,
            self.config.get("model_info"),
        )

    @property
    def _limits_cache_points(self) -> bool:
        """Whether Converse limits where this model takes cache points.

        Nova and GPT-5.6+ take no tools point and no TTL, and a point only directly after text.
        """
        model_id = str(self.config.get("model_id", ""))
        return _converse_limits_cache_points(model_id) or self._takes_gpt_cache_points(super().model_info)

    def _takes_gpt_cache_points(self, info: ModelInfo) -> bool:
        """Whether this is an OpenAI GPT model that takes cache points, unless Converse refused them in this region.

        Args:
            info: The model info before the Converse caching override.
        """
        model_id = str(self.config.get("model_id", ""))
        return _converse_takes_gpt_cache_points(model_id, info) and not self._cache_points_refused()

    def _cache_points_refused(self) -> bool:
        """Whether Converse has refused cache points for this model ID in the client's region."""
        return self.client.meta.region_name in _CACHE_POINTS_REFUSED.get(str(self.config.get("model_id", "")), ())

    def _supported_ttl(self, ttl: str | None) -> str | None:
        """Return the TTL to send, dropping it with a one-time warning when the model rejects any TTL."""
        if not ttl or not self._limits_cache_points:
            return ttl
        # Caller depth varies, so stacklevel=1 pins dedup to this line (once per model id).
        warnings.warn(
            f"model_id=<{self.config.get('model_id')}> | ttl is not supported by this model,"
            " using the default cache duration",
            stacklevel=1,
        )
        return None

    @property
    def _cache_strategy(self) -> str | None:
        """The effective cache strategy for this request, or None when caching is off or unsupported.

        Resolves ``cache_config.strategy``: an explicit strategy is returned as written, while ``"auto"``
        maps to ``"anthropic"`` for models the model info says take cache points, and None for models
        without automatic caching support. For an id the model info does not list at all, Claude/Anthropic
        ids still map to ``"anthropic"``.
        """
        cache_config = self.config.get("cache_config")
        if not cache_config:
            return None
        if cache_config.strategy != "auto":
            return cache_config.strategy
        prompt_caching = self.model_info.capabilities.prompt_caching
        if prompt_caching is None:
            # Unlisted ids (a Claude release newer than the data, a prompt-router or custom-model ARN)
            # keep the historical name test so caching does not turn off until the data catches up.
            model_id = str(self.config.get("model_id", "")).lower()
            return "anthropic" if "claude" in model_id or "anthropic" in model_id else None
        return "anthropic" if prompt_caching == "cache_points" else None

    @override
    def update_config(self, **model_config: Unpack[BedrockConfig]) -> None:  # type: ignore
        """Update the Bedrock Model configuration with the provided arguments.

        Args:
            **model_config: Configuration overrides.
        """
        validate_config_keys(model_config, self.BedrockConfig)
        # __init__ delegates here, so the caller sits at stacklevel 4 on the constructor path.
        _warn_on_deprecated_cache_tools(model_config, stacklevel=4)

        guardrail_id = model_config.get("guardrail_id", self.config.get("guardrail_id"))
        guardrail_version = model_config.get("guardrail_version", self.config.get("guardrail_version"))
        if bool(guardrail_id) != bool(guardrail_version):
            raise ValueError("guardrail_id and guardrail_version must be set together")
        check_section_ttls({**self.config, **model_config})

        self.config.update(model_config)

    @override
    def get_config(self) -> BedrockConfig:
        """Get the current Bedrock Model configuration.

        Returns:
            The Bedrock model configuration.
        """
        model_id = self.config.get("model_id", "")
        config = resolve_config_metadata(self.config, model_id)
        max_tokens = resolve_max_tokens(self.config, model_id)
        if max_tokens is None or "max_tokens" in config:
            return config
        return {**config, "max_tokens": max_tokens}

    def format_request(
        self,
        messages: Messages,
        tool_specs: list[ToolSpec] | None = None,
        system_prompt_content: list[SystemContentBlock] | None = None,
        tool_choice: ToolChoice | None = None,
        dynamic_trailing_blocks: int = 0,
        **kwargs: Any,
    ) -> dict[str, Any]:
        """Format a Bedrock converse stream request.

        Args:
            messages: List of message objects to be processed by the model.
            tool_specs: List of tool specifications to make available to the model.
            tool_choice: Selection strategy for tool invocation.
            system_prompt_content: System prompt content blocks to provide context to the model.
            dynamic_trailing_blocks: How many trailing blocks of the last user message are rebuilt on every
                call, so the cache point goes ahead of them.
            **kwargs: Additional keyword arguments for future extensibility.

        Returns:
            A Bedrock converse stream request.
        """
        if not tool_specs:
            has_tool_content = any(
                any("toolUse" in block or "toolResult" in block for block in msg.get("content", [])) for msg in messages
            )
            if has_tool_content:
                tool_specs = [noop_tool.tool_spec]

        # Use system_prompt_content directly (copy for mutability)
        system_blocks: list[SystemContentBlock] = system_prompt_content.copy() if system_prompt_content else []

        # Add cache point if configured (backwards compatibility)
        if cache_prompt := self.config.get("cache_prompt"):
            warnings.warn(
                "cache_prompt is deprecated. Use SystemContentBlock with cachePoint instead.", UserWarning, stacklevel=3
            )
            system_blocks.append({"cachePoint": {"type": cache_prompt}})

        # Built ahead of the request so the tools cache point is known to the system cache point behind it.
        tools_cache_point = self._build_tools_cache_point() if tool_specs else []

        if self._should_cache_system(system_blocks):
            system_blocks.append({"cachePoint": {"type": "default"}})

        formatted_messages = self._format_bedrock_messages(
            messages, dynamic_trailing_blocks, sum("cachePoint" in block for block in system_blocks)
        )
        if self._tool_result_turn_separation_model_id == self.config["model_id"]:
            formatted_messages = self._separate_tool_result_turns(formatted_messages)

        additional_args = self.config.get("additional_args") or {}
        inference_config = {
            key: value
            for key, value in [
                ("maxTokens", self.get_config().get("max_tokens")),
                ("temperature", self.config.get("temperature")),
                ("topP", self.config.get("top_p")),
                ("stopSequences", self.config.get("stop_sequences")),
            ]
            if value is not None
        }

        request: dict[str, Any] = {
            "modelId": self.config["model_id"],
            "messages": formatted_messages,
            "system": self._apply_system_cache_ttl(system_blocks),
            **({"serviceTier": {"type": self.config["service_tier"]}} if self.config.get("service_tier") else {}),
            **({"requestMetadata": self.config["request_metadata"]} if self.config.get("request_metadata") else {}),
            **(
                {
                    "toolConfig": {
                        "tools": [
                            *[
                                {
                                    "toolSpec": {
                                        "name": tool_spec["name"],
                                        "description": tool_spec["description"],
                                        "inputSchema": (
                                            {
                                                "json": _strict_input_schema(
                                                    tool_spec["name"], tool_spec["inputSchema"]["json"]
                                                )
                                            }
                                            if self.config.get("strict_tools")
                                            else tool_spec["inputSchema"]
                                        ),
                                        **({"strict": True} if self.config.get("strict_tools") else {}),
                                    }
                                }
                                for tool_spec in tool_specs
                            ],
                            *tools_cache_point,
                        ],
                        **({"toolChoice": tool_choice if tool_choice else {"auto": {}}}),
                    }
                }
                if tool_specs
                else {}
            ),
            **(self._get_additional_request_fields(tool_choice)),
            **(
                {"additionalModelResponseFieldPaths": self.config["additional_response_field_paths"]}
                if self.config.get("additional_response_field_paths")
                else {}
            ),
            **(
                {
                    "guardrailConfig": {
                        "guardrailIdentifier": self.config["guardrail_id"],
                        "guardrailVersion": self.config["guardrail_version"],
                        "trace": self.config.get("guardrail_trace", "enabled"),
                        **(
                            {"streamProcessingMode": self.config.get("guardrail_stream_processing_mode")}
                            if self.config.get("guardrail_stream_processing_mode")
                            else {}
                        ),
                    }
                }
                if self.config.get("guardrail_id") and self.config.get("guardrail_version")
                else {}
            ),
            "inferenceConfig": inference_config,
        }
        # Before additional_args, whose objects belong to the caller and are sent as written.
        _limit_cache_points(
            request,
            bool(tools_cache_point)
            and defaults_tools_point(self.config.get("cache_config"), self.config.get("cache_tools")),
        )
        request.update(additional_args)
        request["inferenceConfig"] = {**inference_config, **(additional_args.get("inferenceConfig") or {})}
        return request

    def _get_additional_request_fields(self, tool_choice: ToolChoice | None) -> dict[str, Any]:
        """Get additional request fields, removing thinking if tool_choice forces tool use.

        Bedrock's API does not allow thinking mode when tool_choice forces tool use.
        When forcing a tool (e.g., for structured_output retry), we temporarily disable thinking.

        Args:
            tool_choice: The tool choice configuration.

        Returns:
            A dict containing additionalModelRequestFields if configured, or empty dict.
        """
        additional_fields = self.config.get("additional_request_fields")
        if not additional_fields:
            return {}

        # Check if tool_choice is forcing tool use ("any" or specific "tool")
        is_forcing_tool = tool_choice is not None and ("any" in tool_choice or "tool" in tool_choice)

        if is_forcing_tool and "thinking" in additional_fields:
            # Create a copy without the thinking key
            fields_without_thinking = {k: v for k, v in additional_fields.items() if k != "thinking"}
            if fields_without_thinking:
                return {"additionalModelRequestFields": fields_without_thinking}
            return {}

        return {"additionalModelRequestFields": additional_fields}

    def _converse(self, converse_method: Callable[..., Any], request: dict[str, Any]) -> Any:
        """Invoke the model, retrying once with drop_block when an edit before replayed thinking made it stale.

        The retry turns drop_block on for every later request that replays the same thinking blocks, since the stale
        blocks stay in history.
        """
        if (
            self._stale_thinking
            and not self._stale_thinking.keys().isdisjoint(
                replayed_thinking_keys(request["modelId"], request.get("messages") or [])
            )
            and (latched := _request_with_drop_block(request))
        ):
            logger.debug("model_id=<%s> | sending drop_block for stale thinking", request["modelId"])
            request = latched
        try:
            return self._send_with_cache_point_fallback(converse_method, request)
        except ClientError as error:
            error_code = error.response.get("Error", {}).get("Code")
            is_binding_error = error_code == "ValidationException" and is_thinking_binding_error(error)
            replayed = (
                replayed_thinking_keys(request["modelId"], request.get("messages") or []) if is_binding_error else set()
            )
            # Without a replayed key nothing latches, so like AnthropicModel it raises rather than retry every turn.
            retry_request = _request_with_drop_block(request) if replayed else None
            if retry_request is None:
                raise

        logger.warning(
            "model_id=<%s> | history edit invalidated replayed thinking blocks, retrying with drop_block",
            request["modelId"],
        )
        response = self._send_with_cache_point_fallback(converse_method, retry_request)
        # Latched only once the retry is accepted, so a rejected retry does not alter later requests.
        record_stale_thinking(self._stale_thinking, replayed)
        return response

    def _send_request(
        self,
        converse_method: Callable[..., Any],
        request: dict[str, Any],
        structured_output_model: type[BaseModel] | None,
    ) -> Any:
        """Send the request, routing structured output through its mechanism fallback."""
        if structured_output_model is None:
            return self._converse(converse_method, request)
        return self._converse_structured_output(converse_method, request, structured_output_model)

    def _send_with_cache_point_fallback(self, converse_method: Callable[..., Any], request: dict[str, Any]) -> Any:
        """Send the request, resending it once without cache points when Converse refuses every cache point.

        Converse takes cache points for some OpenAI GPT models and refuses them for others with an
        ``AccessDeniedException``. Once the resend is accepted, every later request to this model ID in the client's
        region goes without cache points for the process, caller-placed ones included. Any other error, including a
        ``ValidationException`` for one misplaced cache point, and any error for another model, is raised.
        """
        model_id = str(self.config.get("model_id", ""))
        if not _converse_takes_gpt_cache_points(model_id, super().model_info):
            return converse_method(**request)
        if self._cache_points_refused():
            return converse_method(**(_request_without_cache_points(request) or request))
        try:
            return converse_method(**request)
        except ClientError as error:
            retry_request = _request_without_cache_points(request) if _is_cache_points_refusal(error) else None
            if retry_request is None:
                raise

        response = converse_method(**retry_request)
        region = self.client.meta.region_name
        _CACHE_POINTS_REFUSED.setdefault(model_id, set()).add(region)
        logger.warning(
            "model_id=<%s>, region=<%s> | converse rejected cache points for this model, sending none",
            model_id,
            region,
        )
        return response

    def _apply_system_cache_ttl(self, system_blocks: list[SystemContentBlock]) -> list[SystemContentBlock]:
        """Apply the system prompt section's TTL to a system cache point that carries no TTL of its own.

        Bedrock rejects a TTL that exceeds an earlier cache point's, in the order toolConfig, system,
        messages. Filling the system point in keeps it from sitting at the default between two configured
        points. A TTL the caller wrote on the point is left as written.

        Args:
            system_blocks: System content blocks for the request.

        Returns:
            The blocks, with a cache point replaced rather than mutated since the caller owns the block.
        """
        if not system_blocks:
            return system_blocks

        ttl: str | None = None
        cache_config = self.config.get("cache_config")
        caching = cache_config is not None and self._cache_strategy == "anthropic"
        if caching:
            ttl = self._supported_ttl(self._section_ttls().system_prompt)

        normalized: list[SystemContentBlock] = []
        for block in system_blocks:
            cache_point = block.get("cachePoint")
            caller_ttl = cache_point.get("ttl") if cache_point else None
            if caching:
                caller_ttl = self._supported_ttl(caller_ttl)
            # A TTL the caller wrote is theirs, so only a falsy one is rewritten.
            if cache_point is None or caller_ttl:
                normalized.append(block)
                continue

            point: CachePoint = {**cache_point}
            # pop() rather than a conditional write, exactly as the message path does, so both paths drop
            # a falsy TTL by the same rule.
            point.pop("ttl", None)
            if ttl:
                point["ttl"] = ttl
            normalized.append(SystemContentBlock(**{**block, "cachePoint": point}))

        return normalized

    def _section_ttls(self) -> SectionTTLs:
        """The TTL of each cache section, the deprecated ``cache_tools`` standing in for an unset ``tools_ttl``."""
        cache_config = self.config.get("cache_config")
        if cache_config is None:
            return SectionTTLs(None, None, None)
        return section_ttls(cache_config, self.config.get("cache_tools"))

    def _should_cache_system(self, system_blocks: list[SystemContentBlock]) -> bool:
        """Whether to auto-inject a cache point at the end of the system prompt.

        Args:
            system_blocks: The system content blocks that will be sent to Bedrock.

        Returns:
            True if a cache point should be appended.
        """
        if self._cache_strategy != "anthropic":
            return False

        cache_config = self.config.get("cache_config")
        if not cache_config or cache_config.system_prompt_ttl is False:
            return False

        if not system_blocks:
            return False

        return not any("cachePoint" in block for block in system_blocks)

    def _build_tools_cache_point(self) -> list[dict[str, Any]]:
        """Build the cache point block appended to ``toolConfig.tools`` when tool caching is configured.

        An explicitly set ``cache_config.tools_ttl`` drives the point, mirroring ``system_prompt_ttl`` - a TTL
        string sets the tools section's own duration, True derives it from ``cache_config.ttl``, and False
        disables it; a section that carries no TTL of its own inherits ``cache_config.ttl``. When ``tools_ttl``
        is left unset (None), the deprecated model-level ``cache_tools`` drives the point if it is set, so existing
        configurations keep working unchanged; otherwise the tools are cached as with True.

        Returns:
            A single-element list containing the cache point block, or an empty list when tool caching is off.
        """
        cache_config = self.config.get("cache_config")
        if cache_config is not None and self._limits_cache_points and self._cache_strategy == "anthropic":
            tools_setting = (
                cache_config.tools_ttl if cache_config.tools_ttl is not None else self.config.get("cache_tools")
            )
            if tools_setting not in (None, False):
                # Caller depth varies, so stacklevel=1 pins dedup to this line (once per model id).
                warnings.warn(
                    f"model_id=<{self.config.get('model_id')}>, tools_ttl=<{tools_setting}> | this model accepts no"
                    " tool-level cache point,"
                    " tool definitions are cached only as part of the system prompt prefix",
                    stacklevel=1,
                )
            return []

        if cache_config is None or (cache_config.tools_ttl is None and self.config.get("cache_tools")):
            return self._build_deprecated_cache_tools_point(cache_config)

        if cache_config.tools_ttl is False or self._cache_strategy != "anthropic":
            return []

        return [{"cachePoint": cache_point(self._section_ttls().tools)}]

    def _build_deprecated_cache_tools_point(self, cache_config: CacheConfig | None) -> list[dict[str, Any]]:
        """Build the tools cache point from the deprecated model-level ``cache_tools`` option.

        Reached when ``cache_tools`` stands in for an unset ``cache_config.tools_ttl``, or without a ``cache_config``.

        Returns:
            A single-element list containing the cache point block, or an empty list when ``cache_tools`` is off.
        """
        cache_tools = self.config.get("cache_tools")
        if not cache_tools:
            return []

        if cache_config is not None and self._cache_strategy != "anthropic":
            return []

        if isinstance(cache_tools, CacheToolsConfig):
            cache_type, ttl = cache_tools.type, cache_tools.ttl
        else:
            cache_type, ttl = cache_tools, None

        if not ttl and cache_config and self._cache_strategy == "anthropic":
            ttl = self._section_ttls().tools

        cache_point: dict[str, Any] = {"type": cache_type}
        if ttl:
            cache_point["ttl"] = ttl

        return [{"cachePoint": cache_point}]

    def _honor_placed_cache_point(self, content: list[dict[str, Any]], placed_idx: int, msg_idx: int) -> bool:
        """Keep a caller-placed cache point, taking the configured TTL and the document rule.

        The caller's *position* is honored; their TTL is not. Bedrock processes cache points in the
        order toolConfig, system, messages and rejects a longer TTL that follows a shorter one, so a
        TTL written here can turn a working configuration into a rejected request - verified against
        the API: tools at 5m with a hand-placed 1h on the message is rejected, the same shape at 5m is
        accepted. Normalizing to the configured messages TTL is what makes the honored path TTL-identical
        to the automatic one, which is the only behaviour this method should be changing.

        Args:
            content: Content blocks of the last user message (modified in place).
            placed_idx: Index of the caller-placed cache point.
            msg_idx: Index of the message, for logging.

        Returns:
            True when the point was kept, possibly relocated. False when nothing cacheable precedes it,
            or, on a model that takes a cache point only after text, no text precedes it, so the point was
            removed: Bedrock rejects a cache point with no content ahead of it ("There
            is nothing available to cache"). The caller then retries automatic placement, except after a
            leading document, where the blocks after the point are per-call content and no position ahead
            of them is legal, so the message ends up with no cache point at all.
        """
        placed = content[placed_idx]

        if placed_idx == 0:
            del content[placed_idx]
            logger.warning(
                "msg_idx=<%s> | removed cache point with no content ahead of it, falling back to automatic placement",
                msg_idx,
            )
            return False

        cache_point = placed["cachePoint"]
        # Dropping it unconditionally also handles a caller TTL of None or "", which botocore and
        # Bedrock respectively reject before the request can even be judged on placement. The
        # non-increasing rule itself is documented on CacheConfig.
        cache_point.pop("ttl", None)
        if ttl := self._supported_ttl(self._section_ttls().messages):
            cache_point["ttl"] = ttl

        nova_rules = self._limits_cache_points
        if nova_rules:
            target_idx = _step_back_to_text(content, placed_idx)
        else:
            target_idx = step_back_over_documents(content, placed_idx)

        if target_idx != placed_idx:
            del content[placed_idx]
            if target_idx == 0 and nova_rules:
                # Caller depth varies, so stacklevel=1 pins dedup to this line (once per model id).
                warnings.warn(
                    f"model_id=<{self.config.get('model_id')}> | dropped a caller-placed cache point with no text"
                    " ahead of it, this model takes one only directly after text, placing it automatically instead",
                    stacklevel=1,
                )
                return False
            if target_idx == 0:
                # Nothing precedes the documents, so the point has nowhere legal to go ahead of the caller's boundary.
                logger.warning("msg_idx=<%s> | dropped cache point ahead of a leading document", msg_idx)
                return False
            content.insert(target_idx, placed)
            logger.debug("msg_idx=<%s>, block_idx=<%s> | relocated caller-placed cache point", msg_idx, target_idx)
            return True

        logger.debug("msg_idx=<%s>, block_idx=<%s> | honored caller-placed cache point", msg_idx, placed_idx)
        return True

    def _inject_cache_point(
        self, messages: list[dict[str, Any]], dynamic_trailing_blocks: int = 0, system_cache_points: int = 0
    ) -> None:
        """Place the conversation cache points: one in the last user message, several across recent ones on Nova.

        A cache point already present in the last user message is honored where it sits rather than
        replaced: a caller places one to mark where its reusable prefix ends, ahead of content that is
        rebuilt every call. Moving it to the end of the message would put that per-call content inside
        the cached prefix, so every request would write a new entry and none would ever read one.

        Cache points in earlier messages are still removed, so they cannot accumulate one per turn
        against the provider's cache-point budget. Nova is the exception: it gets a point on each of its last
        few user messages with text (see ``_nova_cache_point_positions``).

        Args:
            messages: List of messages to inject cache point into (modified in place).
            dynamic_trailing_blocks: How many trailing blocks of the last user message are rebuilt on every call.
                The point goes ahead of them, for the same reason a caller-placed one is honored.
            system_cache_points: How many cache points the system prompt carries. Nova gets fewer conversation
                points when the full set would take the request past the cache points Converse accepts.
        """
        if not messages:
            return

        last_user_idx: int | None = None
        for msg_idx, msg in enumerate(messages):
            if msg.get("role") == "user":
                last_user_idx = msg_idx

        for msg_idx, msg in enumerate(messages):
            if msg_idx == last_user_idx:
                continue
            content = msg.get("content", [])
            for block_idx, block in reversed(list(enumerate(content))):
                if "cachePoint" in block:
                    del content[block_idx]
                    logger.warning(
                        "msg_idx=<%s>, block_idx=<%s> | stripped existing cache point (auto mode manages cache points)",
                        msg_idx,
                        block_idx,
                    )

        if last_user_idx is not None and messages[last_user_idx].get("content"):
            point = cache_point(self._supported_ttl(self._section_ttls().messages))

            content = messages[last_user_idx]["content"]

            # Blocks after the caller's boundary are per-call content, so a fallback point never lands among them.
            trailing_blocks = dynamic_trailing_blocks
            nova_points = min(_NOVA_CONVERSATION_CACHE_POINTS, MAX_CACHE_POINTS - system_cache_points)
            placed_idxs = [idx for idx, block in enumerate(content) if "cachePoint" in block]
            if placed_idxs:
                # One boundary per message, so this message contributes a single cache point to the budget.
                # Extras are not worthless - a second point ahead of the per-call tail doubles the cached
                # prefix - but Bedrock allows only four cache points per request and the budget is shared
                # across toolConfig, system and messages. The SDK already spends up to two of them via
                # cache_tools and cache_prompt, so honoring a caller's extras needs that arithmetic
                # first, or three caller points become a hard rejection rather than weaker caching.
                for extra_idx in reversed(placed_idxs[1:]):
                    del content[extra_idx]
                    logger.warning(
                        "msg_idx=<%s>, block_idx=<%s> | stripped existing cache point (auto mode manages cache points)",
                        last_user_idx,
                        extra_idx,
                    )
                if self._limits_cache_points and nova_points <= 0:
                    del content[placed_idxs[0]]
                    logger.warning(
                        "msg_idx=<%s>, block_idx=<%s> | no cache point left after the system prompt"
                        " | dropped caller-placed cache point",
                        last_user_idx,
                        placed_idxs[0],
                    )
                    return
                if self._honor_placed_cache_point(content, placed_idxs[0], last_user_idx):
                    if self._limits_cache_points:
                        # The caller's point is the newest one, so the rest go on the user messages before it.
                        self._inject_nova_cache_points(messages, last_user_idx - 1, 0, nova_points - 1)
                    return
                trailing_blocks = max(trailing_blocks, len(content) - placed_idxs[0])
                if not content:
                    # Removing the point emptied the message, so there is nothing left to cache and
                    # re-adding one would rebuild the request Bedrock just refused. Bedrock rejects an
                    # empty message too, exactly as the pre-existing strip path already did.
                    logger.debug("msg_idx=<%s> | no content left to cache", last_user_idx)
                    return
                if placed_idxs[0] > 0 and not self._limits_cache_points:
                    # Only leading documents preceded the point, and the blocks after it are per-call content.
                    logger.debug("msg_idx=<%s> | no position ahead of the caller's boundary", last_user_idx)
                    return
                # The point could not legally stay, so fall through to automatic placement below.

            if self._limits_cache_points:
                self._inject_nova_cache_points(messages, last_user_idx, trailing_blocks, nova_points)
                return

            if dynamic_trailing_blocks:
                # Routed through the honor path so the document rule and configured TTL still apply.
                boundary_idx = max(0, len(content) - dynamic_trailing_blocks)
                if boundary_idx == 0:
                    logger.debug("msg_idx=<%s> | skipped cache point, no durable prefix", last_user_idx)
                    return
                content.insert(boundary_idx, {"cachePoint": point})
                # A False here means a leading document left no legal position ahead of the per-call blocks.
                self._honor_placed_cache_point(content, boundary_idx, last_user_idx)
                return

            insert_idx = step_back_over_documents(content, len(content))
            if insert_idx == 0:
                logger.debug("msg_idx=<%s> | skipped cache point, message holds only non-PDF documents", last_user_idx)
                return
            content.insert(insert_idx, {"cachePoint": point})

            logger.debug("msg_idx=<%s> | added cache point to last user message", last_user_idx)

    def _inject_nova_cache_points(
        self, messages: list[dict[str, Any]], last_user_idx: int, dynamic_trailing_blocks: int, count: int
    ) -> None:
        """Place up to ``count`` Nova conversation cache points, which take no TTL."""
        positions = _nova_cache_point_positions(messages, last_user_idx, dynamic_trailing_blocks, count)
        if not positions:
            logger.debug("no user text to follow or no cache point left, skipped conversation cache point")
        for msg_idx, block_idx in positions:
            messages[msg_idx]["content"].insert(block_idx, {"cachePoint": {"type": "default"}})
            logger.debug("msg_idx=<%s>, block_idx=<%s> | added cache point after text", msg_idx, block_idx)

    def _find_last_user_text_message_index(self, messages: Messages) -> int | None:
        """Find the index of the last user message containing text or image content.

        This is used for guardrail_latest_message to ensure that guardContent wrapping
        targets the correct message even when toolResult messages follow.

        Args:
            messages: List of messages to search

        Returns:
            Index of the last user message with text/image content, or None if not found
        """
        for idx in reversed(range(len(messages))):
            msg = messages[idx]
            if msg["role"] == "user" and any("text" in cb or "image" in cb for cb in msg.get("content", [])):
                return idx
        return None

    def _names_anthropic(self) -> bool:
        model_id = str(self.config.get("model_id", "")).lower()
        return "anthropic" in model_id or "claude" in model_id

    def _tag_reasoning(self, event: StreamEvent) -> StreamEvent:
        """Tag a Claude model's signed or redacted reasoning; a model id that names no vendor stays untagged."""
        if not self._names_anthropic() or not isinstance(event, dict):
            return event
        reasoning = event.get("contentBlockDelta", {}).get("delta", {}).get("reasoningContent", {})
        if not (reasoning.get("signature") or reasoning.get("redactedContent")):
            return event
        provider_data: ReasoningProviderData = {"provider": "anthropic", "modelId": self.config["model_id"], "data": {}}
        block_delta = event["contentBlockDelta"]
        delta = {**block_delta["delta"], "reasoningContent": {**reasoning, "providerData": provider_data}}
        return cast(StreamEvent, {**event, "contentBlockDelta": {**block_delta, "delta": delta}})

    def _rejects_reasoning_block(self, reasoning: ReasoningContentBlock) -> bool:
        """Whether the configured model would reject this ``reasoningContent`` block if it were replayed.

        Only blocks that are certain to fail are dropped. ``signature`` is Anthropic-only: Anthropic models reject
        ``reasoningText`` without one and every other model rejects ``reasoningText`` with one. Models in
        ``_MODELS_REJECT_REASONING_TEXT`` reject ``reasoningText`` outright and DeepSeek rejects any reasoning block.
        ``redactedContent`` is otherwise opaque and kept, as is every block when the model ID is an ARN or bare
        inference profile ID that names no vendor.
        """
        model_id = self.config["model_id"].lower()
        if "deepseek" in model_id:
            return True
        if "reasoningText" not in reasoning:
            return False
        signed = bool(reasoning["reasoningText"].get("signature"))
        if "anthropic" in model_id or "claude" in model_id:
            return not signed
        if model_id.startswith("arn:") or "." not in model_id:
            return False
        if any(model in model_id for model in _MODELS_REJECT_REASONING_TEXT):
            return True
        return signed

    def _format_bedrock_messages(
        self, messages: Messages, dynamic_trailing_blocks: int = 0, system_cache_points: int = 0
    ) -> list[dict[str, Any]]:
        """Format messages for Bedrock API compatibility.

        This function ensures messages conform to Bedrock's expected format by:
        - Filtering out SDK_UNKNOWN_MEMBER content blocks
        - Eagerly filtering content blocks to only include Bedrock-supported fields
        - Ensuring all message content blocks are properly formatted for the Bedrock API
        - Optionally wrapping the last user message in guardrailConverseContent blocks
        - Injecting cache points when cache_config is set with strategy="auto"

        Args:
            messages: List of messages to format
            dynamic_trailing_blocks: How many trailing blocks of the last user message are rebuilt on every
                call, so the cache point goes ahead of them.
            system_cache_points: How many cache points the system prompt carries.

        Returns:
            Messages formatted for Bedrock API compatibility

        Note:
            Unlike other APIs that ignore unknown fields, Bedrock only accepts a strict
            subset of fields for each content block type and throws validation exceptions
            when presented with unexpected fields. Therefore, we must eagerly filter all
            content blocks to remove any additional fields before sending to Bedrock.
            https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ContentBlock.html
        """
        cleaned_messages: list[dict[str, Any]] = []

        filtered_unknown_members = False
        dropped_reasoning_content = False
        skipped_injected = False

        # Pre-compute the index of the last user message containing text or image content.
        # This ensures guardContent wrapping is maintained across tool execution cycles, where
        # the final message in the list is a toolResult (role=user) rather than text/image content.
        last_user_text_idx = None
        if self.config.get("guardrail_latest_message", False):
            last_user_text_idx = self._find_last_user_text_message_index(messages)

        for idx, message in enumerate(messages):
            cleaned_content: list[dict[str, Any]] = []

            for content_block in message["content"]:
                # Filter out SDK_UNKNOWN_MEMBER content blocks
                if "SDK_UNKNOWN_MEMBER" in content_block:
                    filtered_unknown_members = True
                    continue

                # Only a direct model call or a model_info override that turns temporary_messages on gets here.
                if "injected" in content_block:
                    skipped_injected = True
                    continue

                if "reasoningContent" in content_block and self._rejects_reasoning_block(
                    content_block["reasoningContent"]
                ):
                    dropped_reasoning_content = True
                    continue

                # Format content blocks for Bedrock API compatibility
                formatted_content = self._format_request_message_content(content_block)
                if formatted_content is None:
                    continue

                # Wrap text or image content in guardContent if this is the last user text/image message.
                # Bedrock guardContent supports a narrower set of image formats than image content.
                if idx == last_user_text_idx and ("text" in formatted_content or "image" in formatted_content):
                    if "text" in formatted_content:
                        # Bedrock rejects a blank guardContent block, and there is nothing to screen.
                        if formatted_content["text"].strip():
                            formatted_content = {"guardContent": {"text": {"text": formatted_content["text"]}}}
                        else:
                            logger.warning(
                                "msg_idx=<%s> | blank text | skipping guardContent wrap",
                                idx,
                            )
                    elif "image" in formatted_content:
                        image_format = formatted_content["image"].get("format", "")
                        supported_formats = self.client.meta.service_model.shape_for(
                            "GuardrailConverseImageFormat"
                        ).enum
                        if image_format in supported_formats:
                            formatted_content = {"guardContent": {"image": formatted_content["image"]}}
                        else:
                            logger.warning(
                                "image_format=<%s> | format not supported by bedrock guardrails | "
                                "skipping guardContent wrap",
                                image_format,
                            )

                cleaned_content.append(formatted_content)

            # Create new message with cleaned content (skip if empty)
            if cleaned_content:
                cleaned_messages.append({"content": cleaned_content, "role": message["role"]})

        if filtered_unknown_members:
            logger.warning(
                "Filtered out SDK_UNKNOWN_MEMBER content blocks from messages, consider upgrading boto3 version"
            )
        if skipped_injected:
            logger.warning("block_type=<injected> | bedrock does not send injected blocks | skipping it")
        if dropped_reasoning_content:
            logger.debug(
                "model_id=<%s> | dropped reasoningContent blocks the model does not accept", self.config["model_id"]
            )

        # Inject cache point into cleaned_messages (not original messages) if cache_config is set
        cache_config = self.config.get("cache_config")
        if cache_config:
            cache_strategy = self._cache_strategy
            # A model Converse caches implicitly needs no cache points, so it gets no warning.
            implicit = self.model_info.capabilities.prompt_caching == "auto"
            if cache_config.strategy == "auto" and not cache_strategy and not implicit:
                logger.warning(
                    "model_id=<%s> | cache_config is enabled but this model does not support automatic caching",
                    self.config.get("model_id"),
                )
            if cache_strategy == "anthropic" and cache_config.messages_ttl is not False:
                self._inject_cache_point(cleaned_messages, dynamic_trailing_blocks, system_cache_points)

        return cleaned_messages

    def _converse_structured_output(
        self,
        converse_method: Callable[..., Any],
        request: dict[str, Any],
        structured_output_model: type[BaseModel],
    ) -> Any:
        """Send a structured output request with the strongest mechanism the model accepts.

        Mechanisms the model rejects are remembered for the process, so later requests start at the one that works.
        Rejections happen during request validation, before the model generates anything. AnthropicModel follows the
        same order but resends through stream(), since its rejection arrives inside the stream.
        """
        model_id = request["modelId"]
        mechanisms = structured_output_mechanisms(
            unsupported_mechanisms("bedrock", model_id, structured_output_model),
            request.get("toolConfig", {}).get("toolChoice"),
            structured_output_model,
            self.model_info,
        )
        if "native" in mechanisms and not self._client_supports_native_output():
            warnings.warn(
                "Native structured output requires botocore>=1.42.42; if the model cannot be forced to call the "
                "structured output tool, structured output falls back to auto tool choice",
                stacklevel=2,
            )
            mechanisms.remove("native")
        for mechanism in mechanisms[:-1]:
            try:
                return self._converse(
                    converse_method, self._structured_output_request(request, mechanism, structured_output_model)
                )
            except ClientError as error:
                if not _is_unsupported_mechanism_error(error, mechanism, model_id, structured_output_model):
                    raise
        return self._converse(
            converse_method, self._structured_output_request(request, mechanisms[-1], structured_output_model)
        )

    def _client_supports_native_output(self) -> bool:
        """Whether the installed botocore accepts the Converse outputConfig field, added in 1.42.42."""
        operation = "ConverseStream" if self.config.get("streaming", True) else "Converse"
        return "outputConfig" in self.client.meta.service_model.operation_model(operation).input_shape.members

    def _structured_output_request(
        self, request: dict[str, Any], mechanism: StructuredOutputMechanism, structured_output_model: type[BaseModel]
    ) -> dict[str, Any]:
        """Build the request for a structured output mechanism from the forced request.

        Converse has no tool choice that rules out tool calls, so on native and auto the model may still call another
        tool; the agent loop runs it and the retry continues with the same mechanism.
        """
        if mechanism == "forced":
            return request

        auto = cast(ToolChoice, {"auto": ToolChoiceAuto()})
        variant = {key: value for key, value in request.items() if key != "additionalModelRequestFields"}
        if "toolConfig" in request:
            variant["toolConfig"] = {**request["toolConfig"], "toolChoice": auto}
        # Rebuilt for auto to restore the thinking forcing strips; additional_args still wins, as in format_request.
        variant.update(self._get_additional_request_fields(auto))
        if (user_fields := (self.config.get("additional_args") or {}).get("additionalModelRequestFields")) is not None:
            variant["additionalModelRequestFields"] = user_fields
        if mechanism == "native":
            variant["outputConfig"] = {
                **request.get("outputConfig", {}),
                **_native_output_config(structured_output_model),
            }
        return variant

    @staticmethod
    def _separate_tool_result_turns(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Separate adjacent user turns rejected by some Bedrock models.

        A neutral assistant turn separates a tool-result-only user turn from the
        next conversation turn described in #1223. The transformation is
        request-local and idempotent, so persisted conversation history is not
        mutated and repeated application does not add more separators.
        """
        separated_messages: list[dict[str, Any]] = []

        for message in messages:
            if separated_messages and separated_messages[-1].get("role") == "user" and message.get("role") == "user":
                previous_content = separated_messages[-1].get("content", [])
                current_content = message.get("content", [])
                if (
                    previous_content
                    and all("toolResult" in block for block in previous_content)
                    and current_content
                    and all("toolResult" not in block for block in current_content)
                ):
                    separated_messages.append({"role": "assistant", "content": [{"text": "Tool result received."}]})

            separated_messages.append(message)

        return separated_messages

    def _should_include_tool_result_status(self) -> bool:
        """Determine whether to include tool result status based on current config."""
        include_status = self.config.get("include_tool_result_status", "auto")

        if include_status is True:
            return True
        elif include_status is False:
            return False
        else:  # "auto"
            return any(model in self.config["model_id"] for model in _MODELS_INCLUDE_STATUS)

    def _should_convert_json_to_text(self) -> bool:
        """Determine whether JSON content blocks in tool results should be converted to text.

        Some models (e.g., Amazon Nova) hallucinate when tool results contain JSON content
        blocks. Converting them to their text representation avoids this issue.
        """
        return any(model in self.config["model_id"] for model in _MODELS_CONVERT_JSON_TO_TEXT)

    def _handle_location(self, location: SourceLocation) -> dict[str, Any] | None:
        """Convert location content block to Bedrock format if its an S3Location."""
        if location["type"] == "s3":
            s3_location = cast(S3Location, location)
            formatted_document_s3: dict[str, Any] = {"uri": s3_location["uri"]}
            if "bucketOwner" in s3_location:
                formatted_document_s3["bucketOwner"] = s3_location["bucketOwner"]
            return {"s3Location": formatted_document_s3}
        else:
            logger.warning("Non s3 location sources are not supported by Bedrock | skipping content block")
            return None

    def _format_request_message_content(self, content: ContentBlock) -> dict[str, Any] | None:
        """Format a Bedrock content block.

        Bedrock strictly validates content blocks and throws exceptions for unknown fields.
        This function extracts only the fields that Bedrock supports for each content type.

        Args:
            content: Content block to format.

        Returns:
            Bedrock formatted content block.

        Raises:
            TypeError: If the content block type is not supported by Bedrock.
        """
        # Only the provider that ran a server tool reads it.
        if "serverTool" in content:
            return None

        # https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_CachePointBlock.html
        if "cachePoint" in content:
            cache_point = content["cachePoint"]
            result: dict[str, Any] = {"type": cache_point["type"]}
            if cache_point.get("ttl"):
                result["ttl"] = cache_point["ttl"]
            return {"cachePoint": result}

        # https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_AudioBlock.html
        if "audio" in content:
            audio = content["audio"]
            source = audio["source"]
            formatted_audio_source: dict[str, Any] | None
            if "location" in source:
                formatted_audio_source = self._handle_location(source["location"])
                if formatted_audio_source is None:
                    return None
            elif "bytes" in source:
                formatted_audio_source = {"bytes": source["bytes"]}

            result = {"format": audio["format"], "source": formatted_audio_source}
            return {"audio": result}

        # https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_DocumentBlock.html
        if "document" in content:
            document = content["document"]
            result = {}

            # Handle required fields (all optional due to total=False)
            if "name" in document:
                result["name"] = document["name"]
            if "format" in document:
                result["format"] = "txt" if document["format"] in ("json", "xml") else document["format"]

            # Handle source - supports bytes or location
            if "source" in document:
                source = document["source"]
                formatted_document_source: dict[str, Any] | None
                if "location" in source:
                    formatted_document_source = self._handle_location(source["location"])
                    if formatted_document_source is None:
                        return None
                elif "bytes" in source:
                    formatted_document_source = {"bytes": source["bytes"]}
                result["source"] = formatted_document_source

            # Handle optional fields
            if "citations" in document and document["citations"] is not None:
                result["citations"] = {"enabled": document["citations"]["enabled"]}
            if "context" in document:
                result["context"] = document["context"]

            return {"document": result}

        # https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_GuardrailConverseContentBlock.html
        if "guardContent" in content:
            guard = content["guardContent"]
            guard_text = guard["text"]
            text_block: dict[str, Any] = {"text": guard_text["text"]}
            if "qualifiers" in guard_text:
                text_block["qualifiers"] = guard_text["qualifiers"]
            return {"guardContent": {"text": text_block}}

        # https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ImageBlock.html
        if "image" in content:
            image = content["image"]
            source = image["source"]
            formatted_image_source: dict[str, Any] | None
            if "location" in source:
                formatted_image_source = self._handle_location(source["location"])
                if formatted_image_source is None:
                    return None
            elif "bytes" in source:
                formatted_image_source = {"bytes": source["bytes"]}
            result = {"format": image["format"], "source": formatted_image_source}
            return {"image": result}

        # https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ReasoningContentBlock.html
        if "reasoningContent" in content:
            reasoning = content["reasoningContent"]
            result = {}

            if "reasoningText" in reasoning:
                reasoning_text = reasoning["reasoningText"]
                result["reasoningText"] = {}
                if "text" in reasoning_text:
                    result["reasoningText"]["text"] = reasoning_text["text"]
                # Only include signature if truthy (avoid empty strings)
                if reasoning_text.get("signature"):
                    result["reasoningText"]["signature"] = reasoning_text["signature"]

            if "redactedContent" in reasoning:
                result["redactedContent"] = reasoning["redactedContent"]

            return {"reasoningContent": result}

        # https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_SearchResultBlock.html
        if "searchResult" in content:
            search_result = content["searchResult"]
            result = {
                "source": search_result["source"],
                "title": search_result["title"],
                "content": [{"text": block["text"]} for block in search_result["content"]],
            }
            if "citations" in search_result:
                result["citations"] = {"enabled": search_result["citations"]["enabled"]}
            return {"searchResult": result}

        # Pass through text and other simple content types
        if "text" in content:
            return {"text": content["text"]}

        # https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ToolResultBlock.html
        if "toolResult" in content:
            tool_result = content["toolResult"]
            # Normalize empty toolResult content arrays.
            # Some model providers (e.g., Nemotron) reject toolResult blocks with
            # content: [] via the Converse API, while others (e.g., Claude) accept
            # them. Replace empty content with a minimal text block to ensure
            # cross-model compatibility. This follows the same pattern as the
            # TypeScript SDK's _formatMessages in bedrock.ts.
            tool_result_content_list = tool_result.get("content") or [{"text": ""}]
            formatted_content: list[dict[str, Any]] = []
            for tool_result_content in tool_result_content_list:
                if "toolReference" in tool_result_content:
                    # ModelProxy sends references as text unless a model_info override reports native deferral, which
                    # Converse lacks. Converse then gets every full spec, so the tool only needs naming.
                    formatted_content.append({"text": f"Loaded {tool_result_content['toolReference']['name']}."})
                elif "json" in tool_result_content:
                    if self._should_convert_json_to_text():
                        formatted_content.append({"text": json.dumps(tool_result_content["json"])})
                    else:
                        # Handle json field since not in ContentBlock but valid in ToolResultContent
                        json_value = _strip_blank_json_keys(tool_result_content["json"])
                        # Bedrock's ToolResultContentBlock.json must be an object; wrap anything else
                        # under the same "$value" key the TypeScript SDK uses for array results.
                        if not isinstance(json_value, dict):
                            json_value = {"$value": json_value}
                        formatted_content.append({"json": json_value})
                else:
                    formatted_message_content = self._format_request_message_content(
                        cast(ContentBlock, tool_result_content)
                    )
                    if formatted_message_content is None:
                        continue
                    formatted_content.append(formatted_message_content)

            result = {
                "content": formatted_content,
                "toolUseId": tool_result["toolUseId"],
            }
            if "status" in tool_result and self._should_include_tool_result_status():
                result["status"] = tool_result["status"]
            return {"toolResult": result}

        # https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ToolUseBlock.html
        if "toolUse" in content:
            tool_use = content["toolUse"]
            return {
                "toolUse": {
                    "input": _normalize_bedrock_tool_input(tool_use.get("input")),
                    "name": tool_use["name"],
                    "toolUseId": tool_use["toolUseId"],
                }
            }

        # https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_VideoBlock.html
        if "video" in content:
            video = content["video"]
            source = video["source"]
            formatted_video_source: dict[str, Any] | None
            if "location" in source:
                formatted_video_source = self._handle_location(source["location"])
                if formatted_video_source is None:
                    return None
            elif "bytes" in source:
                formatted_video_source = {"bytes": source["bytes"]}
            video_format = _BEDROCK_VIDEO_FORMAT_ALIASES.get(video["format"], video["format"])
            result = {"format": video_format, "source": formatted_video_source}
            return {"video": result}

        # https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_CitationsContentBlock.html
        if "citationsContent" in content:
            citations = content["citationsContent"]
            result = {}

            if "citations" in citations:
                result["citations"] = []
                for citation in citations["citations"]:
                    filtered_citation: dict[str, Any] = {}
                    if "location" in citation:
                        filtered_citation["location"] = citation["location"]
                    if "sourceContent" in citation:
                        filtered_source_content: list[dict[str, Any]] = []
                        for source_content in citation["sourceContent"]:
                            if "text" in source_content:
                                filtered_source_content.append({"text": source_content["text"]})
                        if filtered_source_content:
                            filtered_citation["sourceContent"] = filtered_source_content
                    if "title" in citation:
                        filtered_citation["title"] = citation["title"]
                    # Send source only when Bedrock returned one. Search result citations require it,
                    # and some models reject it on document citations.
                    if citation.get("source"):
                        filtered_citation["source"] = citation["source"]
                    result["citations"].append(filtered_citation)

            if "content" in citations:
                filtered_content: list[dict[str, Any]] = []
                for generated_content in citations["content"]:
                    if "text" in generated_content:
                        filtered_content.append({"text": generated_content["text"]})
                if filtered_content:
                    result["content"] = filtered_content

            return {"citationsContent": result}

        content_type = next(iter(content), None)
        raise TypeError(f"content_type=<{content_type}> | unsupported type")

    def _should_redact_guardrail_content(self, guardrail_data: dict[str, Any] | None, stop_reason: str | None) -> bool:
        """Check whether a guardrail blocked content and redaction should occur.

        Bedrock reports stop_reason=guardrail_intervened for both blocked and masked content, so the
        stop reason alone cannot distinguish the two. When Bedrock carries a trace we defer to it:
        redact only when a policy's action is BLOCKED. ANONYMIZED (masked) spans are already
        substituted in place server-side and the surrounding message must be preserved. When the
        trace is absent (typically guardrail_trace='disabled'), we fall back to the stop reason.

        Args:
            guardrail_data: Guardrail assessment from trace information, if any.
            stop_reason: The stop reason reported by Bedrock, if any.

        Returns:
            True if blocked content should be redacted, False otherwise.
        """
        if guardrail_data is not None:
            input_assessment = guardrail_data.get("inputAssessment", {})
            output_assessments = guardrail_data.get("outputAssessments", {})

            if any(self._find_detected_and_blocked_policy(assessment) for assessment in input_assessment.values()):
                return True
            if any(self._find_detected_and_blocked_policy(assessment) for assessment in output_assessments.values()):
                return True
            return False

        return stop_reason == "guardrail_intervened"

    def _generate_redaction_events(self) -> list[StreamEvent]:
        """Generate redaction events based on configuration.

        Returns:
            List of redaction events to yield.
        """
        events: list[StreamEvent] = []

        if self.config.get("guardrail_redact_input", True):
            logger.debug("Redacting user input due to guardrail.")
            events.append(
                {
                    "redactContent": {
                        "redactUserContentMessage": self.config.get(
                            "guardrail_redact_input_message", "[User input redacted.]"
                        )
                    }
                }
            )

        if self.config.get("guardrail_redact_output", False):
            logger.debug("Redacting assistant output due to guardrail.")
            events.append(
                {
                    "redactContent": {
                        "redactAssistantContentMessage": self.config.get(
                            "guardrail_redact_output_message",
                            "[Assistant output redacted.]",
                        )
                    }
                }
            )

        return events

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
        """Count tokens using Bedrock's native CountTokens API.

        Uses the same message format as the Converse API to get accurate token counts
        directly from the Bedrock service.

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
        if self.config.get("use_native_token_count") is not True:
            return await super().count_tokens(
                messages,
                tool_specs,
                system_prompt,
                system_prompt_content,
                deferred_tools=deferred_tools,
                tool_search=tool_search,
            )

        model_id: str = self.config["model_id"]

        if model_id in _SKIP_COUNT_TOKENS_MODELS:
            return await super().count_tokens(
                messages,
                tool_specs,
                system_prompt,
                system_prompt_content,
                deferred_tools=deferred_tools,
                tool_search=tool_search,
            )

        try:
            if system_prompt and system_prompt_content is None:
                system_prompt_content = [{"text": system_prompt}]

            request = self.format_request(messages, tool_specs, system_prompt_content)
            converse_input: dict[str, Any] = {}
            if "messages" in request:
                converse_input["messages"] = request["messages"]
            if "system" in request:
                converse_input["system"] = request["system"]
            if "toolConfig" in request:
                converse_input["toolConfig"] = request["toolConfig"]

            response = await asyncio.to_thread(
                self.client.count_tokens,
                modelId=self.config["model_id"],
                input={"converse": converse_input},
            )
            input_tokens = response.get("inputTokens")
            if input_tokens is None:
                raise ProviderTokenCountError("Bedrock count_tokens returned None for inputTokens")
            total_tokens: int = input_tokens

            logger.debug("model_id=<%s>, total_tokens=<%d> | native token count", self.config["model_id"], total_tokens)
            return total_tokens
        except Exception as e:
            if isinstance(e, ClientError) and e.response.get("Error", {}).get("Code") == "AccessDeniedException":
                logger.warning(
                    "model_id=<%s> | bedrock:CountTokens permission denied, falling back to heuristic estimation: %s",
                    model_id,
                    e,
                )
                _SKIP_COUNT_TOKENS_MODELS.add(model_id)
            elif (
                isinstance(e, ClientError)
                and e.response.get("Error", {}).get("Code") == "ValidationException"
                and "doesn't support counting tokens" in str(e)
            ):
                logger.debug(
                    "model_id=<%s> | model does not support CountTokens, caching for future calls,"
                    " falling back to estimation",
                    model_id,
                )
                _SKIP_COUNT_TOKENS_MODELS.add(model_id)
            else:
                logger.debug(
                    "model_id=<%s>, error=<%s> | native token counting failed, falling back to estimation",
                    model_id,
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
        cancel_signal: threading.Event | None = None,
        structured_output_model: type[BaseModel] | None = None,
        **kwargs: Any,
    ) -> AsyncGenerator[StreamEvent, None]:
        """Stream conversation with the Bedrock model.

        This method calls either the Bedrock converse_stream API or the converse API
        based on the streaming parameter in the configuration.

        Args:
            messages: List of message objects to be processed by the model.
            tool_specs: List of tool specifications to make available to the model.
            system_prompt: System prompt to provide context to the model.
            tool_choice: Selection strategy for tool invocation.
            system_prompt_content: System prompt content blocks to provide context to the model.
            cancel_signal: Event that aborts an in-flight streaming request. The caller stops
                receiving events as soon as it is set, and the HTTP response is closed at the next
                chunk boundary. A non-streaming request (``streaming=False``) is not abortable.
            structured_output_model: Output model the call must produce; the request is then sent with the strongest
                structured output mechanism the model supports.
            **kwargs: Additional keyword arguments for future extensibility.

        Yields:
            Model events.

        Raises:
            ContextWindowOverflowException: If the input exceeds the model's context window.
            ModelThrottledException: If the model service is throttling requests.
        """

        def callback(event: StreamEvent | None = None) -> None:
            loop.call_soon_threadsafe(queue.put_nowait, event)
            if event is None:
                return

        loop = asyncio.get_event_loop()
        queue: asyncio.Queue[StreamEvent | None] = asyncio.Queue()

        # Handle backward compatibility: if system_prompt is provided but system_prompt_content is None
        if system_prompt and system_prompt_content is None:
            system_prompt_content = [{"text": system_prompt}]

        thread = asyncio.to_thread(
            self._stream,
            callback,
            messages,
            tool_specs,
            system_prompt_content,
            tool_choice,
            kwargs.get("dynamic_trailing_blocks", 0),
            cancel_signal,
            structured_output_model,
        )
        task = asyncio.create_task(thread)
        cancel_poll = asyncio.ensure_future(_poll_cancel_signal(cancel_signal)) if cancel_signal else None

        try:
            while True:
                event = await _next_stream_event(queue, cancel_poll)
                if event is None:
                    break

                yield event

            if cancel_poll is not None and cancel_poll.done():
                # The worker thread owns the event stream and closes it at its next chunk boundary.
                # Detaching it rather than awaiting keeps a stalled read from delaying the caller.
                task.add_done_callback(_suppress_task_exception)
                return

            await task
        except BaseException:
            task.add_done_callback(_suppress_task_exception)
            raise
        finally:
            if cancel_poll is not None:
                cancel_poll.cancel()

    def _stream(
        self,
        callback: Callable[..., None],
        messages: Messages,
        tool_specs: list[ToolSpec] | None = None,
        system_prompt_content: list[SystemContentBlock] | None = None,
        tool_choice: ToolChoice | None = None,
        dynamic_trailing_blocks: int = 0,
        cancel_signal: threading.Event | None = None,
        structured_output_model: type[BaseModel] | None = None,
    ) -> None:
        """Stream conversation with the Bedrock model.

        This method operates in a separate thread to avoid blocking the async event loop with the call to
        Bedrock's converse_stream.

        Args:
            callback: Function to send events to the main thread.
            messages: List of message objects to be processed by the model.
            tool_specs: List of tool specifications to make available to the model.
            system_prompt_content: System prompt content blocks to provide context to the model.
            tool_choice: Selection strategy for tool invocation.
            dynamic_trailing_blocks: How many trailing blocks of the last user message are rebuilt on every
                call, so the cache point goes ahead of them.
            cancel_signal: Event that stops the transfer at the next chunk boundary.
            structured_output_model: Output model the call must produce; the request is then sent with the
                strongest structured output mechanism the model supports.

        Raises:
            ContextWindowOverflowException: If the input exceeds the model's context window.
            ModelThrottledException: If the model service is throttling requests.
        """
        try:
            logger.debug("formatting request")
            request = self.format_request(
                messages, tool_specs, system_prompt_content, tool_choice, dynamic_trailing_blocks
            )
            model_id = request["modelId"]
            logger.debug("request=<%s>", request)

            logger.debug("invoking model")
            streaming = self.config.get("streaming", True)
            if streaming and self._streaming_tool_use_unsupported_model_id == model_id:
                logger.debug(
                    "model_id=<%s> | streaming tool use previously rejected, using unary converse",
                    model_id,
                )
                streaming = False

            def send(request: dict[str, Any]) -> Any:
                nonlocal streaming
                converse_method = self.client.converse_stream if streaming else self.client.converse
                try:
                    return self._send_request(converse_method, request, structured_output_model)
                except ClientError as error:
                    error_details = error.response.get("Error", {})
                    if not (
                        streaming
                        and error_details.get("Code") == "ValidationException"
                        and _STREAMING_TOOL_USE_UNSUPPORTED_MESSAGE in error_details.get("Message", "")
                    ):
                        raise

                logger.warning(
                    "model_id=<%s> | streaming tool use unsupported, falling back to unary converse",
                    model_id,
                )
                # The rejection itself shows streaming tool use is unsupported, so remember it before the retry.
                self._streaming_tool_use_unsupported_model_id = model_id
                streaming = False
                return self._send_request(self.client.converse, request, structured_output_model)

            try:
                response = send(request)
            except ClientError as error:
                error_details = error.response.get("Error", {})
                if error_details.get(
                    "Code"
                ) != "ValidationException" or _TOOL_RESULT_TURN_VALIDATION_MESSAGE not in error_details.get(
                    "Message", ""
                ):
                    raise

                separated_messages = self._separate_tool_result_turns(request["messages"])
                if separated_messages == request["messages"]:
                    raise

                logger.debug("model_id=<%s> | separating tool result and conversation turns", model_id)
                request = {**request, "messages": separated_messages}
                response = send(request)
                self._tool_result_turn_separation_model_id = model_id

            logger.debug("got response from model")
            if streaming:
                redaction_emitted = False
                saw_guardrail_trace = False
                last_stop_reason: str | None = None
                text_block_open = False
                try:
                    for chunk in response["stream"]:
                        if cancel_signal is not None and cancel_signal.is_set():
                            # Closing from this thread only: botocore's teardown is not safe against a
                            # read in flight, and this thread is the one reading.
                            response["stream"].close()
                            break

                        if "messageStop" in chunk:
                            last_stop_reason = chunk["messageStop"].get("stopReason")

                        # Wait for a metadata chunk before deciding: the guardrail trace arrives there
                        # and is authoritative for BLOCKED vs ANONYMIZED (masking).
                        if not redaction_emitted and "metadata" in chunk:
                            guardrail_data = chunk["metadata"].get("trace", {}).get("guardrail")
                            if guardrail_data is not None:
                                saw_guardrail_trace = True
                            if self._should_redact_guardrail_content(guardrail_data, last_stop_reason):
                                for event in self._generate_redaction_events():
                                    callback(event)
                                redaction_emitted = True

                        text_block_open = _is_text_block_open(chunk, text_block_open)
                        callback(self._tag_reasoning(chunk))
                except ClientError as error:
                    if not _is_content_filter_stream_error(error):
                        raise

                    # Bedrock reports an output content-filter block as a stream error, not a messageStop.
                    # Keep streamed text; drop an unfinished tool use or reasoning block.
                    logger.info(
                        "text_block_open=<%s> | output blocked by content filter, ending stream", text_block_open
                    )
                    if text_block_open:
                        callback({"contentBlockStop": {}})
                    last_stop_reason = "content_filtered"
                    callback({"messageStop": {"stopReason": "content_filtered"}})

                # Safety net: guardrail_intervened but no metadata chunk arrived.
                if not redaction_emitted and not saw_guardrail_trace and last_stop_reason == "guardrail_intervened":
                    for event in self._generate_redaction_events():
                        callback(event)

            else:
                for event in self.convert_non_streaming_to_streaming(response):
                    callback(self._tag_reasoning(event))

                guardrail_data = response.get("trace", {}).get("guardrail")
                if self._should_redact_guardrail_content(guardrail_data, response.get("stopReason")):
                    for event in self._generate_redaction_events():
                        callback(event)

        except ClientError as e:
            error_message = str(e)

            if (
                e.response["Error"]["Code"] == "ThrottlingException"
                or e.response["Error"]["Code"] == "throttlingException"
            ):
                raise ModelThrottledException(error_message) from e

            if any(overflow_message in error_message for overflow_message in BEDROCK_CONTEXT_WINDOW_OVERFLOW_MESSAGES):
                logger.warning("bedrock threw context window overflow error")
                raise ContextWindowOverflowException(e) from e

            region = self.client.meta.region_name

            # Aid in debugging by adding more information
            add_exception_note(e, f"└ Bedrock region: {region}")
            add_exception_note(e, f"└ Model id: {self.config.get('model_id')}")

            if (
                e.response["Error"]["Code"] == "AccessDeniedException"
                and "You don't have access to the model" in error_message
            ):
                add_exception_note(
                    e,
                    "└ For more information see "
                    "https://strandsagents.com/docs/user-guide/concepts/model-providers/amazon-bedrock/#required-iam-permissions",
                )

            if (
                e.response["Error"]["Code"] == "ValidationException"
                and "The provided model identifier is invalid" in error_message
            ):
                add_exception_note(
                    e,
                    "└ For more information see "
                    "https://strandsagents.com/docs/user-guide/concepts/model-providers/amazon-bedrock/#model-identifier-is-invalid",
                )

            if (
                e.response["Error"]["Code"] == "ValidationException"
                and "with on-demand throughput isn’t supported" in error_message
            ):
                add_exception_note(
                    e,
                    "└ For more information see "
                    "https://strandsagents.com/docs/user-guide/concepts/model-providers/amazon-bedrock/#on-demand-throughput-isnt-supported",
                )

            raise e

        finally:
            callback()
            logger.debug("finished streaming response from model")

    def convert_non_streaming_to_streaming(self, response: dict[str, Any], **kwargs: Any) -> Iterable[StreamEvent]:
        """Convert a non-streaming response to the streaming format.

        Args:
            response: The non-streaming response from the Bedrock model.
            **kwargs: Additional keyword arguments for future extensibility.

        Returns:
            An iterable of response events in the streaming format.
        """
        # Yield messageStart event
        yield {"messageStart": {"role": response["output"]["message"]["role"]}}

        # Process content blocks
        for content in cast(list[ContentBlock], response["output"]["message"]["content"]):
            # Yield contentBlockStart event if needed
            if "toolUse" in content:
                yield {
                    "contentBlockStart": {
                        "start": {
                            "toolUse": {
                                "toolUseId": content["toolUse"]["toolUseId"],
                                "name": content["toolUse"]["name"],
                            }
                        },
                    }
                }

                # For tool use, we need to yield the input as a delta
                input_value = json.dumps(content["toolUse"]["input"])

                yield {"contentBlockDelta": {"delta": {"toolUse": {"input": input_value}}}}
            elif "text" in content:
                # Then yield the text as a delta
                yield {
                    "contentBlockDelta": {
                        "delta": {"text": content["text"]},
                    }
                }
            elif "reasoningContent" in content:
                reasoning = content["reasoningContent"]
                if "reasoningText" in reasoning:
                    reasoning_text = reasoning["reasoningText"]
                    if "text" in reasoning_text:
                        yield {"contentBlockDelta": {"delta": {"reasoningContent": {"text": reasoning_text["text"]}}}}
                    if reasoning_text.get("signature"):
                        yield {
                            "contentBlockDelta": {
                                "delta": {"reasoningContent": {"signature": reasoning_text["signature"]}}
                            }
                        }
                if "redactedContent" in reasoning:
                    yield {
                        "contentBlockDelta": {
                            "delta": {"reasoningContent": {"redactedContent": reasoning["redactedContent"]}}
                        }
                    }
            elif "citationsContent" in content:
                # For non-streaming citations, emit text and metadata deltas in sequence
                # to match streaming behavior where they flow naturally
                if "content" in content["citationsContent"]:
                    text_content = "".join([content["text"] for content in content["citationsContent"]["content"]])
                    yield {
                        "contentBlockDelta": {"delta": {"text": text_content}},
                    }

                for citation in content["citationsContent"]["citations"]:
                    # Emit citation metadata, only including fields that are present
                    # Nova grounding may omit title/sourceContent
                    citation_metadata: CitationsDelta = {}
                    if "title" in citation:
                        citation_metadata["title"] = citation["title"]
                    if "location" in citation:
                        citation_metadata["location"] = citation["location"]
                    if "sourceContent" in citation:
                        citation_metadata["sourceContent"] = citation["sourceContent"]
                    if "source" in citation:
                        citation_metadata["source"] = citation["source"]
                    yield {"contentBlockDelta": {"delta": {"citation": citation_metadata}}}

            # Yield contentBlockStop event
            yield {"contentBlockStop": {}}

        # Yield messageStop event
        yield {
            "messageStop": {
                "stopReason": response["stopReason"],
                "additionalModelResponseFields": response.get("additionalModelResponseFields"),
            }
        }

        # Yield metadata event
        if "usage" in response or "metrics" in response or "trace" in response:
            metadata: StreamEvent = {"metadata": {}}
            if "usage" in response:
                metadata["metadata"]["usage"] = response["usage"]
            if "metrics" in response:
                metadata["metadata"]["metrics"] = response["metrics"]
            if "trace" in response:
                metadata["metadata"]["trace"] = response["trace"]
            yield metadata

    def _find_detected_and_blocked_policy(self, input: Any) -> bool:
        """Recursively checks if the assessment contains a detected and blocked guardrail.

        Args:
            input: The assessment to check.

        Returns:
            True if the input contains a detected and blocked guardrail, False otherwise.

        """
        # Check if input is a dictionary
        if isinstance(input, dict):
            # Check if current dictionary has action: BLOCKED and detected: true
            if input.get("action") == "BLOCKED" and input.get("detected") and isinstance(input.get("detected"), bool):
                return True

            # Otherwise, recursively check all values in the dictionary
            return self._find_detected_and_blocked_policy(input.values())

        elif isinstance(input, (list, ValuesView)):
            # Handle case where input is a list or dict_values
            return any(self._find_detected_and_blocked_policy(item) for item in input)
        # Otherwise return False
        return False

    @override
    async def structured_output(
        self,
        output_model: type[T],
        prompt: Messages,
        system_prompt: str | None = None,
        **kwargs: Any,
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
        async for event in streaming.process_stream(response):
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
            raise ValueError("No valid tool use or tool use input was found in the Bedrock response.")

        yield {"output": output_model(**output_response)}

    @staticmethod
    def _get_default_model_with_warning(region_name: str, model_config: BedrockConfig | None = None) -> str:
        """Get the default Bedrock modelId based on region.

        If the region is not **known** to support inference then we show a helpful warning
        that compliments the exception that Bedrock will throw.
        If the customer provided a model_id in their config or they overrode the `DEFAULT_BEDROCK_MODEL_ID`
        then we should not process further.

        Args:
            region_name (str): region for bedrock model
            model_config (Optional[dict[str, Any]]): Model Config that caller passes in on init
        """
        model_config = model_config or {}
        if model_config.get("model_id"):
            return model_config["model_id"]

        if DEFAULT_BEDROCK_MODEL_ID != _DEFAULT_BEDROCK_MODEL_ID.format("us"):
            return DEFAULT_BEDROCK_MODEL_ID

        prefix_inference_map = {"ap": "apac"}  # some inference endpoints can be a bit different than the region prefix

        prefix = "-".join(region_name.split("-")[:-2]).lower()  # handles `us-east-1` or `us-gov-east-1`
        if prefix not in {"us", "eu", "ap", "us-gov"}:
            warnings.warn(
                f"""
            ================== WARNING ==================

                This region {region_name} does not support
                our default inference endpoint: {_DEFAULT_BEDROCK_MODEL_ID.format(prefix)}.
                Update the agent to pass in a 'model_id' like so:
                ```
                Agent(..., model='valid_model_id', ...)
                ````
                Documentation: https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html

            ==================================================
            """,
                stacklevel=2,
            )

        default_model_id = _DEFAULT_BEDROCK_MODEL_ID.format(prefix_inference_map.get(prefix, prefix))
        warnings.warn(
            f"You're using default model '{default_model_id}', which is subject to change. "
            "Specify a model explicitly to pin the model target.",
            stacklevel=2,
        )
        return default_model_id
