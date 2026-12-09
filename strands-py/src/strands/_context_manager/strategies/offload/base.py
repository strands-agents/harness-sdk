"""Base offload strategy: conditions, target routing, eager hooks, and the shared execution paths."""

from __future__ import annotations

import json
import logging
import warnings
from abc import ABC, abstractmethod
from typing import TYPE_CHECKING, Protocol, runtime_checkable

from ....agent.conversation_manager.compression.pin_message import is_pinned
from ....models._model_proxy import ModelProxy
from ....types.content import ContentBlock, Message, Messages
from ....types.offload import OffloadMethod
from ....types.tools import ToolResult, ToolResultContent
from ...message_trimming import (
    collect_removable_with_pair,
    new_message,
    remove_messages,
    repair_alternation,
    with_pairs,
)
from ...placeholder import (
    REMOVED_MESSAGES,
    SUMMARY_FOLLOWS_NEXT_USER_MESSAGE,
    carried_tokens,
    format_elided,
    is_offloaded,
    offload_placeholder,
    placeholder_result,
)
from ...retrieval_tool import RETRIEVAL_TOOL_NAME
from ...types import ContextState, ContextStrategy, is_text_block, is_tool_result_block
from .conditions import OffloadConditions, ResolvedConditions, build_conditions
from .target import OffloadTarget, OffloadTargetMatcher, build_tool_name_map, is_media_block, is_protocol_block

if TYPE_CHECKING:
    from ....agent.agent import Agent
    from ....agent.invocation_context import InvocationContext
    from ...archive import Archive

logger = logging.getLogger(__name__)


@runtime_checkable
class OffloadStrategy(ContextStrategy, Protocol):
    """Strategy returned by ``Offload.drop``, ``Offload.truncate``, and ``Offload.summarize``.

    Without conditions it acts on each matching block as it arrives, including the one the model answers next;
    targets ``"*"`` and ``"media"`` need conditions from :meth:`when`. A strategy keeps per-agent state, so give
    each agent its own.
    """

    def when(
        self,
        *,
        context_utilization: int | float | str | None = None,
        block_threshold: int | str | None = None,
        preserve_recent: int | str | None = None,
    ) -> OffloadStrategy:
        """Return a copy of this strategy with these conditions in place of its current ones."""
        ...


class BaseOffloadStrategy(ABC):
    """Shared offload logic: conditions, firing, granularity, eager hooks, and ``preserve_recent``."""

    def __init__(
        self, method: OffloadMethod, target: OffloadTarget, conditions: OffloadConditions | None = None
    ) -> None:
        """Build the strategy under these conditions.

        Args:
            method: Offload method; the strategy is named ``offload:<method>``.
            target: Content the strategy acts on.
            conditions: When and how the strategy fires; omitted, it acts on each matching block as it arrives.

        Raises:
            ValueError: When the target is empty or excludes every tool it includes, a condition value is invalid, or
                conditions are given that leave the strategy unable to run (see :meth:`init`).
        """
        self.name = f"offload:{method}"
        self._method = method
        self._target = target
        self._matcher = OffloadTargetMatcher(target)
        self._conditions = ResolvedConditions(conditions)
        self._runs_eagerly = target != "*" and not self._conditions.defers_arrival
        # Conditions that were set, even to nothing, are the caller's to fix now rather than at init.
        if conditions is not None:
            self._check_runnable()

    def when(
        self,
        *,
        context_utilization: int | float | str | None = None,
        block_threshold: int | str | None = None,
        preserve_recent: int | str | None = None,
    ) -> BaseOffloadStrategy:
        """Return a copy of this strategy, with the same target and config, under these conditions.

        Args:
            context_utilization: Context usage at or above which the strategy fires.
            block_threshold: Size above which a message (target ``"*"``) or block is offloaded.
            preserve_recent: Newest matching messages never touched.

        Returns:
            The strategy with these conditions. A strategy keeps per-agent state, so give each agent its own.

        Raises:
            ValueError: When a condition value is invalid, or the conditions leave the strategy unable to run.
        """
        return self._with_conditions(
            build_conditions(
                context_utilization=context_utilization,
                block_threshold=block_threshold,
                preserve_recent=preserve_recent,
            )
        )

    @abstractmethod
    def _with_conditions(self, conditions: OffloadConditions) -> BaseOffloadStrategy:
        """Return a copy of this strategy, with the same target and config, under ``conditions``."""
        ...

    def _check_runnable(self) -> None:
        """Check the conditions leave the strategy something to run on.

        Raises:
            ValueError: When they leave it acting on every message, or removing media before the model sees it.
        """
        if self._target == "*" and self._conditions.is_empty:
            raise ValueError(
                f'Offload.{self._method}("*") would act on every message; use .when() to set context_utilization,'
                " block_threshold, or a preserve_recent above 0"
            )
        if self._target == "media" and self._runs_eagerly:
            raise ValueError(
                f'Offload.{self._method}("media") would remove media before the model sees it; use .when() to set'
                " context_utilization or a preserve_recent above 0"
            )

    def init(self, agent: Agent, archive: Archive | None = None) -> None:
        """Check the conditions can run on this agent, then register the eager hook if this runs eagerly.

        Args:
            agent: The agent this strategy is attached to.
            archive: The archive offloaded content is stored in.

        Raises:
            ValueError: When a whole-message strategy has none of ``context_utilization``, ``block_threshold``, or
                ``preserve_recent``, a ``"media"`` strategy has neither ``context_utilization`` nor
                ``preserve_recent``, or ``context_utilization`` is a token count larger than the model's context
                window.
        """
        from ....hooks.events import MessageAddedEvent

        self._check_runnable()
        self._conditions.check_fits(agent)
        if not self._runs_eagerly:
            return
        if self._conditions.is_empty:
            # Caller depth varies, so stacklevel=1 pins dedup to this line (once per process).
            warnings.warn(
                f"Offload.{self._method}({json.dumps(self._target)}) has no conditions, so it acts on every matching"
                " block as it arrives, before the model reads it; use .when() to set block_threshold,"
                " context_utilization, or preserve_recent",
                stacklevel=1,
            )

        # The archive is this agent's, closed over rather than kept on the strategy: one strategy or config dict can
        # reach several agents, and whichever ran last would otherwise own every agent's writes.
        async def eager_hook(event: MessageAddedEvent) -> None:
            try:
                messages = event.agent.messages
                if id(event.message) in _pinned_ids(messages):
                    return
                threshold = self._conditions.threshold_tokens(event.agent)
                tool_name_map = build_tool_name_map(messages)
                await self._transform_blocks(event.message, tool_name_map, threshold, event.agent, archive)
            except Exception:
                logger.warning("strategy=<%s> | eager hook failed, continuing", self.name, exc_info=True)

        agent.hooks.add_callback(MessageAddedEvent, eager_hook)

    async def apply(self, context: ContextState) -> bool:
        """Offload content once the conditions are reached: whole messages for target ``"*"``, blocks otherwise.

        Args:
            context: The context the strategy runs on.

        Returns:
            Whether anything changed.
        """
        if not self._conditions.reached(context):
            return False
        if self._target != "*":
            return await self._apply_per_block(context)
        before = [id(message) for message in context.messages]
        try:
            return await self._apply_per_message(context)
        finally:
            # In a finally because a cancelled or failed pass can leave a gap mid-removal, and the next request
            # would send the history with it.
            if [id(message) for message in context.messages] != before:
                repair_alternation(context.messages)

    @abstractmethod
    async def _apply_per_message(self, context: ContextState) -> bool:
        """Act on the messages :meth:`_removable_messages` returns, for target ``"*"``.

        :meth:`apply` restores alternation afterwards.
        """
        ...

    async def _apply_per_block(self, context: ContextState) -> bool:
        """Per-block execution: walk each message, transform individual blocks above threshold."""
        messages = context.messages
        tool_name_map = build_tool_name_map(messages)
        threshold = self._conditions.threshold_tokens(context.agent)
        acted = False
        for message in self._unprotected_matches(messages, tool_name_map):
            # Without the eager hook, message 0 is the task and the last message is one the model has not answered.
            if not self._runs_eagerly and (message is messages[0] or message is messages[-1]):
                continue
            if await self._transform_blocks(
                message, tool_name_map, threshold, context.agent, context.archive, context.invocation_context
            ):
                acted = True
        return acted

    def _unprotected_matches(self, messages: Messages, tool_name_map: dict[str, str]) -> list[Message]:
        """Matching messages outside ``preserve_recent``, without pinned ones, in history order."""
        matching = [message for message in messages if self._matcher.matches_message(message, tool_name_map)]
        pinned = _pinned_ids(messages)
        return [message for message in self._conditions.without_preserved(matching) if id(message) not in pinned]

    async def _removable_messages(self, context: ContextState) -> list[Message]:
        """Messages outside ``preserve_recent`` and larger than ``block_threshold``.

        Message 0, the user message that opened the current turn, pinned messages, and messages whose tool partner is
        protected are left out, since removing a message removes its partner too. Removing the current turn's opener
        would leave the request the agent is working on only in an assistant-voiced summary, and the agent can then
        answer an earlier request instead.
        """
        messages = context.messages
        unprotected = {id(message) for message in self._unprotected_matches(messages, build_tool_name_map(messages))}
        opener = current_turn_opener(messages)
        removable = [
            message
            for index, message in enumerate(messages)
            if index > 0
            # The last message is never removed, so it is left to the existing checks as before.
            and (index != opener or index == len(messages) - 1)
            and id(message) in unprotected
            and all(id(partner) in unprotected for partner in collect_removable_with_pair(messages, index))
            and not _pairs_with_opener(messages, index, opener)
        ]
        threshold = self._conditions.threshold_tokens(context.agent)
        if threshold is None:
            return removable
        proxy = ModelProxy(context.agent.model)
        sizes = [await proxy.count_tokens([message]) for message in removable]
        return [message for message, size in zip(removable, sizes, strict=True) if size > threshold]

    def _is_offloadable(
        self, block: ContentBlock, message: Message, tool_name_map: dict[str, str], archive: Archive | None
    ) -> bool:
        """Whether a block in ``message`` is content this strategy may replace."""
        if is_protocol_block(block) or is_offloaded(block):
            return False
        if is_text_block(block) and not block["text"].strip():
            return False
        # Injected text is written after its message was archived, so a ref to it would point at nothing.
        if "injected" in block:
            return False
        if is_tool_result_block(block):
            tool_result = block["toolResult"]
            # An empty result archives nothing, so a placeholder for it would carry a reference to nothing.
            if not tool_result.get("content"):
                return False
            if self._is_protected_result(tool_result, tool_name_map, archive):
                return False
        return self._matcher.matches_block(block, message, tool_name_map)

    def _is_protected_result(
        self, tool_result: ToolResult, tool_name_map: dict[str, str], archive: Archive | None
    ) -> bool:
        """Whether a tool result is the retrieval tool's output, or already holds a placeholder to leave alone.

        Retrieved content is left alone only while there is an archive to retrieve it from again; without one there is
        no loop to prevent, and an unbounded result is better trimmed. Only drop goes further than this, since truncate
        and summarize would read the placeholder as the content.
        """
        if archive is not None and tool_name_map.get(tool_result["toolUseId"]) == RETRIEVAL_TOOL_NAME:
            return True
        placeholder = next((item for item in tool_result["content"] if is_offloaded(item)), None)
        return placeholder is not None and (self._method != "drop" or placeholder["offloaded"]["method"] == "drop")

    async def _transform_blocks(
        self,
        message: Message,
        tool_name_map: dict[str, str],
        threshold: int | None,
        agent: Agent,
        archive: Archive | None,
        invocation_context: InvocationContext | None = None,
    ) -> bool:
        """Replace the eligible blocks of a message larger than ``threshold`` tokens, or every one when it is unset."""
        acted = False
        content = message["content"]
        proxy = ModelProxy(agent.model)
        for block_index, block in enumerate(content):
            if not self._is_offloadable(block, message, tool_name_map, archive):
                continue
            # Counted through the proxy so the block is measured as the model receives it; the system prompt and tool
            # specs are left out, which would otherwise inflate every block against the threshold.
            measured = await proxy.count_tokens([Message(role=message["role"], content=[block])])
            if threshold is not None and measured <= threshold and not self._exempt_from_threshold(block, measured):
                continue
            # The threshold measures what the block occupies now; the replacement stands for what is behind it as
            # well, so a placeholder it holds adds what that already stood for.
            tokens = measured + carried_tokens([block])

            tool_name = tool_name_map.get(block["toolResult"]["toolUseId"]) if is_tool_result_block(block) else None
            replaced = await self._replace_block(block, tokens, message, agent, tool_name, invocation_context)
            if replaced is None:
                continue

            # Archived only now the strategy has decided to replace the block: archiving a tool result lists the
            # store, which would cost a request for every block a strategy turns out to leave alone.
            preview, kept = replaced
            archive_ref = await archive.ensure_archived(block, message, block_index) if archive is not None else None
            placeholder = offload_placeholder(self._method, preview, archive_ref, tokens)
            content[block_index] = (
                placeholder_result(block["toolResult"], [placeholder, *kept])
                if is_tool_result_block(block)
                else placeholder
            )
            acted = True
        return acted

    def _exempt_from_threshold(self, block: ContentBlock, measured: int) -> bool:
        """Whether ``block`` is media a threshold cannot rule out, because the token count measures it as 0.

        A strategy acting on arrival is the exception: there it would take media the model has not read, which is
        what ``Offload.<method>("media")`` refuses outright, so it needs conditions to reach media at all.
        """
        if measured != 0 or self._runs_eagerly:
            return False
        if is_tool_result_block(block):
            return any(is_media_block(item) for item in block["toolResult"]["content"])
        return is_media_block(block)

    @abstractmethod
    async def _replace_block(
        self,
        block: ContentBlock,
        tokens: int,
        message: Message,
        agent: Agent,
        tool_name: str | None,
        invocation_context: InvocationContext | None = None,
    ) -> tuple[str, list[ToolResultContent]] | None:
        """The text this block is replaced with and the tool result items kept beside it, or None to skip it."""
        ...


_EMERGENCY_REMOVAL_RATIO = 0.2


class EmergencyTruncateStrategy:
    """Last-resort strategy that drops the oldest 20% of messages when the context window is still overflowing.

    It recomputes utilization once every user-configured strategy has run, and is appended internally by the
    ContextManager rather than being part of the public API. Pins are ignored so an all-pinned overflow is still
    recoverable, but the user message that opened the current turn is kept, so the agent does not go on to answer an
    earlier request. A summary of earlier messages among the removed ones is kept, at the front of the history.
    """

    name = "offload:emergency-truncate"
    """Stable identifier for logging and observability."""

    async def apply(self, context: ContextState) -> bool:
        """Elide the oldest fifth of the messages when the context window is still full.

        Args:
            context: The context the strategy runs on.

        Returns:
            Whether anything was removed.
        """
        messages = context.messages
        if len(messages) <= 3:
            return False
        if not context.overflow:
            # Only what this strategy can remove, never the pipeline's whole-request utilization: that also
            # carries the system prompt and tool specs, which dropping messages cannot shrink, and it is
            # anchored on the last call's usage, which a strategy earlier in the pass has already invalidated.
            tokens = await ModelProxy(context.agent.model).count_tokens(messages)
            if context.agent.model.estimate_utilization(tokens) < 1.0:
                return False

        opener = current_turn_opener(messages)
        if await self._truncate(context, opener):
            return True
        if context.overflow and opener is not None:
            logger.warning(
                "opener_index=<%s> | cannot reduce context without removing the current request, keeping it",
                opener,
            )
        return False

    async def _truncate(self, context: ContextState, opener: int | None) -> bool:
        """Elide the oldest fifth of the messages, keeping message 0, the ``opener`` and the last message."""
        messages = context.messages
        remove_count = max(1, int(len(messages[1:]) * _EMERGENCY_REMOVAL_RATIO))
        # With an opener kept, a message of only placeholders would come back as a fresh marker, so it is skipped.
        removable = [
            message
            for index, message in enumerate(messages)
            if index > 0
            and index != opener
            and not _pairs_with_opener(messages, index, opener)
            and (opener is None or not all(is_offloaded(block) for block in message["content"]))
        ]
        if len(removable) <= remove_count:
            return False
        # Cut just before an assistant message, which holds no tool result to orphan and never merges into message 0.
        if removable[remove_count]["role"] != "assistant":
            remove_count += 1
        to_remove = removable[:remove_count]
        removed_blocks = [block for message in with_pairs(messages, to_remove) for block in message["content"]]
        # Only when other content goes too, so a pass over nothing but summaries and markers still shrinks the history.
        summaries = [block for block in removed_blocks if _is_summary(block)]
        if all(_is_summary(block) or is_offloaded(block) for block in removed_blocks):
            summaries = []
        model = context.agent.model
        if not await remove_messages(messages, to_remove, model, format_elided, "truncate", context.archive):
            return False
        summaries = [block for block in summaries if not any(block is kept for m in messages for kept in m["content"])]
        if summaries:
            _prepend_to_head(messages, summaries)
        repair_alternation(messages)
        return True


_MESSAGES_SUMMARY_PREFIX = f"[Summarized: {REMOVED_MESSAGES}"


def _is_summary(block: ContentBlock) -> bool:
    """Whether ``block`` is a provider's summary or a message-level summary placeholder, not a summarized block."""
    if "summary" in block:
        return True
    text = block.get("text", "")
    return (
        is_offloaded(block) and text.startswith(_MESSAGES_SUMMARY_PREFIX) and text != SUMMARY_FOLLOWS_NEXT_USER_MESSAGE
    )


def _prepend_to_head(messages: Messages, blocks: list[ContentBlock]) -> None:
    """Put ``blocks`` at the start of message 1, or in a new assistant message there.

    A provider's summary goes first, as it must; a placeholder goes after any leading reasoning, which Anthropic
    requires to open the last assistant message. A pointer to a summary after the next user message no longer holds.
    """
    if messages[1]["role"] != "assistant":
        messages.insert(1, new_message("assistant", blocks))
        return
    content = [block for block in messages[1]["content"] if block.get("text") != SUMMARY_FOLLOWS_NEXT_USER_MESSAGE]
    lead = next((index for index, block in enumerate(content) if "reasoningContent" not in block), len(content))
    provided = [block for block in blocks if "summary" in block]
    placeholders = [block for block in blocks if "summary" not in block]
    carrier = messages[1].copy()
    carrier["content"] = [*provided, *content[:lead], *placeholders, *content[lead:]]
    messages[1] = carrier


def _pinned_ids(messages: Messages) -> set[int]:
    """The identities of the pinned messages, since equal messages are not the same message."""
    return {id(message) for index, message in enumerate(messages) if is_pinned(messages, index)}


def _pairs_with_opener(messages: Messages, index: int, opener: int | None) -> bool:
    """Whether the message at ``index`` is the opener's tool partner.

    A prompt that follows a tool result is merged into it, so the opener can hold a tool result whose tool use
    precedes it, and removing that tool use would orphan the result.
    """
    return opener is not None and any(
        partner is messages[opener] for partner in collect_removable_with_pair(messages, index)
    )


# The ``metadata.custom`` key set on the user message a caller's prompt became.
TURN_OPENER_KEY = "turn_opener"


def _is_request(message: Message) -> bool:
    """Whether ``message`` is a user message holding no tool result, which is what a caller's prompt becomes."""
    return message["role"] == "user" and not any("toolResult" in block for block in message["content"])


def is_turn_opener(message: Message) -> bool:
    """Whether ``message`` is marked as the opener of a turn."""
    metadata = message.get("metadata") or {}
    return (metadata.get("custom") or {}).get(TURN_OPENER_KEY) is True


def mark_turn_opener(messages: Messages) -> Messages:
    """``messages`` with the last user message that holds no tool result marked as the turn's opener.

    The marked message is a copy, so a message the caller passed in is left unchanged. Messages the SDK adds later
    in the turn, such as a structured output prompt, are not marked, and per-call injected text never enters the
    history. A prompt an ``AfterInvocationEvent.resume`` adds goes through ``BeforeInvocationEvent`` again,
    so it takes the mark.
    """
    for index in range(len(messages) - 1, -1, -1):
        message = messages[index]
        if _is_request(message):
            metadata = message.get("metadata") or {}
            marked = Message(**message)
            marked["metadata"] = {**metadata, "custom": {**(metadata.get("custom") or {}), TURN_OPENER_KEY: True}}
            return [*messages[:index], marked, *messages[index + 1 :]]
    return messages


def current_turn_opener(messages: Messages) -> int | None:
    """The index of the user message that opened the current turn.

    That is the last message the agent marked as a turn's opener. A history holding no mark, such as one restored
    from a session saved before marks existed, falls back to the last user message holding no tool result. Returns
    None when the opener is message 0, which is protected already, or when there is none.
    """
    for index in range(len(messages) - 1, -1, -1):
        if is_turn_opener(messages[index]):
            return index or None
    return next((index for index in range(len(messages) - 1, 0, -1) if _is_request(messages[index])), None)
