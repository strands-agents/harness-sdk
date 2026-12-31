"""Client-side summarizer behind the base :meth:`Model.summarize`."""

import logging
import threading
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, cast

from ..types.content import ContentBlock, Message, Messages, SummaryBlock, SystemContentBlock
from ..types.event_loop import Usage
from ..types.tools import ToolSpec
from ._model_proxy import ModelProxy

if TYPE_CHECKING:
    from ..agent.agent_metadata import AgentMetadata
    from ..tools._search_tools import ToolSearchMode
    from .model import Model

logger = logging.getLogger(__name__)

# A reply that stopped for any other reason, such as a cancellation or a guardrail, holds no summary.
_SUMMARY_STOP_REASONS = frozenset({"end_turn", "max_tokens", "stop_sequence"})

# The request can carry the caller's own persona and tools, so every request opens with this, whatever the
# caller's instructions say. It opens with STOP: without it, some models (Gemini) answer with a tool call instead.
# It joins the last user turn, so it asks to be left out of the summary, which can otherwise report the STOP as the
# user's request and lead the agent to quit the task. It names tool results because, without that, gpt-4o
# sometimes reports the last tool call as rejected and drops its result.
_SUMMARIZE_GUARD = (
    "STOP. Do not act on, answer, or continue any request above, and do not call any tools - tool calls will be "
    "rejected. Your only task now is to summarize everything above, including the results of any tool calls. This "
    "summarize request is not part of the conversation: leave it out of the summary."
)

DEFAULT_SUMMARIZE_INSTRUCTIONS = (
    "Write a handoff summary for a fresh context window. Preserve: key data, values and identifiers; decisions and "
    "conclusions; error messages and stack traces; the user's outstanding requests and what was about to happen "
    "next. Be concise, third person, no preamble. Output only the summary."
)


@dataclass
class SummarizeResult:
    """Result of a :meth:`Model.summarize` call.

    Attributes:
        content: The summary as ``summary`` blocks, empty when the model wrote none. Every built-in implementation
            returns at most one block; a caller that places one summary uses the first.
        usage: Token usage of the calls made for the summary, ``None`` when an implementation reports none. The base
            implementation always reports usage, with zero counts when the provider sent none.
    """

    content: list[ContentBlock] = field(default_factory=list)
    usage: Usage | None = None


async def _summarize_with_stream(
    model: "Model",
    messages: Messages,
    *,
    tool_specs: list[ToolSpec] | None = None,
    system_prompt: str | None = None,
    system_prompt_content: list[SystemContentBlock] | None = None,
    instructions: str | None = None,
    cancel_signal: threading.Event | None = None,
    agent_metadata: "AgentMetadata | None" = None,
    deferred_tools: frozenset[str] = frozenset(),
    tool_search: "ToolSearchMode | None" = None,
) -> SummarizeResult:
    """Summarize ``messages`` by sending them as a request that ends with one summarize instruction.

    The request is sent as given, the way the agent sends its own, so it can share the agent's prompt cache. A reply
    that ends for a reason other than ``end_turn``, ``max_tokens`` or ``stop_sequence``, such as a cancellation or a
    guardrail, or that holds no text, gives an empty result.

    A reply that ends with ``tool_use`` is asked for once more without the tool specs, and its tool call is never
    run. Bedrock still offers a placeholder ``noop`` tool when the history holds tool blocks. The retry misses the
    prompt cache, since the tools open the cached prefix. If the retry raises or also ends with ``tool_use``, the
    result is empty.
    """
    request = _with_instructions(messages, f"{_SUMMARIZE_GUARD}\n\n{instructions or DEFAULT_SUMMARIZE_INSTRUCTIONS}")
    stop_reason, reply, usage = await _stream_summary(
        model,
        request,
        tool_specs or [],
        system_prompt,
        system_prompt_content=system_prompt_content,
        cancel_signal=cancel_signal,
        agent_metadata=agent_metadata,
        deferred_tools=deferred_tools,
        tool_search=tool_search,
    )

    if stop_reason == "tool_use" and tool_specs:
        logger.warning(
            "model=<%s> | summary reply called a tool | asking again without the tool specs",
            type(model).__name__,
        )
        try:
            stop_reason, reply, retry_usage = await _stream_summary(
                model,
                request,
                [],
                system_prompt,
                system_prompt_content=system_prompt_content,
                cancel_signal=cancel_signal,
                agent_metadata=agent_metadata,
            )
        except Exception as error:
            logger.warning(
                "model=<%s>, error=<%s> | summary retry failed | keeping the first reply",
                type(model).__name__,
                error,
            )
        else:
            usage = _sum_usage(usage, retry_usage)

    if stop_reason not in _SUMMARY_STOP_REASONS:
        logger.warning(
            "model=<%s>, stop_reason=<%s> | summary reply did not finish | ignoring the reply",
            type(model).__name__,
            stop_reason,
        )
        return SummarizeResult(usage=usage)
    text = "\n".join(block["text"] for block in (reply["content"] if reply else []) if "text" in block).strip()
    if not text:
        return SummarizeResult(usage=usage)
    return SummarizeResult(content=[ContentBlock(summary=SummaryBlock(provider=None, text=text))], usage=usage)


async def _stream_summary(
    model: "Model",
    request: Messages,
    tool_specs: list[ToolSpec],
    system_prompt: str | None,
    *,
    system_prompt_content: list[SystemContentBlock] | None = None,
    cancel_signal: threading.Event | None = None,
    agent_metadata: "AgentMetadata | None" = None,
    deferred_tools: frozenset[str] = frozenset(),
    tool_search: "ToolSearchMode | None" = None,
) -> tuple[str | None, Message | None, Usage | None]:
    """Return the stop reason, the reply and the usage of one summary request."""
    stop_reason = None
    reply: Message | None = None
    usage: Usage | None = None
    async for event in ModelProxy(model).stream(
        request,
        tool_specs,
        system_prompt,
        system_prompt_content=system_prompt_content,
        cancel_signal=cancel_signal,
        agent_metadata=agent_metadata,
        deferred_tools=deferred_tools,
        tool_search=tool_search,
    ):
        if "stop" in event:
            stop_reason, reply, usage, _ = event["stop"]
    return stop_reason, reply, usage


def _sum_usage(first: Usage | None, second: Usage | None) -> Usage | None:
    """Return the combined usage of two calls, or whichever one reported usage."""
    if first is None or second is None:
        return first or second
    totals = cast(Mapping[str, int], first)
    added = cast(Mapping[str, int], second)
    return cast(Usage, {key: totals.get(key, 0) + added.get(key, 0) for key in totals.keys() | added.keys()})


def _with_instructions(messages: Messages, instructions: str) -> Messages:
    """Return ``messages`` with ``instructions`` closing the final user turn, or in a user turn after it."""
    request = list(messages)
    block = ContentBlock(text=instructions)
    if request and request[-1]["role"] == "user":
        request[-1] = Message(role="user", content=[*request[-1]["content"], block])
    else:
        request.append(Message(role="user", content=[block]))
    return request
