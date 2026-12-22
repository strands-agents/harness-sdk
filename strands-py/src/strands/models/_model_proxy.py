"""SDK-internal wrapper that sends a model call's messages in the form the model accepts.

Mirrors ``ModelProxy`` in TypeScript. The agent loop and every auxiliary model call route through it, so the stored
history is turned into what the provider receives in one place.

A ``summary`` block reaches a model whose ``model_info.capabilities.server_side_summary`` is True as it is stored;
every other model gets its text. An ``injected`` block reaches a model whose ``temporary_messages`` is True as it is
stored, and that provider sends it so the model reads it only until the next user message. Every other model, custom
ones included, gets the latest user message's injected blocks as text and none of the earlier ones. A reasoning block
with ``providerData`` reaches a model whose ``model_info.capabilities.reasoning_provider`` names its tag as it is
stored; every other model gets only its text. An offload placeholder's ``offloaded`` bookkeeping reaches no model. An
image, document, video, or audio block whose MIME type the model's ``model_info.capabilities.accepted_mime_types``
leaves out is sent as a text saying it was omitted, in a message or a tool result; a model without the list gets every
block. A block of a type this version does not recognize, which a newer version saved, reaches no model, and a tool
result left with only such content is sent as a text saying so, since some providers reject an empty one.

Deferred tools take one of two paths, by the model's ``model_info.capabilities.deferred_tool_loading``. With
``"native"``, the call's ``deferred_tools`` and every ``toolReference`` reach the provider as they are, and the provider
sends them its API's way. With ``"stubs"``, each deferred spec becomes a stub: its name, its description with a pointer
to the call's loader (``load_tools``, or ``search_tools`` when the model searches), and an open schema, so the model can
call the tool before it loads the schema. Every model but a ``"native"`` one gets each ``toolReference`` as the
parameters of the call's tool with that name, in text. A ``serverTool`` block reaches a natively deferring model of the
provider that wrote it as it is; every other model gets the tools it loaded, in text.

A proxy for an agent's own model calls records the tools each call sends, which a summary replays to share the call's
prompt cache.
"""

import contextlib
import logging
import threading
import time
import weakref
from collections.abc import AsyncGenerator, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, TypeAlias, TypeVar, cast

from pydantic import BaseModel

from ..event_loop.streaming import _normalize_messages, process_stream
from ..tools._search_tools import ToolSearchMode, loader_for
from ..types._events import ModelStopReason
from ..types._mime import _MEDIA_MIME_TYPES
from ..types.content import ContentBlock, Message, Messages, SystemContentBlock, _is_unknown_block
from ..types.event_loop import Metrics, Usage
from ..types.tools import ToolResultContent, ToolSpec
from ._model_info import ModelInfo, _accepts_mime_type
from ._provider_name import _model_key
from ._tool_references import (
    has_tool_references,
    owns_server_tool,
    stub,
    with_foreign_server_tool_loads,
    with_tool_reference_schemas,
    with_tool_reference_text,
)

if TYPE_CHECKING:
    from ..agent.agent import Agent
    from ..agent.agent_metadata import AgentMetadata
    from ..agent.invocation_context import InvocationContext
    from ..types._events import TypedEvent
    from .model import Model

logger = logging.getLogger(__name__)

T = TypeVar("T", bound=BaseModel)


class ModelProxy:
    """Wraps a model so each call gets the messages the model accepts.

    Args:
        model: The model to call.
        agent: The agent whose own model calls these are, which records the tools each call sends; unset for
            auxiliary calls.
    """

    def __init__(self, model: "Model", agent: "Agent | None" = None) -> None:
        """Wrap ``model``."""
        self._model = model
        self._agent = agent

    async def stream(
        self,
        messages: Messages,
        tool_specs: list[ToolSpec] | None,
        system_prompt: str | None,
        *,
        tool_choice: Any | None = None,
        system_prompt_content: list[SystemContentBlock] | None = None,
        invocation_state: dict[str, Any] | None = None,
        model_state: dict[str, Any] | None = None,
        dynamic_trailing_blocks: int = 0,
        cancel_signal: threading.Event | None = None,
        agent_metadata: "AgentMetadata | None" = None,
        structured_output_model: type[BaseModel] | None = None,
        invocation_context: "InvocationContext | None" = None,
        deferred_tools: frozenset[str] = frozenset(),
        tool_search: ToolSearchMode | None = None,
    ) -> AsyncGenerator["TypedEvent", None]:
        """Stream the model's reply and aggregate it, adding the call's usage to ``invocation_context``.

        Args:
            messages: The conversation history to send. It is never changed.
            tool_specs: The tools the model may call.
            system_prompt: The system prompt string, for models that expect it.
            tool_choice: Optional tool choice constraint.
            system_prompt_content: The system prompt content blocks.
            invocation_state: Caller-provided state passed to the agent when it was invoked.
            model_state: Runtime state for the provider, such as server-side response ids.
            dynamic_trailing_blocks: How many trailing blocks of the last user message are rebuilt on every call, so
                a provider placing cache points keeps its own ahead of them.
            cancel_signal: Event the provider checks to abort an in-flight request.
            agent_metadata: Metadata of the invoking agent.
            structured_output_model: Output model this call must produce.
            invocation_context: The request the call's usage adds to once the stream ends.
            deferred_tools: Names of the tools in ``tool_specs`` this call defers.
            tool_search: The ``Offload.defer`` config's ``search``, on a call that defers tools.

        Yields:
            The stream events, ending with the reason for stopping, the final message and the usage metrics.
        """
        if cancel_signal is not None and cancel_signal.is_set():
            logger.debug("cancellation detected before model call")
            yield ModelStopReason(
                stop_reason="cancelled",
                message={"role": "assistant", "content": [{"text": "Cancelled by user"}]},
                usage=Usage(inputTokens=0, outputTokens=0, totalTokens=0),
                metrics=Metrics(latencyMs=0),
            )
            return

        logger.debug("model=<%s> | streaming messages", self._model)
        if self._agent is not None:
            _latest_tools[self._agent] = _CallTools(list(tool_specs or []), deferred_tools, tool_search)
        messages = _normalize_messages(messages)
        # Only role and content reach the provider, so metadata and any future non-model fields never leak.
        messages = [Message(role=message["role"], content=message["content"]) for message in messages]
        messages, injected_trailing_blocks = self._prepare(messages, tool_specs or [])
        tool_specs = self._with_stubs(tool_specs, deferred_tools, tool_search)
        # The cache point stays ahead of injected text, which the next call no longer sends.
        dynamic_trailing_blocks = max(dynamic_trailing_blocks, injected_trailing_blocks)
        start_time = time.time()

        # Omitted when unset, so an ordinary call's arguments are unchanged.
        optional_kwargs: dict[str, Any] = {}
        if dynamic_trailing_blocks:
            optional_kwargs["dynamic_trailing_blocks"] = dynamic_trailing_blocks
        if structured_output_model:
            optional_kwargs["structured_output_model"] = structured_output_model
        if deferred_tools:
            optional_kwargs["deferred_tools"] = deferred_tools
        if tool_search:
            optional_kwargs["tool_search"] = tool_search

        chunks = self._model.stream(
            messages,
            tool_specs if tool_specs else None,
            system_prompt,
            tool_choice=tool_choice,
            system_prompt_content=system_prompt_content,
            invocation_state=invocation_state,
            model_state=model_state,
            cancel_signal=cancel_signal,
            agent_metadata=agent_metadata,
            **optional_kwargs,
        )
        model_key = _model_key(self._model)
        async with contextlib.aclosing(
            process_stream(chunks, start_time, cancel_signal, invocation_context, model_key)
        ) as events:
            async for event in events:
                yield event

    def structured_output(
        self, output_model: type[T], messages: Messages, system_prompt: str | None = None, **kwargs: Any
    ) -> AsyncGenerator[dict[str, T | Any], None]:
        """Delegate to the model's ``structured_output``, with summary and injected blocks prepared."""
        return self._model.structured_output(
            output_model, self._prepare(messages)[0], system_prompt=system_prompt, **kwargs
        )

    async def count_tokens(
        self,
        messages: Messages,
        tool_specs: list[ToolSpec] | None = None,
        *,
        deferred_tools: frozenset[str] = frozenset(),
        tool_search: ToolSearchMode | None = None,
        **kwargs: Any,
    ) -> int:
        """Delegate to the model's ``count_tokens`` with the messages and tool specs :meth:`stream` would send.

        A deferred tool counts as the model sees it before loading it: its stub, or its name and description until a
        tool search block the model owns loads it.

        Args:
            messages: The messages to count.
            tool_specs: The tool specs to count with them.
            deferred_tools: Names of the tools in ``tool_specs`` the request defers.
            tool_search: How the request's deferred tools are searched, as in :meth:`stream`.
            **kwargs: System prompt to count with them.

        Returns:
            The model's count.
        """
        if tool_specs is not None:
            kwargs["tool_specs"] = self._unloaded_specs(messages, tool_specs, deferred_tools, tool_search)
        return await self._model.count_tokens(self._prepare(messages, tool_specs)[0], **kwargs)

    def _with_stubs(
        self, tool_specs: list[ToolSpec] | None, deferred_tools: frozenset[str], tool_search: ToolSearchMode | None
    ) -> list[ToolSpec] | None:
        """Send each of the call's deferred specs as a stub with an open schema when the model takes stubs."""
        if not deferred_tools or not tool_specs:
            return tool_specs
        if self._model.model_info.capabilities.deferred_tool_loading != "stubs":
            return tool_specs
        loader = loader_for(tool_search)
        return [stub(spec, loader) if spec["name"] in deferred_tools else spec for spec in tool_specs]

    def _unloaded_specs(
        self,
        messages: Messages,
        tool_specs: list[ToolSpec],
        deferred_tools: frozenset[str],
        tool_search: ToolSearchMode | None,
    ) -> list[ToolSpec]:
        """Each deferred spec as the model sees it before loading it: a stub, or its name and description.

        On a native model, a tool its own tool search loaded in the messages counts in full.
        """
        if not deferred_tools or self._model.model_info.capabilities.deferred_tool_loading != "native":
            return self._with_stubs(tool_specs, deferred_tools, tool_search) or tool_specs
        model_info = self._model.model_info
        searched = {
            name
            for message in messages
            for block in message["content"]
            if "serverTool" in block and owns_server_tool(block["serverTool"], model_info)
            for name in block["serverTool"]["loadedTools"]
        }
        return [
            {"name": spec["name"], "description": spec["description"], "inputSchema": {"json": {"type": "object"}}}
            if spec["name"] in deferred_tools and spec["name"] not in searched
            else spec
            for spec in tool_specs
        ]

    def _without_unaccepted_media(self, messages: Messages) -> Messages:
        """Send media the model doesn't accept as a text saying so; reads ``model_info`` only when there is media."""
        if not any(_has_media(block) for message in messages for block in message["content"]):
            return messages
        return _without_unaccepted_media(messages, self._model.model_info)

    def _with_foreign_server_tool_loads(self, messages: Messages, tool_specs: list[ToolSpec]) -> Messages:
        """Send the loads of server tool blocks the model doesn't own as text; reads ``model_info`` only for one."""
        if not any(_has_block(message, "serverTool") for message in messages):
            return messages
        return with_foreign_server_tool_loads(messages, tool_specs, self._model.model_info)

    def _with_tool_reference_text(self, messages: Messages, tool_specs: list[ToolSpec]) -> Messages:
        """Send tool references as text to a model that doesn't defer tools natively; a native provider sends them."""
        if not has_tool_references(messages) or self._model.model_info.capabilities.deferred_tool_loading == "native":
            return messages
        return with_tool_reference_text(messages, tool_specs)

    def _prepare(self, messages: Messages, tool_specs: list[ToolSpec] | None = None) -> tuple[Messages, int]:
        """Return the messages the model accepts, and the trailing blocks the cache point must stay ahead of."""
        messages = self._with_tool_reference_text(
            self._with_foreign_server_tool_loads(
                self._without_unaccepted_media(
                    _without_foreign_reasoning(_without_offload_marks(_without_unknown_blocks(messages)), self._model)
                ),
                tool_specs or [],
            ),
            tool_specs or [],
        )
        has_summary = any(_has_block(message, "summary") for message in messages)
        has_injected = any(_has_block(message, "injected") for message in messages)
        if not has_summary and not has_injected:
            return messages, 0
        capabilities = self._model.model_info.capabilities
        if has_summary and capabilities.server_side_summary is not True:
            messages = [
                _with_summary_text(message) if _has_block(message, "summary") else message for message in messages
            ]
        if not has_injected or capabilities.temporary_messages is True:
            return messages, 0
        return _render_injected_blocks(messages)


async def _count_request_tokens(agent: "Agent", messages: Messages) -> int:
    """Count what the next request carries: the messages, plus the system prompt and tool specs.

    The system prompt and tool specs occupy the same context window as the messages, so a utilization
    gate that leaves them out reads low. A tool the request defers counts as the model sees it before loading it,
    since its input schema stays out of the model's context until the model loads it; each load in the messages counts
    as the schema it brings in. These are the same inputs behind ``BeforeModelCallEvent.projected_input_tokens``.

    Counts that measure a single block or a subset rather than a whole request call ``count_tokens``
    directly — including the system prompt there would inflate every block against its threshold.

    Args:
        agent: The agent whose system prompt and tool specs the request carries.
        messages: The messages the request would send.

    Returns:
        Total input token count for the request.
    """
    tools = _call_tools(agent, agent.tool_registry.get_all_tool_specs(), agent.model, messages)
    return await ModelProxy(agent.model).count_tokens(
        with_tool_reference_schemas(messages, tools.tool_specs),
        tools.tool_specs,
        deferred_tools=tools.deferred_tools,
        tool_search=tools.tool_search,
        system_prompt=agent.system_prompt,
        system_prompt_content=agent.system_prompt_content,
    )


@dataclass(frozen=True)
class _CallTools:
    """The tools a model call sends: its tool specs, the names of the ones it defers, and how they are searched."""

    tool_specs: list[ToolSpec]
    deferred_tools: frozenset[str] = field(default_factory=frozenset)
    tool_search: ToolSearchMode | None = None


_CallToolsResolver: TypeAlias = "Callable[[Agent, list[ToolSpec], Model, Messages | None], _CallTools]"

_call_tools_resolvers: "weakref.WeakKeyDictionary[Agent, _CallToolsResolver]" = weakref.WeakKeyDictionary()
"""Each agent's ``Offload.defer`` strategy ``call_tools``, registered by the strategy's ``init``."""


def _call_tools(
    agent: "Agent", tool_specs: list[ToolSpec], model: "Model", messages: Messages | None = None
) -> _CallTools:
    """The tools an agent's model call with these tool specs sends; every spec without an ``Offload.defer`` strategy.

    A count or a summary replay of the request then carries the same tools.
    """
    resolve = _call_tools_resolvers.get(agent)
    return resolve(agent, tool_specs, model, messages) if resolve is not None else _CallTools(list(tool_specs))


_latest_tools: "weakref.WeakKeyDictionary[Agent, _CallTools]" = weakref.WeakKeyDictionary()
"""Each agent's latest model call tools, as the call passed them, before any stubs."""


def _latest_call_tools(agent: "Agent") -> _CallTools | None:
    """The tools the agent's latest model call sent.

    Args:
        agent: The agent whose calls were recorded.

    Returns:
        The tools, or None before the agent's first model call.
    """
    return _latest_tools.get(agent)


def _without_offload_marks(messages: Messages) -> Messages:
    """The messages with the ``offloaded`` bookkeeping dropped from every placeholder.

    To a provider a placeholder is an ordinary text block; the key records what it stood for, for retrieval and token
    accounting. A provider that passes a tool result's items through as they are would otherwise send it.
    """
    if not any(_marks_offload(block) for message in messages for block in message["content"]):
        return messages
    return [
        {**message, "content": [_without_offload_mark(block) for block in message["content"]]} for message in messages
    ]


_UNSUPPORTED_CONTENT_TEXT = "[unsupported content omitted]"
"""Stands in for a tool result whose content this version does not recognize, which some providers reject empty."""


def _without_unknown_blocks(messages: Messages) -> Messages:
    """The messages with every block of a type this version does not recognize, which a newer version saved, left out.

    The block itself stays in history, so it is saved back unchanged. A tool result left with no content is sent as a
    text saying so, and a message left with none gets the placeholder an empty turn gets, because providers reject
    both empty.
    """
    if not any(_has_unknown(block) for message in messages for block in message["content"]):
        return messages
    return [
        _without_message_unknown_blocks(message)
        if any(_has_unknown(block) for block in message["content"])
        else message
        for message in messages
    ]


def _has_unknown(block: ContentBlock) -> bool:
    """Whether a block, or an item of its tool result, is of a type this version does not recognize."""
    if _is_unknown_block(block):
        return True
    # A tool result's content is optional on the wire, so None stands in for no items.
    items = block.get("toolResult", {}).get("content") or []
    return any(_is_unknown_block(item, in_tool_result=True) for item in items)


def _without_message_unknown_blocks(message: Message) -> Message:
    content = [_with_known_tool_result_content(block) for block in message["content"] if not _is_unknown_block(block)]
    return {**message, "content": content or [ContentBlock(text="[blank text]")]}


def _with_known_tool_result_content(block: ContentBlock) -> ContentBlock:
    """``block`` with every item of its tool result that this version does not recognize left out."""
    tool_result = block.get("toolResult")
    if tool_result is None:
        return block
    items = tool_result.get("content") or []
    kept = [item for item in items if not _is_unknown_block(item, in_tool_result=True)]
    if len(kept) == len(items):
        return block
    content = kept or [ToolResultContent(text=_UNSUPPORTED_CONTENT_TEXT)]
    return cast("ContentBlock", {**block, "toolResult": {**tool_result, "content": content}})


def _without_foreign_reasoning(messages: Messages, model: "Model") -> Messages:
    """The messages with each reasoning block whose ``providerData`` names another provider reduced to its text.

    The signature, redacted payload and provider data stay out, and a block without text is left out.
    """

    def tag(block: ContentBlock) -> str | None:
        provider_data = block.get("reasoningContent", {}).get("providerData")
        return provider_data["provider"] if provider_data else None

    tags = {tag(block) for message in messages for block in message["content"]} - {None}
    # Only a call that carries tagged reasoning reads the model info.
    if not tags:
        return messages
    accepted = model.model_info.capabilities.reasoning_provider
    if tags == {accepted}:
        return messages

    def foreign(block: ContentBlock) -> bool:
        return tag(block) not in (None, accepted)

    def as_text(block: ContentBlock) -> list[ContentBlock]:
        text = block["reasoningContent"].get("reasoningText", {}).get("text")
        return [{"reasoningContent": {"reasoningText": {"text": text}}}] if text else []

    def without(message: Message) -> Message:
        content = [kept for block in message["content"] for kept in (as_text(block) if foreign(block) else [block])]
        # A turn that held only such reasoning gets the placeholder an empty assistant turn gets.
        return {**message, "content": content or [{"text": "[blank text]"}]}

    return [
        without(message) if any(foreign(block) for block in message["content"]) else message for message in messages
    ]


_MEDIA_KINDS = ("image", "document", "video", "audio")


def _has_media(block: ContentBlock) -> bool:
    """Whether a block, or an item of its tool result, is an image, document, video, or audio block."""
    items = [block, *(block.get("toolResult", {}).get("content") or [])]
    return any(kind in item for item in items for kind in _MEDIA_KINDS)


def _without_unaccepted_media(messages: Messages, info: ModelInfo) -> Messages:
    """The messages with each media block the model doesn't accept, in a message or a tool result, as a text saying so.

    Messages with nothing to replace, and the list when none has, are passed through as they are.
    """
    if not isinstance(info.capabilities.accepted_mime_types, tuple | list):
        return messages
    prepared = [_with_message_media_omitted(message, info) for message in messages]
    return messages if all(new is old for new, old in zip(prepared, messages, strict=True)) else prepared


def _with_message_media_omitted(message: Message, info: ModelInfo) -> Message:
    content = [
        _with_tool_result_media_omitted(block, info) if "toolResult" in block else _omitted_media(block, info)
        for block in message["content"]
    ]
    return (
        message
        if all(new is old for new, old in zip(content, message["content"], strict=True))
        else {**message, "content": content}
    )


def _with_tool_result_media_omitted(block: ContentBlock, info: ModelInfo) -> ContentBlock:
    tool_result = block["toolResult"]
    items = tool_result.get("content") or []
    content = [_omitted_media(cast("ContentBlock", item), info) for item in items]
    if all(new is old for new, old in zip(content, items, strict=True)):
        return block
    return cast("ContentBlock", {**block, "toolResult": {**tool_result, "content": content}})


def _omitted_media(block: ContentBlock, info: ModelInfo) -> ContentBlock:
    """The block, or a text saying it was omitted when it is media the model doesn't accept."""
    kind = next((kind for kind in _MEDIA_KINDS if kind in block), None)
    if kind is None:
        return block
    media: dict[str, Any] = cast(dict[str, Any], block)[kind]
    media_format = str(media.get("format", "")).lower()
    mime_type = f"audio/{media_format}" if kind == "audio" else _MEDIA_MIME_TYPES[kind].get(media_format)
    if mime_type is None or _accepts_mime_type(info, mime_type):
        return block
    logger.debug("mime_type=<%s> | model does not accept media type, sending a placeholder text", mime_type)
    name = f' "{media["name"]}"' if kind == "document" and media.get("name") else ""
    return ContentBlock(text=f"[{kind}{name} omitted: this model can't read {mime_type}]")


def _marks_offload(block: ContentBlock) -> bool:
    """Whether a block, or an item of a tool result, carries the ``offloaded`` key."""
    if "offloaded" in block:
        return True
    # A tool result's content is optional on the wire, so None stands in for no items.
    return any("offloaded" in item for item in block.get("toolResult", {}).get("content") or [])


def _without_offload_mark(block: ContentBlock) -> ContentBlock:
    """``block`` without the ``offloaded`` key, in the block itself and in its tool result's items."""
    stripped: dict[str, Any] = {key: value for key, value in block.items() if key != "offloaded"}
    tool_result = stripped.get("toolResult")
    # A result without items is passed through as it is, so an absent ``content`` is not turned into an empty list.
    if tool_result is not None and tool_result.get("content"):
        items = [{key: value for key, value in item.items() if key != "offloaded"} for item in tool_result["content"]]
        stripped["toolResult"] = {**tool_result, "content": items}
    return cast("ContentBlock", stripped)


def _render_injected_blocks(messages: Messages) -> tuple[Messages, int]:
    """Return the messages as a model without temporary messages receives them.

    The latest user message's injected blocks become text blocks in their place, and every other injected block is
    left out. Messages without an injected block are returned as they are, and the input is never changed.

    Args:
        messages: The messages of a model call.

    Returns:
        The messages to send, and how many trailing blocks the cache point must stay ahead of.
    """
    latest_user = _latest_user_index(messages)
    dynamic_trailing_blocks = 0
    rendered: Messages = []
    for index, message in enumerate(messages):
        if not _has_block(message, "injected"):
            rendered.append(message)
            continue
        content = message["content"]
        if index == latest_user:
            first_injected = next(position for position, block in enumerate(content) if "injected" in block)
            dynamic_trailing_blocks = len(content) - first_injected
            rendered.append({**message, "content": _with_injected_text(content)})
        else:
            rendered.append({**message, "content": [block for block in content if "injected" not in block]})
    return rendered, dynamic_trailing_blocks


def _with_injected_text(content: list[ContentBlock]) -> list[ContentBlock]:
    """The content with each injected block as a text block in its place.

    Some providers join adjacent text blocks, so injected text after other content starts with a blank line.
    """
    blocks: list[ContentBlock] = []
    for index, block in enumerate(content):
        if "injected" not in block:
            blocks.append(block)
            continue
        text = block["injected"]["text"]
        blocks.append(ContentBlock(text=f"\n\n{text}" if index > 0 and not text.startswith("\n") else text))
    return blocks


def _latest_user_index(messages: Messages) -> int:
    """Index of the latest user message, or -1 when there is none."""
    for index in range(len(messages) - 1, -1, -1):
        if messages[index]["role"] == "user":
            return index
    return -1


def _with_summary_text(message: Message) -> Message:
    content = [
        ContentBlock(text=block["summary"]["text"]) if "summary" in block else block for block in message["content"]
    ]
    return {**message, "content": content}


def _has_block(message: Message, key: str) -> bool:
    return any(key in block for block in message["content"])
