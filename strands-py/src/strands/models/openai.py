"""OpenAI model provider.

- Docs: https://platform.openai.com/docs/overview
"""

import base64
import json
import logging
import mimetypes
import re
import warnings
from collections import Counter
from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import asynccontextmanager
from typing import Any, Protocol, TypeVar, cast, get_args

import openai
from openai.types.chat.parsed_chat_completion import ParsedChatCompletion
from pydantic import BaseModel, ValidationError
from typing_extensions import Unpack, override

from ..agent.agent_metadata import AgentMetadata
from ..types.content import ContentBlock, Messages, SystemContentBlock
from ..types.event_loop import Usage
from ..types.exceptions import ContextWindowOverflowException, ModelThrottledException
from ..types.media import DocumentFormat
from ..types.streaming import StreamEvent
from ..types.tools import ToolChoice, ToolResult, ToolSpec, ToolUse
from ._defaults import resolve_config_metadata
from ._model_info import SERVER_SIDE_SUMMARY_OFF, ChatCompletionsTools, ModelInfo, lookup_chat_completions_tools
from ._openai_bedrock import BedrockMantleConfig, resolve_bedrock_client_args
from ._openai_cache import apply_cache_config
from ._openai_errors import classify_openai_error
from ._validation import _has_location_source, _log_skipped_blocks, validate_config_keys
from .model import BaseModelConfig, CacheConfig, Model

logger = logging.getLogger(__name__)

T = TypeVar("T", bound=BaseModel)


class Client(Protocol):
    """Protocol defining the OpenAI-compatible interface for the underlying provider client."""

    @property
    # pragma: no cover
    def chat(self) -> Any:
        """Chat completions interface."""
        ...


# pptx is not a DocumentFormat, but Mantle accepts it and A2A file parts can carry it.
_DOCUMENT_EXTENSIONS = frozenset(get_args(DocumentFormat)) | {"pptx"}


def _format_document_filename(name: str, document_format: str) -> str:
    """Append the format as an extension unless the name already has a document extension.

    OpenAI-compatible endpoints such as Bedrock Mantle reject a ``filename`` without one. A name with any extension
    is also kept when ``document_format`` is not a known document format (e.g. an A2A fallback like ``x-python``).
    """
    _, dot, ext = name.rpartition(".")
    if dot and ext and (ext.lower() in _DOCUMENT_EXTENSIONS or document_format not in _DOCUMENT_EXTENSIONS):
        return name
    return f"{name}.{document_format}"


# The OpenAI API and Bedrock Mantle, where the tool limits in the shared model info were measured.
_TOOL_LIMITS_HOST = re.compile(r"api\.openai\.com|bedrock-mantle\.[a-z0-9-]+\.api\.aws")


def _has_openai_tool_limits(client: Any) -> bool:
    """Whether the client targets an endpoint the shared tool limits were measured on."""
    host = getattr(getattr(client, "base_url", None), "host", None)
    return isinstance(host, str) and _TOOL_LIMITS_HOST.fullmatch(host.lower()) is not None


def _apply_chat_completions_tools(client: Any, request: dict[str, Any]) -> ChatCompletionsTools | None:
    """Turn reasoning off in a request with tools when the model accepts them only that way and none is asked for.

    Returns:
        The limit OpenAI's Chat Completions API puts on the request's tools, None when it has none or the client
        targets an endpoint the limits were not measured on.
    """
    if not request.get("tools") or not _has_openai_tool_limits(client):
        return None
    model_id = request["model"]
    limit = lookup_chat_completions_tools(model_id)
    if limit == "reasoningOff" and request.get("reasoning_effort") is None:
        # Caller depth varies, so stacklevel=1 pins dedup to this line (once per model id).
        warnings.warn(
            f"model_id=<{model_id}> | this model accepts tools on the Chat Completions API only with reasoning"
            " off, sending reasoning_effort='none'; use OpenAIResponsesModel to keep reasoning",
            stacklevel=1,
        )
        request["reasoning_effort"] = "none"
    return limit


_JSON_WHITESPACE = " \t\n\r"


def _repeated_json_document(content: str) -> tuple[str, int] | None:
    """Return the first document and the count if content is one JSON document repeated, else None.

    Chat Completions occasionally returns the structured output repeated.
    """
    decoder = json.JSONDecoder()
    documents: list[Any] = []
    first = ""
    remaining = content.strip(_JSON_WHITESPACE)
    while remaining:
        try:
            document, end = decoder.raw_decode(remaining)
        except (ValueError, RecursionError):  # JSONDecodeError is a ValueError
            return None
        first = first or remaining[:end]
        documents.append(document)
        remaining = remaining[end:].lstrip(_JSON_WHITESPACE)

    try:
        repeated = len(documents) > 1 and all(document == documents[0] for document in documents)
    except RecursionError:
        return None
    return (first, len(documents)) if repeated else None


def _load_json_allowing_repeats(content: str) -> tuple[Any, int]:
    """Return json.loads(content) and 1, or one copy and the count if content is one document repeated.

    Raises the original JSONDecodeError otherwise.
    """
    try:
        return json.loads(content), 1
    except json.JSONDecodeError:
        repeated = _repeated_json_document(content)
        if repeated is None:
            raise
        document, document_count = repeated
        return json.loads(document), document_count


def _parse_repeated_json(output_model: type[T], error: ValidationError) -> T:
    """Parse the content behind a top-level ``json_invalid`` error if it is one document repeated.

    Raises the original error for anything else.
    """
    errors = error.errors()
    content = errors[0].get("input") if len(errors) == 1 else None
    if not isinstance(content, str) or errors[0]["type"] != "json_invalid" or errors[0]["loc"] != ():
        raise error
    repeated = _repeated_json_document(content)
    if repeated is None:
        raise error
    document, document_count = repeated
    parsed = output_model.model_validate_json(document)
    logger.warning("document_count=<%d> | OpenAI returned the structured output repeated", document_count)
    return parsed


def _with_responses_hint(error: openai.BadRequestError, model_id: str) -> openai.BadRequestError:
    """Add the way out to OpenAI's rejection of tools for a model that accepts none on Chat Completions."""
    return openai.BadRequestError(
        f"{error.message} {model_id} does not accept tools on the Chat Completions API with any reasoning_effort."
        " Use OpenAIResponsesModel instead.",
        response=error.response,
        body=error.body,
    )


class OpenAIModel(Model):
    """OpenAI model provider implementation."""

    client: Client

    class OpenAIConfig(BaseModelConfig, total=False):
        """Configuration options for OpenAI models.

        Attributes:
            model_id: Model ID (e.g., "gpt-4o").
                For a complete list of supported models, see https://platform.openai.com/docs/models.
            params: Model parameters (e.g., max_tokens).
                For a complete list of supported parameters, see
                https://platform.openai.com/docs/api-reference/chat/create.
                A streaming request sends ``stream_options={"include_usage": True}`` unless ``params`` sets it.
                A key set to ``None`` is left out of the request, such as ``stream_options=None`` for
                compatible endpoints that reject the field; a ``None`` ``model``, ``messages``, ``stream``,
                ``tools`` or ``tool_choice`` keeps the SDK's value. Without ``include_usage``, the endpoint may
                not report usage.
            stream: Whether to use OpenAI chat completion streaming. Defaults to True.
            cache_config: Prompt-caching configuration. OpenAI routes cache reads on
                ``cache_key`` (mapped to ``prompt_cache_key``) and honors ``ttl`` only when it names
                an OpenAI retention value; other fields have no effect. An explicit
                ``prompt_cache_key``/``prompt_cache_retention`` in ``params`` takes precedence.
        """

        model_id: str
        params: dict[str, Any] | None
        stream: bool
        cache_config: CacheConfig | None

    def __init__(
        self,
        client: Client | None = None,
        client_args: dict[str, Any] | None = None,
        bedrock_mantle_config: BedrockMantleConfig | None = None,
        **model_config: Unpack[OpenAIConfig],
    ) -> None:
        """Initialize provider instance.

        Args:
            client: Pre-configured OpenAI-compatible client to reuse across requests.
                When provided, this client will be reused for all requests and will NOT be closed
                by the model. The caller is responsible for managing the client lifecycle.
                This is useful for:
                - Injecting custom client wrappers (e.g., GuardrailsAsyncOpenAI)
                - Reusing connection pools within a single event loop/worker
                - Centralizing observability, retries, and networking policy
                - Pointing to custom model gateways
                Note: The client should not be shared across different asyncio event loops.
            client_args: Arguments for the OpenAI client (legacy approach).
                For a complete list of supported arguments, see https://pypi.org/project/openai/.
                May be combined with ``bedrock_mantle_config``; when both are set,
                ``bedrock_mantle_config`` derives ``base_url`` and ``api_key`` (which must not
                appear in ``client_args``).
            bedrock_mantle_config: Route requests through one of Amazon Bedrock's
                OpenAI-compatible endpoints, ``bedrock-mantle`` (the default) or
                ``bedrock-runtime`` via the config's ``endpoint`` key. See
                :class:`BedrockMantleConfig` for accepted keys. When set, a fresh bearer
                token is minted on every request. Cannot be combined with a pre-built
                ``client``.
            **model_config: Configuration options for the OpenAI model.

        Raises:
            ValueError: If ``client`` is combined with ``client_args`` or ``bedrock_mantle_config``.
        """
        validate_config_keys(model_config, self.OpenAIConfig)
        self.config = dict(model_config)

        # client_args + bedrock_mantle_config is allowed; the config derives base_url / api_key.
        client_args_provided = client_args is not None and len(client_args) > 0
        if client is not None and client_args_provided:
            raise ValueError("Only one of 'client' or 'client_args' should be provided, not both.")
        if bedrock_mantle_config is not None and client is not None:
            raise ValueError("'bedrock_mantle_config' cannot be combined with a pre-built 'client'.")
        if bedrock_mantle_config is not None and client_args:
            conflicting = [k for k in ("api_key", "base_url") if k in client_args]
            if conflicting:
                raise ValueError(
                    f"client_args must not contain {conflicting} when bedrock_mantle_config is set; "
                    "these are derived from the Mantle config automatically."
                )

        self._custom_client = client
        self.client_args = client_args or {}
        self._bedrock_mantle_config = bedrock_mantle_config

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

    @override
    def update_config(self, **model_config: Unpack[OpenAIConfig]) -> None:  # type: ignore[override]
        """Update the OpenAI model configuration with the provided arguments.

        Args:
            **model_config: Configuration overrides.
        """
        validate_config_keys(model_config, self.OpenAIConfig)
        self.config.update(model_config)

    @override
    def get_config(self) -> OpenAIConfig:
        """Get the OpenAI model configuration.

        Returns:
            The OpenAI model configuration.
        """
        return cast(
            OpenAIModel.OpenAIConfig, resolve_config_metadata(self.config, str(self.config.get("model_id", "")))
        )

    @property
    @override
    def model_info(self) -> ModelInfo:
        """Reports server-side summary as off, which a ``model_info`` override still wins over.

        The Chat Completions API has no server-side summary, including for Claude models served through it.
        """
        return ModelInfo.merge(super().model_info, SERVER_SIDE_SUMMARY_OFF, self.get_config().get("model_info"))

    @classmethod
    def format_request_message_content(cls, content: ContentBlock, **kwargs: Any) -> dict[str, Any]:
        """Format an OpenAI compatible content block.

        Args:
            content: Message content.
            **kwargs: Additional keyword arguments for future extensibility.

        Returns:
            OpenAI compatible content block.

        Raises:
            TypeError: If the content block type cannot be converted to an OpenAI-compatible format.
        """
        if "document" in content:
            mime_type = mimetypes.types_map.get(f".{content['document']['format']}", "application/octet-stream")
            file_data = base64.b64encode(content["document"]["source"]["bytes"]).decode("utf-8")
            return {
                "file": {
                    "file_data": f"data:{mime_type};base64,{file_data}",
                    "filename": _format_document_filename(content["document"]["name"], content["document"]["format"]),
                },
                "type": "file",
            }

        if "image" in content:
            mime_type = mimetypes.types_map.get(f".{content['image']['format']}", "application/octet-stream")
            image_data = base64.b64encode(content["image"]["source"]["bytes"]).decode("utf-8")

            return {
                "image_url": {
                    "detail": content["image"].get("detail") or "auto",
                    "format": mime_type,
                    "url": f"data:{mime_type};base64,{image_data}",
                },
                "type": "image_url",
            }

        if "text" in content:
            return {"text": content["text"], "type": "text"}

        raise TypeError(f"content_type=<{next(iter(content))}> | unsupported type")

    @classmethod
    def format_request_message_tool_call(cls, tool_use: ToolUse, **kwargs: Any) -> dict[str, Any]:
        """Format an OpenAI compatible tool call.

        Args:
            tool_use: Tool use requested by the model.
            **kwargs: Additional keyword arguments for future extensibility.

        Returns:
            OpenAI compatible tool call.
        """
        return {
            "function": {
                "arguments": json.dumps(tool_use["input"], ensure_ascii=False),
                "name": tool_use["name"],
            },
            "id": tool_use["toolUseId"],
            "type": "function",
        }

    @classmethod
    def format_request_tool_message(cls, tool_result: ToolResult, **kwargs: Any) -> dict[str, Any]:
        """Format an OpenAI compatible tool message.

        Args:
            tool_result: Tool result collected from a tool execution.
            **kwargs: Additional keyword arguments for future extensibility.

        Returns:
            OpenAI compatible tool message.
        """
        contents = cast(
            list[ContentBlock],
            [
                {"text": json.dumps(content["json"], ensure_ascii=False)} if "json" in content else content
                for content in tool_result["content"]
            ],
        )

        # Merge adjacent text blocks while preserving the order of non-text
        # (image/document) content.  When all content is text, join into a
        # single string for broad compatibility with OpenAI-compatible
        # endpoints (e.g., Kimi K2.5, vLLM, Ollama).
        # See https://github.com/strands-agents/harness-sdk/issues/1696
        merged: list[dict[str, Any]] = []
        has_non_text = False
        for content_block in contents:
            if "text" in content_block:
                # Merge with the previous entry if it is also text (adjacent)
                if merged and merged[-1].get("type") == "text":
                    merged[-1]["text"] += "\n" + content_block["text"]
                else:
                    merged.append({"type": "text", "text": content_block["text"]})
            elif "image" in content_block or "document" in content_block:
                has_non_text = True
                merged.append(cls.format_request_message_content(content_block))

        content: str | list[dict[str, Any]]
        if has_non_text:
            # Keep array format when images/documents are present so that
            # _split_tool_message_media can extract them into a user message.
            content = merged
        else:
            # All text — the loop already merged adjacent blocks with "\n",
            # so extract the single resulting entry.
            content = merged[0]["text"] if merged else ""

        return {
            "role": "tool",
            "tool_call_id": tool_result["toolUseId"],
            "content": content,
        }

    @staticmethod
    def _belongs_in_user_message(item: dict[str, Any]) -> bool:
        """Whether a tool-message part has to travel in a user message.

        Images always do: the Chat Completions tool role takes text only. A document does
        only when that API can accept it there, which is a PDF; other document types stay
        in the tool message, where LiteLLM turns them into a native tool-result document.
        Moving those would not make an OpenAI request valid and would break that path.
        """
        if item.get("type") == "image_url":
            return True
        if item.get("type") != "file":
            return False
        file_data = item.get("file", {}).get("file_data", "")
        return isinstance(file_data, str) and file_data.startswith("data:application/pdf")

    @classmethod
    def _split_tool_message_media(cls, tool_message: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any] | None]:
        """Split a tool message into a text-only tool message and an optional user message with media.

        The Chat Completions tool role accepts text only, so images and documents have to
        travel in the user role. This method extracts both and returns them separately, in
        the order they appeared.

        Args:
            tool_message: A formatted tool message that may contain images or documents.

        Returns:
            A tuple of (tool_message_without_media, user_message_with_media_or_None).
        """
        if tool_message.get("role") != "tool":
            return tool_message, None

        content = tool_message.get("content", [])
        if not isinstance(content, list):
            return tool_message, None

        # Separate media and text content
        text_content = []
        media_content = []

        for item in content:
            if isinstance(item, dict) and cls._belongs_in_user_message(item):
                media_content.append(item)
            else:
                text_content.append(item)

        # If no media found, return original message
        if not media_content:
            return tool_message, None

        # Let the user know that we are modifying the messages for OpenAI compatibility
        logger.warning(
            "tool_call_id=<%s> | Moving %s from tool message to a new user message for OpenAI compatibility",
            tool_message["tool_call_id"],
            " and ".join(sorted({"document" if item.get("type") == "file" else "image" for item in media_content})),
        )

        # Append a message to the text content to inform the model about the upcoming media
        if any(item.get("type") == "image_url" for item in media_content):
            text_content.append(
                {
                    "type": "text",
                    "text": (
                        "Tool successfully returned an image. The image is being provided in the following"
                        " user message."
                    ),
                }
            )
        if any(item.get("type") == "file" for item in media_content):
            text_content.append(
                {
                    "type": "text",
                    "text": (
                        "Tool successfully returned a document. The document is being provided in the following"
                        " user message."
                    ),
                }
            )

        # Create the clean tool message with the updated text content
        tool_message_clean = {
            "role": "tool",
            "tool_call_id": tool_message["tool_call_id"],
            "content": text_content,
        }

        # Create user message with only the media
        user_message_with_media = {"role": "user", "content": media_content}

        return tool_message_clean, user_message_with_media

    @classmethod
    def _format_request_tool_choice(cls, tool_choice: ToolChoice | None) -> dict[str, Any]:
        """Format a tool choice for OpenAI compatibility.

        Args:
            tool_choice: Tool choice configuration in Bedrock format.

        Returns:
            OpenAI compatible tool choice format.
        """
        if not tool_choice:
            return {}

        match tool_choice:
            case {"auto": _}:
                return {"tool_choice": "auto"}  # OpenAI SDK doesn't define constants for these values
            case {"any": _}:
                return {"tool_choice": "required"}
            case {"tool": {"name": tool_name}}:
                return {"tool_choice": {"type": "function", "function": {"name": tool_name}}}
            case _:
                # This should not happen with proper typing, but handle gracefully
                return {"tool_choice": "auto"}

    @classmethod
    def _format_system_messages(
        cls,
        system_prompt: str | None = None,
        *,
        system_prompt_content: list[SystemContentBlock] | None = None,
        **kwargs: Any,
    ) -> list[dict[str, Any]]:
        """Format system messages for OpenAI-compatible providers.

        Args:
            system_prompt: System prompt to provide context to the model.
            system_prompt_content: System prompt content blocks to provide context to the model.
            **kwargs: Additional keyword arguments for future extensibility.

        Returns:
            List of formatted system messages.
        """
        # Handle backward compatibility: if system_prompt is provided but system_prompt_content is None
        if system_prompt and system_prompt_content is None:
            system_prompt_content = [{"text": system_prompt}]

        # TODO: Handle caching blocks https://github.com/strands-agents/harness-sdk/issues/1140
        return [
            {"role": "system", "content": content["text"]}
            for content in system_prompt_content or []
            if "text" in content
        ]

    @classmethod
    def _format_regular_messages(cls, messages: Messages, **kwargs: Any) -> list[dict[str, Any]]:
        """Format regular messages for OpenAI-compatible providers.

        Args:
            messages: List of message objects to be processed by the model.
            **kwargs: Additional keyword arguments for future extensibility.

        Returns:
            List of formatted messages.
        """
        formatted_messages = []
        skipped: Counter[str] = Counter()
        # gpt-oss performs noticeably worse after a tool call when its own reasoning
        # is removed from the assistant turn. Bedrock accepts the reasoning back as
        # ``reasoning_content`` on the assistant message that carries tool_calls.
        model_id = str(kwargs.get("model_id") or "").lower()
        preserve_gpt_oss_reasoning = "gpt-oss" in model_id

        for message in messages:
            contents = message["content"]
            reasoning_texts: list[str] = []

            # Filter out content blocks that shouldn't be formatted
            filtered_contents = []
            for content in contents:
                if "reasoningContent" in content:
                    reasoning = content["reasoningContent"]
                    reasoning_text = reasoning.get("text")
                    if reasoning_text is None:
                        reasoning_text = (reasoning.get("reasoningText") or {}).get("text")
                    if (
                        preserve_gpt_oss_reasoning
                        and message.get("role") == "assistant"
                        and isinstance(reasoning_text, str)
                    ):
                        reasoning_texts.append(reasoning_text)
                    else:
                        skipped[
                            "reasoningContent is not supported in multi-turn conversations with the "
                            "Chat Completions API"
                        ] += 1
                    continue
                if "toolResult" in content or "toolUse" in content:
                    continue
                if _has_location_source(content):
                    skipped["Location sources are not supported by OpenAI | skipping content block"] += 1
                    continue
                if "cachePoint" in content:
                    skipped["cachePoint content block is not supported by OpenAI | skipping"] += 1
                    continue
                filtered_contents.append(content)

            formatted_contents = [cls.format_request_message_content(content) for content in filtered_contents]
            formatted_tool_calls = [
                cls.format_request_message_tool_call(content["toolUse"]) for content in contents if "toolUse" in content
            ]
            formatted_tool_messages = [
                cls.format_request_tool_message(content["toolResult"])
                for content in contents
                if "toolResult" in content
            ]

            # Process tool messages to extract images into separate user messages
            # OpenAI API requires images to be in user role messages only
            # All tool messages must be grouped together before any user messages with images
            user_messages_with_images = []
            for tool_msg in formatted_tool_messages:
                tool_msg_clean, user_msg_with_images = cls._split_tool_message_media(tool_msg)
                formatted_messages.append(tool_msg_clean)
                if user_msg_with_images:
                    user_messages_with_images.append(user_msg_with_images)
            formatted_messages.extend(user_messages_with_images)

            # Tool results must immediately follow tool calls, before any injected user text.
            formatted_message = {
                "role": message["role"],
                **({"content": formatted_contents} if formatted_contents else {}),
                **({"tool_calls": formatted_tool_calls} if formatted_tool_calls else {}),
                **(
                    {"reasoning_content": "".join(reasoning_texts)}
                    if preserve_gpt_oss_reasoning and formatted_tool_calls and reasoning_texts
                    else {}
                ),
            }
            formatted_messages.append(formatted_message)

        _log_skipped_blocks(logger, skipped)
        return formatted_messages

    @classmethod
    def format_request_messages(
        cls,
        messages: Messages,
        system_prompt: str | None = None,
        *,
        system_prompt_content: list[SystemContentBlock] | None = None,
        **kwargs: Any,
    ) -> list[dict[str, Any]]:
        """Format an OpenAI compatible messages array.

        Args:
            messages: List of message objects to be processed by the model.
            system_prompt: System prompt to provide context to the model.
            system_prompt_content: System prompt content blocks to provide context to the model.
            **kwargs: Additional keyword arguments for future extensibility.

        Returns:
            An OpenAI compatible messages array.
        """
        formatted_messages = cls._format_system_messages(system_prompt, system_prompt_content=system_prompt_content)
        formatted_messages.extend(cls._format_regular_messages(messages, **kwargs))

        return [message for message in formatted_messages if "content" in message or "tool_calls" in message]

    def format_request(
        self,
        messages: Messages,
        tool_specs: list[ToolSpec] | None = None,
        system_prompt: str | None = None,
        tool_choice: ToolChoice | None = None,
        *,
        system_prompt_content: list[SystemContentBlock] | None = None,
        agent_metadata: AgentMetadata | None = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        """Format an OpenAI compatible chat streaming request.

        Args:
            messages: List of message objects to be processed by the model.
            tool_specs: List of tool specifications to make available to the model.
            system_prompt: System prompt to provide context to the model.
            tool_choice: Selection strategy for tool invocation.
            system_prompt_content: System prompt content blocks to provide context to the model.
            agent_metadata: Invoking agent's metadata.
            **kwargs: Additional keyword arguments for future extensibility.

        Returns:
            An OpenAI compatible chat streaming request.

        Raises:
            TypeError: If a message contains a content block type that cannot be converted to an OpenAI-compatible
                format.
        """
        params = dict(cast(dict[str, Any], self.config.get("params") or {}))
        # None cannot remove a field the SDK sets itself; it keeps the SDK's value.
        for key in ("model", "messages", "stream", "tools", "tool_choice"):
            if key in params and params[key] is None:
                del params[key]
        stream = bool(self.config.get("stream", params.pop("stream", True)))
        stream_options = params.pop("stream_options", {"include_usage": True})

        request = {
            "messages": self.format_request_messages(
                messages,
                system_prompt,
                system_prompt_content=system_prompt_content,
                model_id=self.config["model_id"],
            ),
            "model": self.config["model_id"],
            "stream": stream,
            "tools": [
                {
                    "type": "function",
                    "function": {
                        "name": tool_spec["name"],
                        "description": tool_spec["description"],
                        "parameters": tool_spec["inputSchema"]["json"],
                    },
                }
                for tool_spec in tool_specs or []
            ],
            **(self._format_request_tool_choice(tool_choice)),
            **params,
        }

        if stream:
            request["stream_options"] = stream_options

        apply_cache_config(request, self._routing_cache_config(), agent_metadata)

        # A None left by params omits the field, for endpoints that reject it (such as stream_options).
        return {key: value for key, value in request.items() if value is not None}

    def _routing_cache_config(self) -> CacheConfig | None:
        """The cache config the OpenAI routing fields are built from.

        A subclass that applies some fields itself returns a narrower config, so they are neither mapped onto
        OpenAI's fields nor reported as having no effect.
        """
        return cast(CacheConfig | None, self.config.get("cache_config"))

    def format_chunk(self, event: dict[str, Any], **kwargs: Any) -> StreamEvent:
        """Format an OpenAI response event into a standardized message chunk.

        Args:
            event: A response event from the OpenAI compatible model.
            **kwargs: Additional keyword arguments for future extensibility.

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
                    return {
                        "contentBlockStart": {
                            "start": {
                                "toolUse": {
                                    "name": event["data"].function.name,
                                    "toolUseId": event["data"].id,
                                }
                            }
                        }
                    }

                return {"contentBlockStart": {"start": {}}}

            case "content_delta":
                if event["data_type"] == "tool":
                    return {
                        "contentBlockDelta": {"delta": {"toolUse": {"input": event["data"].function.arguments or ""}}}
                    }

                if event["data_type"] == "reasoning_content":
                    return {"contentBlockDelta": {"delta": {"reasoningContent": {"text": event["data"]}}}}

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
                usage_data: Usage = {
                    "inputTokens": event["data"].prompt_tokens,
                    "outputTokens": event["data"].completion_tokens,
                    "totalTokens": event["data"].total_tokens,
                }

                if tokens_details := getattr(event["data"], "prompt_tokens_details", None):
                    cached = getattr(tokens_details, "cached_tokens", None)
                    if isinstance(cached, int):
                        usage_data["cacheReadInputTokens"] = cached

                    # Reported first-party from GPT-5.6, where cache writes are billed at 1.25x the
                    # uncached input rate. Dropping it leaves cacheWriteInputTokens structurally absent,
                    # so the write premium is invisible to any cost consumer.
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
                raise RuntimeError(f"chunk_type=<{event['chunk_type']} | unknown type")

    def _format_non_streaming_response(self, response: Any) -> list[StreamEvent]:
        """Convert a non-streaming OpenAI chat completion into Strands stream events."""
        chunks = [self.format_chunk({"chunk_type": "message_start"})]
        choices = getattr(response, "choices", None) or []
        choice = choices[0] if choices else None
        message = getattr(choice, "message", None)

        reasoning_content = getattr(message, "reasoning_content", None) or getattr(message, "reasoning", None)
        if reasoning_content:
            chunks.append(self.format_chunk({"chunk_type": "content_start", "data_type": "reasoning_content"}))
            chunks.append(
                self.format_chunk(
                    {"chunk_type": "content_delta", "data_type": "reasoning_content", "data": reasoning_content}
                )
            )
            chunks.append(self.format_chunk({"chunk_type": "content_stop", "data_type": "reasoning_content"}))

        if content := getattr(message, "content", None):
            chunks.append(self.format_chunk({"chunk_type": "content_start", "data_type": "text"}))
            chunks.append(self.format_chunk({"chunk_type": "content_delta", "data_type": "text", "data": content}))
            chunks.append(self.format_chunk({"chunk_type": "content_stop", "data_type": "text"}))

        for tool_call in getattr(message, "tool_calls", None) or []:
            chunks.append(self.format_chunk({"chunk_type": "content_start", "data_type": "tool", "data": tool_call}))
            chunks.append(self.format_chunk({"chunk_type": "content_delta", "data_type": "tool", "data": tool_call}))
            chunks.append(self.format_chunk({"chunk_type": "content_stop", "data_type": "tool"}))

        chunks.append(
            self.format_chunk(
                {"chunk_type": "message_stop", "data": getattr(choice, "finish_reason", None) or "end_turn"}
            )
        )

        if usage := getattr(response, "usage", None):
            chunks.append(self.format_chunk({"chunk_type": "metadata", "data": usage}))

        return chunks

    @asynccontextmanager
    async def _get_client(self) -> AsyncIterator[Any]:
        """Get an OpenAI client for making requests.

        This context manager handles client lifecycle management:
        - If an injected client was provided during initialization, it yields that client
          without closing it (caller manages lifecycle).
        - Otherwise, creates a new AsyncOpenAI client from client_args and automatically
          closes it when the context exits.

        Note: We create a new client per request to avoid connection sharing in the underlying
        httpx client, as the asyncio event loop does not allow connections to be shared.
        For more details, see https://github.com/encode/httpx/discussions/2959.

        Yields:
            Client: An OpenAI-compatible client instance.
        """
        if self._custom_client is not None:
            # Use the injected client (caller manages lifecycle)
            yield self._custom_client
        else:
            # We initialize an OpenAI context on every request so as to avoid connection sharing in the underlying
            # httpx client. The asyncio event loop does not allow connections to be shared. For more details, please
            # refer to https://github.com/encode/httpx/discussions/2959.
            async with openai.AsyncOpenAI(**self._resolve_client_args()) as client:
                yield client

    @override
    async def stream(
        self,
        messages: Messages,
        tool_specs: list[ToolSpec] | None = None,
        system_prompt: str | None = None,
        *,
        tool_choice: ToolChoice | None = None,
        agent_metadata: AgentMetadata | None = None,
        **kwargs: Any,
    ) -> AsyncGenerator[StreamEvent, None]:
        """Stream conversation with the OpenAI model.

        Args:
            messages: List of message objects to be processed by the model.
            tool_specs: List of tool specifications to make available to the model.
            system_prompt: System prompt to provide context to the model.
            tool_choice: Selection strategy for tool invocation.
            agent_metadata: Invoking agent's identity, used to derive a prompt-cache routing key.
            **kwargs: Additional keyword arguments for future extensibility.

        Yields:
            Formatted message chunks from the model.

        Raises:
            ContextWindowOverflowException: If the input exceeds the model's context window.
            ModelThrottledException: If the request is throttled by OpenAI (rate limits).
        """
        logger.debug("formatting request")
        request = self.format_request(messages, tool_specs, system_prompt, tool_choice, agent_metadata=agent_metadata)
        logger.debug("formatted request=<%s>", request)

        logger.debug("invoking model")

        # We initialize an OpenAI context on every request so as to avoid connection sharing in the underlying httpx
        # client. The asyncio event loop does not allow connections to be shared. For more details, please refer to
        # https://github.com/encode/httpx/discussions/2959.
        async with self._get_client() as client:
            tool_limit = _apply_chat_completions_tools(client, request)
            try:
                response = await client.chat.completions.create(**request)

                if not request["stream"]:
                    for chunk in self._format_non_streaming_response(response):
                        yield chunk
                    return

                logger.debug("got response from model")
                yield self.format_chunk({"chunk_type": "message_start"})
                tool_calls: dict[int, list[Any]] = {}
                data_type: str | None = None
                finish_reason = None  # Store finish_reason for later use
                event = None  # Initialize for scope safety

                # Chat Completions interleaves fragments from parallel tool calls, distinguished only by index,
                # while the event loop accumulates tool use deltas into a single slot. So only the first index
                # streams its fragments inline; any other is buffered and replayed grouped once the turn ends.
                inline_tool_index: int | None = None
                inline_tool_blocked = False
                # Text and reasoning held back while a tool block is open, flushed after that block closes.
                deferred_content: list[tuple[str, str]] = []

                async for event in response:
                    # Defensive: skip events with empty or missing choices
                    if not getattr(event, "choices", None):
                        continue
                    choice = event.choices[0]

                    reasoning_content = getattr(choice.delta, "reasoning_content", None)
                    if not isinstance(reasoning_content, str) or not reasoning_content:
                        reasoning_content = getattr(choice.delta, "reasoning", None)

                    if isinstance(reasoning_content, str) and reasoning_content:
                        chunks, data_type = self._stream_text_content(
                            "reasoning_content", reasoning_content, data_type, deferred_content
                        )
                        for chunk in chunks:
                            yield chunk

                    if choice.delta.content:
                        chunks, data_type = self._stream_text_content(
                            "text", choice.delta.content, data_type, deferred_content
                        )
                        for chunk in chunks:
                            yield chunk

                    for tool_call in choice.delta.tool_calls or []:
                        opens_tool_call = tool_call.index not in tool_calls
                        tool_calls.setdefault(tool_call.index, []).append(tool_call)

                        chunks, data_type, inline_tool_index, inline_tool_blocked = self._stream_tool_fragment(
                            tool_call, opens_tool_call, data_type, inline_tool_index, inline_tool_blocked
                        )
                        for chunk in chunks:
                            yield chunk

                    if choice.finish_reason:
                        finish_reason = choice.finish_reason  # Store for use outside loop
                        break

                if data_type:
                    yield self.format_chunk({"chunk_type": "content_stop", "data_type": data_type})
                    data_type = None

                for chunk in self._stream_deferred_content(deferred_content):
                    yield chunk

                for tool_index, tool_deltas in tool_calls.items():
                    if tool_index == inline_tool_index:
                        continue  # Already streamed inline.

                    yield self.format_chunk(
                        {"chunk_type": "content_start", "data_type": "tool", "data": tool_deltas[0]}
                    )

                    for tool_delta in tool_deltas:
                        yield self.format_chunk(
                            {"chunk_type": "content_delta", "data_type": "tool", "data": tool_delta}
                        )

                    yield self.format_chunk({"chunk_type": "content_stop", "data_type": "tool"})

                yield self.format_chunk({"chunk_type": "message_stop", "data": finish_reason or "end_turn"})

                # Skip remaining events as we don't have use for anything except the final usage payload
                async for event in response:
                    _ = event

                if event and hasattr(event, "usage") and event.usage:
                    yield self.format_chunk({"chunk_type": "metadata", "data": event.usage})
            except openai.APIError as error:
                error_kind = classify_openai_error(error)
                if error_kind == "throttling":
                    logger.warning("OpenAI threw rate limit error")
                    raise ModelThrottledException(str(error)) from error
                if error_kind == "context_overflow":
                    logger.warning("OpenAI threw context window overflow error")
                    raise ContextWindowOverflowException(str(error)) from error
                # OpenAI names this param in both of its rejections: tools with reasoning, and "none" unsupported.
                if (
                    tool_limit == "unsupported"
                    and isinstance(error, openai.BadRequestError)
                    and error.param == "reasoning_effort"
                ):
                    raise _with_responses_hint(error, request["model"]) from error
                raise
        logger.debug("finished streaming response from model")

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
        chunks = []
        if data_type != prev_data_type:
            if prev_data_type is not None:
                chunks.append(self.format_chunk({"chunk_type": "content_stop", "data_type": prev_data_type}))
            chunks.append(self.format_chunk({"chunk_type": "content_start", "data_type": data_type}))

        return chunks, data_type

    def _stream_text_content(
        self, data_type: str, content: str, prev_data_type: str | None, deferred: list[tuple[str, str]]
    ) -> tuple[list[StreamEvent], str | None]:
        """Handle a text or reasoning delta, holding it back while a tool block is open.

        Args:
            data_type: The content data type, either "text" or "reasoning_content".
            content: The streamed content.
            prev_data_type: The currently open content data type.
            deferred: Collector for content that cannot be emitted until the open tool block closes.

        Returns:
            Tuple containing:
            - Events for this delta, empty when the content is deferred.
            - The open content data type.
        """
        if prev_data_type == "tool":
            deferred.append((data_type, content))
            return [], prev_data_type

        chunks, data_type = self._stream_switch_content(data_type, prev_data_type)
        chunks.append(self.format_chunk({"chunk_type": "content_delta", "data_type": data_type, "data": content}))

        return chunks, data_type

    def _stream_deferred_content(self, deferred: list[tuple[str, str]]) -> list[StreamEvent]:
        """Build the events for content that was held back while a tool block was open.

        Args:
            deferred: Text and reasoning collected while a tool block was open.

        Returns:
            Events for the deferred content, empty when nothing was held back.
        """
        chunks: list[StreamEvent] = []
        data_type: str | None = None

        for content_type, content in deferred:
            switch_chunks, data_type = self._stream_switch_content(content_type, data_type)
            chunks.extend(switch_chunks)
            chunks.append(self.format_chunk({"chunk_type": "content_delta", "data_type": data_type, "data": content}))

        if data_type:
            chunks.append(self.format_chunk({"chunk_type": "content_stop", "data_type": data_type}))

        return chunks

    def _stream_tool_fragment(
        self,
        tool_call: Any,
        opens_tool_call: bool,
        prev_data_type: str | None,
        inline_index: int | None,
        blocked: bool,
    ) -> tuple[list[StreamEvent], str | None, int | None, bool]:
        """Handle one streamed tool call fragment.

        Args:
            tool_call: The streamed fragment.
            opens_tool_call: Whether this is the first fragment for its index.
            prev_data_type: The currently open content data type.
            inline_index: Index of the tool call already streaming inline, if any.
            blocked: Whether inline streaming is off for the rest of the turn.

        Returns:
            Tuple containing:
            - Events for this fragment, empty when it is buffered for the grouped replay.
            - The open content data type.
            - Index of the tool call streaming inline.
            - Whether inline streaming is off for the rest of the turn.
        """
        chunks: list[StreamEvent] = []

        if opens_tool_call and inline_index is None and not blocked:
            function = getattr(tool_call, "function", None)
            if not tool_call.id or not getattr(function, "name", None):
                # The opening fragment carries no tool identity, so no block can be started for it.
                return chunks, prev_data_type, inline_index, True

            if prev_data_type is not None:
                chunks.append(self.format_chunk({"chunk_type": "content_stop", "data_type": prev_data_type}))

            chunks.append(self.format_chunk({"chunk_type": "content_start", "data_type": "tool", "data": tool_call}))
            prev_data_type = "tool"
            inline_index = tool_call.index

        if inline_index == tool_call.index:
            chunks.append(self.format_chunk({"chunk_type": "content_delta", "data_type": "tool", "data": tool_call}))

        return chunks, prev_data_type, inline_index, blocked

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

        Raises:
            ContextWindowOverflowException: If the input exceeds the model's context window.
            ModelThrottledException: If the request is throttled by OpenAI (rate limits).
        """
        # We initialize an OpenAI context on every request so as to avoid connection sharing in the underlying httpx
        # client. The asyncio event loop does not allow connections to be shared. For more details, please refer to
        # https://github.com/encode/httpx/discussions/2959.
        async with self._get_client() as client:
            try:
                request = self.format_request(prompt, system_prompt=system_prompt)
                # parse() is non-streaming; stream=True would raise, so drop the streaming-only fields.
                request.pop("stream", None)
                request.pop("stream_options", None)
                response: ParsedChatCompletion = await client.beta.chat.completions.parse(
                    **request, response_format=output_model
                )
            except openai.APIError as error:
                error_kind = classify_openai_error(error)
                if error_kind == "throttling":
                    logger.warning("OpenAI threw rate limit error")
                    raise ModelThrottledException(str(error)) from error
                if error_kind == "context_overflow":
                    logger.warning("OpenAI threw context window overflow error")
                    raise ContextWindowOverflowException(str(error)) from error
                raise
            except ValidationError as error:
                yield {"output": _parse_repeated_json(output_model, error)}
                return

        parsed: T | None = None
        # Find the first choice with tool_calls
        if len(response.choices) > 1:
            raise ValueError("Multiple choices found in the OpenAI response.")

        for choice in response.choices:
            if isinstance(choice.message.parsed, output_model):
                parsed = choice.message.parsed
                break

        if parsed:
            yield {"output": parsed}
        else:
            raise ValueError("No valid tool use or tool use input was found in the OpenAI response.")
