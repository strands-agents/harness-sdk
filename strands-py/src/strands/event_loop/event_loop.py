"""This module implements the central event loop.

The event loop allows agents to:

1. Process conversation messages
2. Execute tools based on model requests
3. Handle errors and recovery strategies
4. Manage recursive execution cycles
"""

import asyncio
import contextlib
import copy
import logging
import uuid
import warnings
from collections.abc import AsyncGenerator, Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, cast

from opentelemetry import trace as trace_api

from .._async import raised_while_closing
from .._exception_notes import add_exception_note
from ..agent import _continuation
from ..agent.invocation_context import (
    InvocationContext,
    _create_invocation_context,
    _invocation_context_kwargs,
    _reached_limit,
)
from ..experimental.checkpoint import Checkpoint, CheckpointPosition
from ..hooks import AfterModelCallEvent, AfterToolsEvent, BeforeModelCallEvent, BeforeToolsEvent
from ..interrupt import InterruptException, PendingToolExecution
from ..middleware.stages import InvokeModelContext, InvokeModelStage
from ..models._model_proxy import ModelProxy, _count_request_tokens
from ..telemetry.metrics import Trace, _total_prompt_tokens
from ..telemetry.tracer import Tracer, get_tracer
from ..tools._tool_helpers import generate_missing_tool_result_content
from ..tools._validator import validate_and_prepare_tools
from ..tools.structured_output._structured_output_context import StructuredOutputContext
from ..types._events import (
    EventLoopStopEvent,
    ForceStopEvent,
    ModelMessageEvent,
    ModelStopReason,
    ModelStreamChunkEvent,
    StartEvent,
    StartEventLoopEvent,
    StructuredOutputEvent,
    ToolInterruptEvent,
    ToolResultEvent,
    ToolResultMessageEvent,
    TypedEvent,
)
from ..types.agent import Limits
from ..types.content import ContentBlock, Message, Messages, _ensure_tracking_id, split_system_prompt
from ..types.event_loop import Metrics, Usage
from ..types.exceptions import (
    ContextWindowOverflowException,
    EmptyToolUseException,
    EventLoopException,
    MaxTokensReachedException,
    StructuredOutputException,
)
from ..types.streaming import MetadataEvent, StopReason
from ..types.tools import ToolChoiceToolDict, ToolResult, ToolSpec, ToolUse
from ._recover_message_on_max_tokens_reached import recover_message_on_max_tokens_reached
from ._retry import ModelRetryStrategy
from .streaming import extract_usage_metrics

if TYPE_CHECKING:
    from pydantic import BaseModel

    from ..agent import Agent
    from ..interrupt import Interrupt

logger = logging.getLogger(__name__)

MAX_ATTEMPTS = 6
INITIAL_DELAY = 4
MAX_DELAY = 240  # 4 minutes

# Bedrock reports a classifier stop as content_filtered; the Anthropic provider passes "refusal" through.
_REFUSED_OUTPUT_PLACEHOLDER = (
    "[This response was stopped by a safety filter (stop reason: {stop_reason}). "
    "Its partial output was removed from the conversation.]"
)

_SCHEMA_ENFORCEMENT_PLACEHOLDER = (
    "[This response failed schema enforcement (stop reason: {stop_reason}). "
    "Its partial output was removed from the conversation.]"
)

# Partial output the provider discarded must not be replayed on later turns.
_DISCARDED_OUTPUT_PLACEHOLDERS: dict[StopReason, str] = {
    "content_filtered": _REFUSED_OUTPUT_PLACEHOLDER,
    "refusal": _REFUSED_OUTPUT_PLACEHOLDER,
    "schema_enforcement_failed": _SCHEMA_ENFORCEMENT_PLACEHOLDER,
}


def _has_tool_use_in_latest_message(messages: "Messages") -> bool:
    """Check if the latest message is an assistant message containing any ToolUse content blocks.

    Args:
        messages: List of messages in the conversation.

    Returns:
        True if the latest message has role ``"assistant"`` and contains at least one ToolUse content block,
        False otherwise.
    """
    if len(messages) > 0:
        latest_message = messages[-1]
        if latest_message.get("role") != "assistant":
            return False
        content_blocks = latest_message.get("content", [])

        for content_block in content_blocks:
            if "toolUse" in content_block:
                return True

    return False


async def _estimate_input_tokens(agent: "Agent") -> int:
    """Estimate the input token count for the next model call.

    Reads the total prompt the model processed (including cached tokens) plus outputTokens from the
    last assistant message's metadata as a known baseline, then estimates only new messages added
    after it. Falls back to full estimation when no metadata is available (cold start or first call).
    On cold start, tool specs are resolved lazily so that the caller does not need to resolve them
    before BeforeModelCallEvent.

    Args:
        agent: The agent instance with messages and model.

    Returns:
        Estimated input token count.
    """
    messages = agent.messages

    # Find the last assistant message with usage metadata
    last_assistant_idx = -1
    for i, msg in reversed(list(enumerate(messages))):
        if msg.get("role") == "assistant" and msg.get("metadata", {}).get("usage"):
            last_assistant_idx = i
            break

    if last_assistant_idx >= 0:
        usage = messages[last_assistant_idx]["metadata"]["usage"]
        known_baseline = _total_prompt_tokens(usage) + usage["outputTokens"]
        new_messages = messages[last_assistant_idx + 1 :]
        if not new_messages:
            return known_baseline
        # System prompt and tool spec tokens are already included in the baseline
        return known_baseline + await ModelProxy(agent.model).count_tokens(new_messages)

    # Cold start: tool specs are resolved lazily for estimation only
    return await _count_request_tokens(agent, messages)


def _build_checkpoint_stop_event(
    agent: "Agent",
    position: CheckpointPosition,
    cycle_index: int,
    message: Message,
    request_state: Any,
) -> EventLoopStopEvent:
    """Build a checkpoint stop event. Used at ``after_model`` and ``after_tools``."""
    checkpoint = Checkpoint(
        position=position,
        cycle_index=cycle_index,
    )
    return EventLoopStopEvent(
        "checkpoint",
        message,
        agent.event_loop_metrics,
        request_state,
        checkpoint=checkpoint,
    )


async def event_loop_cycle(
    agent: "Agent",
    invocation_state: dict[str, Any],
    structured_output_context: StructuredOutputContext | None = None,
    limits: Limits | None = None,
    *,
    invocation_context: InvocationContext | None = None,
) -> AsyncGenerator[TypedEvent, None]:
    """Execute a single cycle of the event loop.

    This core function processes a single conversation turn, handling model inference, tool execution, and error
    recovery. It manages the entire lifecycle of a conversation turn, including:

    1. Initializing cycle state and metrics
    2. Checking execution limits
    3. Processing messages with the model
    4. Handling tool execution requests
    5. Managing recursive calls for multi-turn tool interactions
    6. Collecting and reporting metrics
    7. Error handling and recovery

    Args:
        agent: The agent for which the cycle is being executed.
        invocation_state: Additional arguments including:

            - request_state: State maintained across cycles
            - event_loop_cycle_id: Unique ID for this cycle
            - event_loop_cycle_span: Current tracing Span for this cycle
        structured_output_context: Optional context for structured output management.
        limits: Deprecated; pass ``invocation_context`` instead. Limits for this cycle, applied on top of
            ``invocation_context``'s.
        invocation_context: The request this cycle runs in; a fresh one when omitted. Its limits
            are checked at the top of this cycle (after tools from the previous cycle have run to
            completion). See :class:`~strands.types.agent.Limits`.

    Yields:
        Model and tool stream events. The final ``EventLoopStopEvent`` payload
        (``event["stop"]``) is a 7-tuple:

            - StopReason: Reason the model stopped generating (e.g., "tool_use", "checkpoint")
            - Message: The generated message from the model
            - EventLoopMetrics: Updated metrics for the event loop
            - Any: Updated request state
            - Sequence[Interrupt] | None: Interrupts raised during the cycle, if any
            - BaseModel | None: Structured output result, if any
            - Checkpoint | None: Checkpoint captured when stop_reason == "checkpoint"

    Raises:
        EventLoopException: If an error occurs during execution
        ContextWindowOverflowException: If the input is too large for the model
    """
    structured_output_context = structured_output_context or StructuredOutputContext()
    invocation_context = _resolve_cycle_invocation_context(invocation_context, limits)

    # The turn is counted here, before it runs, so nested calls started by its tools see it
    # already counted. History is empty only when the cycle is driven directly: Agent appends
    # this pass's input first and short-circuits a spent request before that.
    limit_stop_reason = invocation_context._take_turn()
    if limit_stop_reason is not None:
        if "request_state" not in invocation_state:
            invocation_state["request_state"] = {}
        yield EventLoopStopEvent(
            limit_stop_reason,
            agent.messages[-1] if agent.messages else {"role": "assistant", "content": []},
            agent.event_loop_metrics,
            invocation_state["request_state"],
        )
        return

    # Initialize cycle state
    invocation_state["event_loop_cycle_id"] = uuid.uuid4()

    # Initialize state and get cycle trace
    if "request_state" not in invocation_state:
        invocation_state["request_state"] = {}

    # Consume the resume marker (one-shot).
    resume_context = agent._checkpoint
    if resume_context is not None:
        agent._checkpoint = None
        # after_tools means that cycle finished; resume increments cycle_index.
        next_cycle = (
            resume_context.cycle_index + 1 if resume_context.position == "after_tools" else resume_context.cycle_index
        )
        agent._checkpoint_cycle_index = next_cycle
        agent._checkpoint_resume_position = resume_context.position

    attributes = {"event_loop_cycle_id": str(invocation_state.get("event_loop_cycle_id"))}
    cycle_start_time, cycle_trace = agent.event_loop_metrics.start_cycle(attributes=attributes)
    invocation_state["event_loop_cycle_trace"] = cycle_trace

    yield StartEvent()
    yield StartEventLoopEvent()

    # Create tracer span for this event loop cycle
    tracer = get_tracer()
    cycle_span = tracer.start_event_loop_cycle_span(
        invocation_state=invocation_state,
        messages=agent.messages,
        parent_span=agent.trace_span,
        custom_trace_attributes=agent.trace_attributes,
    )
    invocation_state["event_loop_cycle_span"] = cycle_span

    with trace_api.use_span(cycle_span, end_on_exit=False):
        try:
            # Resume a tool interrupt by replaying its stored message instead of calling the model.
            pending_tool_execution = agent._interrupt_state.pending_tool_execution
            if agent._interrupt_state.activated and pending_tool_execution is not None:
                stop_reason: StopReason = "tool_use"
                message = pending_tool_execution.assistant_message
            # Skip model invocation if the latest message contains ToolUse
            elif _has_tool_use_in_latest_message(agent.messages):
                stop_reason = "tool_use"
                message = agent.messages[-1]
            else:
                model_events = _handle_model_execution(
                    agent,
                    cycle_span,
                    cycle_trace,
                    invocation_state,
                    tracer,
                    structured_output_context,
                    invocation_context,
                )
                # Always bound: _handle_model_execution raises when the chain yields no ModelStopReason.
                stop_event: ModelStopReason
                async with contextlib.aclosing(model_events):
                    async for model_event in model_events:
                        if isinstance(model_event, ModelStopReason):
                            stop_event = model_event
                        else:
                            yield model_event

                stop_reason, message = stop_event.stop_reason, stop_event.message
                _record_forced_tool_use_failure(structured_output_context, stop_reason, message, invocation_context)
                yield ModelMessageEvent(message=message)
        except Exception as e:
            tracer.end_span_with_error(cycle_span, str(e), e)
            raise
        except BaseException as cancellation:
            tracer.end_span_with_cancellation(cycle_span, cancellation)
            raise

        try:
            if stop_reason == "max_tokens":
                raise MaxTokensReachedException(
                    message=(
                        "Model stopped generating due to maximum token limit. "
                        "The partial message has been added to the conversation history. "
                        "You can continue by calling the agent again. "
                        "For more information see: "
                        "https://strandsagents.com/docs/user-guide/concepts/agents/agent-loop/#maxtokensreachedexception"
                    )
                )

            if stop_reason == "tool_use":
                # Emit after_model checkpoint, unless we just resumed from one or a tool interrupt.
                if (
                    agent._checkpointing
                    and not agent._observe_cancellation()
                    and agent._interrupt_state.pending_tool_execution is None
                ):
                    resume_position = agent._checkpoint_resume_position
                    agent._checkpoint_resume_position = None
                    if resume_position != "after_model":
                        cycle_index = agent._checkpoint_cycle_index
                        agent.event_loop_metrics.end_cycle(cycle_start_time, cycle_trace)
                        if cycle_span:
                            tracer.end_event_loop_cycle_span(span=cycle_span, message=message)
                        yield _build_checkpoint_stop_event(
                            agent=agent,
                            position="after_model",
                            cycle_index=cycle_index,
                            message=message,
                            request_state=invocation_state["request_state"],
                        )
                        return

                # Handle tool execution
                tool_events = _handle_tool_execution(
                    stop_reason,
                    message,
                    agent=agent,
                    cycle_trace=cycle_trace,
                    cycle_span=cycle_span,
                    cycle_start_time=cycle_start_time,
                    invocation_state=invocation_state,
                    tracer=tracer,
                    structured_output_context=structured_output_context,
                    invocation_context=invocation_context,
                )
                async with contextlib.aclosing(tool_events):
                    async for tool_event in tool_events:
                        yield tool_event

                return

            # End the cycle and return results
            agent.event_loop_metrics.end_cycle(cycle_start_time, cycle_trace, attributes)

            if structured_output_context.is_enabled and stop_reason in ("end_turn", "schema_enforcement_failed"):
                structured_output_events = _end_structured_output_turn(
                    agent,
                    message,
                    stop_reason,
                    cycle_span,
                    tracer,
                    invocation_state,
                    structured_output_context,
                    invocation_context,
                )
                async with contextlib.aclosing(structured_output_events):
                    async for typed_event in structured_output_events:
                        yield typed_event
                return

            tracer.end_event_loop_cycle_span(cycle_span, message)
            yield EventLoopStopEvent(stop_reason, message, agent.event_loop_metrics, invocation_state["request_state"])
        except (
            StructuredOutputException,
            EventLoopException,
            ContextWindowOverflowException,
            MaxTokensReachedException,
            InterruptException,
        ) as e:
            # These exceptions should bubble up directly rather than get wrapped in an EventLoopException
            tracer.end_span_with_error(cycle_span, str(e), e)
            raise
        except Exception as e:
            tracer.end_span_with_error(cycle_span, str(e), e)
            # Handle any other exceptions
            # A cycle that is being closed cannot yield, so it skips the stop event.
            if not raised_while_closing(e):
                yield ForceStopEvent(reason=e)
            logger.error("exception=<%s> | event loop cycle failed", type(e).__name__)
            logger.debug("event loop cycle failed", exc_info=True)
            raise EventLoopException(e, invocation_state["request_state"]) from e
        except BaseException as cancellation:
            tracer.end_span_with_cancellation(cycle_span, cancellation)
            raise


async def _end_structured_output_turn(
    agent: "Agent",
    message: Message,
    stop_reason: StopReason,
    cycle_span: Any,
    tracer: Tracer,
    invocation_state: dict[str, Any],
    structured_output_context: StructuredOutputContext,
    invocation_context: InvocationContext,
) -> AsyncGenerator[TypedEvent, None]:
    """End a turn that finished without a tool call while structured output is requested.

    Returns the forced retry's text as the structured output when it validates. Otherwise forces the
    structured output tool and runs another cycle, unless a limit is reached: the call then stops
    with the model's reply before the structured output prompt is added.

    Raises:
        StructuredOutputException: If the forced retry stops with ``schema_enforcement_failed`` and no
            ``structured_output_attempts`` limit applies.
    """
    if stop_reason == "schema_enforcement_failed":
        # The provider discarded this response, so its text is never validated as structured output.
        _record_schema_enforcement_failure(structured_output_context, invocation_context)
        structured_output = None
    else:
        # The forced retry may end in JSON text when the provider could not force the tool
        structured_output = _structured_output_from_forced_text(structured_output_context, message, invocation_context)
    if structured_output is not None:
        yield StructuredOutputEvent(structured_output=structured_output)
        tracer.end_event_loop_cycle_span(cycle_span, message)
        yield EventLoopStopEvent(
            "end_turn",
            message,
            agent.event_loop_metrics,
            invocation_state["request_state"],
            structured_output=structured_output,
        )
        return

    tracer.end_event_loop_cycle_span(cycle_span, message)
    limit_stop_reason = _reached_limit(invocation_context)
    if limit_stop_reason is not None:
        yield EventLoopStopEvent(
            limit_stop_reason, message, agent.event_loop_metrics, invocation_state["request_state"]
        )
        return

    tool_spec = structured_output_context.get_tool_spec()
    structured_output_context.set_forced_mode({"tool": {"name": tool_spec["name"]}} if tool_spec else None)
    logger.debug("Forcing structured output tool")
    await agent._append_messages(
        {"role": "user", "content": [{"text": structured_output_context.structured_output_prompt}]},
        invocation_context=invocation_context,
    )
    events = recurse_event_loop(
        agent=agent,
        invocation_state=invocation_state,
        structured_output_context=structured_output_context,
        invocation_context=invocation_context,
    )
    async with contextlib.aclosing(events):
        async for typed_event in events:
            yield typed_event


def _structured_output_from_forced_text(
    structured_output_context: StructuredOutputContext,
    message: Message,
    invocation_context: InvocationContext,
) -> "BaseModel | None":
    """Validate the text that ended the forced retry as structured output.

    Returns ``None`` when the turn was not the forced retry, or when the retry failed under a
    ``structured_output_attempts`` limit; the failure is then counted toward that limit.

    Raises:
        StructuredOutputException: If the forced retry failed and no ``structured_output_attempts``
            limit applies.
    """
    if not structured_output_context.force_attempted:
        return None
    try:
        return structured_output_context.result_from_text(message)
    except StructuredOutputException:
        if not invocation_context._has_limit("structured_output_attempts"):
            raise
        invocation_context._record_structured_output_failure()
        logger.debug("structured output retry failed | counted toward the structured output attempt limit")
        return None


def _record_schema_enforcement_failure(
    structured_output_context: StructuredOutputContext,
    invocation_context: InvocationContext,
) -> None:
    """Count a ``schema_enforcement_failed`` stop as a failed structured output attempt.

    Under a ``structured_output_attempts`` limit the failure is counted and the caller retries or stops
    at the limit. Without a limit the forced retry is the one bounded retry: a schema enforcement
    failure on that retry raises instead of looping.

    Raises:
        StructuredOutputException: If the forced retry already ran and no attempt limit applies.
    """
    if invocation_context._has_limit("structured_output_attempts"):
        invocation_context._record_structured_output_failure()
        logger.debug("schema enforcement failed | counted toward the structured output attempt limit")
        return
    if structured_output_context.force_attempted:
        raise StructuredOutputException(
            'The model stopped with stop_reason "schema_enforcement_failed": the provider could not produce '
            "output matching the structured output schema, and the retry failed the same way."
        )


def _record_forced_tool_use_failure(
    structured_output_context: StructuredOutputContext,
    stop_reason: StopReason,
    message: Message,
    invocation_context: InvocationContext,
) -> None:
    """Count a failed structured output attempt for a forced model response that calls only other tools.

    Counted when the response arrives, so an interrupt or checkpoint before its tools run can't
    lose the count.
    """
    tool_uses = [content["toolUse"] for content in message["content"] if "toolUse" in content]
    if (
        structured_output_context.forced_mode
        and stop_reason == "tool_use"
        and not structured_output_context.has_structured_output_tool(tool_uses)
    ):
        invocation_context._record_structured_output_failure()


def _record_structured_output_tool_failure(
    structured_output_context: StructuredOutputContext,
    message: Message,
    tool_results: list[ToolResult],
    invocation_context: InvocationContext,
) -> None:
    """Count a failed structured output attempt for a tool cycle whose structured output tool calls all failed.

    Reads every result of the cycle, including results completed before an interrupt, so a call
    that already produced structured output doesn't count.
    """
    output_tool_use_ids = {
        content["toolUse"]["toolUseId"]
        for content in message["content"]
        if "toolUse" in content and structured_output_context.has_structured_output_tool([content["toolUse"]])
    }
    if output_tool_use_ids and not any(
        tool_result["toolUseId"] in output_tool_use_ids and tool_result["status"] == "success"
        for tool_result in tool_results
    ):
        invocation_context._record_structured_output_failure()


def _resolve_cycle_invocation_context(
    invocation_context: InvocationContext | None, limits: Limits | None
) -> InvocationContext:
    """Return the request a cycle runs in: a fresh one when omitted, bound by the deprecated ``limits`` if given."""
    if limits is None:
        return invocation_context or _create_invocation_context()
    warnings.warn(
        "limits= is deprecated, pass invocation_context= instead",
        DeprecationWarning,
        stacklevel=3,
    )
    return _create_invocation_context(limits, invocation_context)


async def recurse_event_loop(
    agent: "Agent",
    invocation_state: dict[str, Any],
    structured_output_context: StructuredOutputContext | None = None,
    limits: Limits | None = None,
    *,
    invocation_context: InvocationContext | None = None,
) -> AsyncGenerator[TypedEvent, None]:
    """Make a recursive call to event_loop_cycle with the current state.

    This function is used when the event loop needs to continue processing after tool execution.

    Args:
        agent: Agent for which the recursive call is being made.
        invocation_state: Arguments to pass through event_loop_cycle
        structured_output_context: Optional context for structured output management.
        limits: Deprecated; pass ``invocation_context`` instead. Limits for the cycle, applied on top of
            ``invocation_context``'s.
        invocation_context: The request this cycle runs in.

    Yields:
        Results from event_loop_cycle where the last result contains:

            - StopReason: Reason the model stopped generating
            - Message: The generated message from the model
            - EventLoopMetrics: Updated metrics for the event loop
            - Any: Updated request state
    """
    cycle_trace = invocation_state["event_loop_cycle_trace"]

    # Recursive call trace
    recursive_trace = Trace("Recursive call", parent_id=cycle_trace.id)
    cycle_trace.add_child(recursive_trace)

    yield StartEvent()

    events = event_loop_cycle(
        agent=agent,
        invocation_state=invocation_state,
        structured_output_context=structured_output_context,
        limits=limits,
        invocation_context=invocation_context,
    )
    async with contextlib.aclosing(events):
        async for event in events:
            yield event

    recursive_trace.end()


async def _invoke_before_model_call_hooks(agent: "Agent", event: BeforeModelCallEvent) -> BeforeModelCallEvent:
    """Run BeforeModelCallEvent hooks, raising any interrupt they registered.

    No tool execution is pending at this point, so resuming re-enters the same model call.
    """
    event, interrupts = await agent.hooks.invoke_callbacks_async(event)
    if not interrupts:
        return event
    for interrupt in interrupts:
        agent._interrupt_state.interrupts.setdefault(interrupt.id, interrupt)
    raise InterruptException(interrupts[0])


async def _handle_model_execution(
    agent: "Agent",
    cycle_span: Any,
    cycle_trace: Trace,
    invocation_state: dict[str, Any],
    tracer: Tracer,
    structured_output_context: StructuredOutputContext,
    invocation_context: InvocationContext,
) -> AsyncGenerator[TypedEvent, None]:
    """Handle model execution with retry logic for throttling exceptions.

    Executes the model inference with automatic retry handling for throttling exceptions.
    Manages tracing, hooks, and metrics collection throughout the process.

    Args:
        agent: The agent executing the model.
        cycle_span: Span object for tracing the cycle.
        cycle_trace: Trace object for the current event loop cycle.
        invocation_state: State maintained across cycles.
        tracer: Tracer instance for span management.
        structured_output_context: Context for structured output management.
        invocation_context: The request this model call belongs to; the call's usage is added to it.

    Yields:
        Model stream events and throttle events during retries.

    Raises:
        ModelThrottledException: If max retry attempts are exceeded.
        EmptyToolUseException: If the model stops with tool_use and no toolUse block and the call is not retried.
        Exception: Any other model execution errors.
    """
    # Create a trace for the stream_messages call
    stream_trace = Trace("stream_messages", parent_id=cycle_trace.id)
    cycle_trace.add_child(stream_trace)

    is_retry_attempt = False
    stop_reason: StopReason
    message: Message
    usage: Usage
    metrics: Metrics

    # Retry loop - actual retry logic is handled by retry_strategy hook
    # Hooks control when to stop retrying via the event.retry flag
    attempt_count = 1
    while True:
        if is_retry_attempt and agent._observe_cancellation():
            stop_reason = "cancelled"
            cancel_text = agent._cancel_message if agent._cancel_message is not None else "Cancelled by user"
            message = {"role": "assistant", "content": [{"text": cancel_text}]}
            usage = {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0}
            metrics = {"latencyMs": 0}
            message["metadata"] = {"usage": usage, "metrics": metrics}
            yield ModelStopReason(stop_reason=stop_reason, message=message, usage=usage, metrics=metrics)
            break

        finished_call = _FinishedCall()
        agent.tool_registry._apply_provider_refreshes_before_model_call()
        try:
            # Estimate input tokens for the upcoming model call (non-fatal)
            projected_input_tokens: int | None = None
            try:
                projected_input_tokens = await _estimate_input_tokens(agent)
            except Exception as e:
                logger.debug("error=<%s> | token estimation failed, proceeding without estimate", e)

            before_model_call_event = BeforeModelCallEvent(
                agent=agent,
                invocation_state=invocation_state,
                invocation_context=invocation_context,
                projected_input_tokens=projected_input_tokens,
            )
            model_continuation: Messages | None = None
            try:
                before_model_call_event = await _invoke_before_model_call_hooks(agent, before_model_call_event)
                model_continuation = await _continuation.prepare(
                    before_model_call_event,
                    agent._convert_prompt_to_messages,
                )
            finally:
                if model_continuation is None:
                    await _continuation.abandon(
                        before_model_call_event,
                        RuntimeError(
                            "Agent stream closed before continuation input was incorporated into agent history"
                        ),
                    )

            if before_model_call_event.cancel:
                await _continuation.abandon(
                    before_model_call_event,
                    RuntimeError("Continuation abandoned by BeforeModelCallEvent"),
                )
                cancel_text = (
                    before_model_call_event.cancel
                    if isinstance(before_model_call_event.cancel, str)
                    else "model call denied by hook"
                )
                message = {"role": "assistant", "content": [{"text": cancel_text}]}
                stop_reason = "end_turn"
                usage = {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0}
                metrics = {"latencyMs": 0}

                after_model_call_event = AfterModelCallEvent(
                    agent=agent,
                    invocation_state=invocation_state,
                    attempt_count=attempt_count,
                    invocation_context=invocation_context,
                    stop_response=AfterModelCallEvent.ModelStopResponse(
                        stop_reason=stop_reason,
                        message=message,
                    ),
                )
                await agent.hooks.invoke_callbacks_async(after_model_call_event)

                if after_model_call_event.retry:
                    attempt_count = after_model_call_event._next_attempt_count()
                    is_retry_attempt = True
                    continue
                yield ModelStopReason(stop_reason=stop_reason, message=message, usage=usage, metrics=metrics)
                break

            if model_continuation is not None:
                await agent._append_continuation_messages(
                    model_continuation, before_model_call_event, invocation_context
                )
                try:
                    projected_input_tokens = await _estimate_input_tokens(agent)
                except Exception as error:
                    projected_input_tokens = None
                    logger.debug(
                        "error=<%s> | token estimation failed after continuation input, proceeding without estimate",
                        error,
                    )

            tool_specs = agent.tool_registry.get_all_tool_specs()

            # Build middleware context with defensive copies to prevent accidental mutation.
            # invocation_state is intentionally shared by reference (hooks/tools write to it).
            # Prefer the content-block form when present: it is the authoritative superset
            # (it carries the text AND structural blocks like cachePoints). Falling back to the
            # plain string would silently drop cachePoints.
            system_prompt_value = (
                agent._system_prompt_content if agent._system_prompt_content is not None else agent.system_prompt
            )
            middleware_context = InvokeModelContext(
                agent=agent,
                messages=copy.deepcopy(agent.messages),
                system_prompt=copy.deepcopy(system_prompt_value),
                tool_specs=copy.deepcopy(tool_specs),
                tool_choice=copy.deepcopy(structured_output_context.tool_choice),
                invocation_state=invocation_state,
                model=agent.model,
                projected_input_tokens=projected_input_tokens,
                structured_output_model=(
                    structured_output_context.structured_output_model if structured_output_context.forced_mode else None
                ),
                invocation_context=invocation_context,
            )

            # Snapshot model state before the chain so middleware mutations to
            # agent._model_state (before or after next()) cannot leak into the model call.
            # The terminal streams against this snapshot; we write it back after the entire
            # chain completes (success only). model_state is intentionally NOT on the context.
            model_state_snapshot = copy.deepcopy(agent._model_state)

            # Run through the middleware chain. The ModelStopReason is the stage result; middleware
            # may yield other events around it, so it is selected by type and the last one wins.
            stop_event: ModelStopReason | None = None
            async with contextlib.aclosing(
                agent._middleware_registry.invoke(
                    InvokeModelStage,
                    middleware_context,
                    _make_invoke_model_terminal(
                        agent, cycle_span, tracer, model_state_snapshot, invocation_context, finished_call
                    ),
                )
            ) as model_events:
                async for event in model_events:
                    if isinstance(event, ModelStopReason):
                        stop_event = event
                    yield event

            if stop_event is None:
                raise RuntimeError(
                    "InvokeModelStage middleware chain did not yield a ModelStopReason. A Wrap handler must "
                    "forward the events from next_fn(context), or yield its own ModelStopReason to short-circuit."
                )

            # Write the post-stream model state back to the agent. Skipped on error
            # (exception propagates and we never reach here), matching TS semantics.
            agent._model_state = model_state_snapshot

            stop_reason, message, usage, metrics = stop_event["stop"]

            invocation_state.setdefault("request_state", {})

            # Attach metadata to the assistant message immediately so it's
            # available to all downstream consumers (hooks, events, state).
            message["metadata"] = {
                "usage": usage,
                "metrics": metrics,
            }

            if stop_reason == "tool_use" and not any("toolUse" in block for block in message["content"]):
                # Meter the chain result, which middleware may have produced without calling the terminal.
                finished_call.stop_event = stop_event
                raise EmptyToolUseException()

            after_model_call_event = AfterModelCallEvent(
                agent=agent,
                invocation_state=invocation_state,
                attempt_count=attempt_count,
                invocation_context=invocation_context,
                stop_response=AfterModelCallEvent.ModelStopResponse(
                    stop_reason=stop_reason,
                    message=message,
                ),
            )

            await agent.hooks.invoke_callbacks_async(after_model_call_event)

            # Applied after hooks so AfterModelCallEvent observers see the real model output.
            # Build a new Message rather than mutating in place so hooks that captured the
            # pre-cancel object see unmodified content; rewrite the yielded stop_event so
            # downstream readers of ``.message`` and ``event["stop"]`` see the cancel text.
            if stop_reason == "cancelled" and agent._cancel_message is not None:
                message = Message(role=message["role"], content=[{"text": agent._cancel_message}])
                stop_event._message = message
                stop_event["stop"] = (stop_reason, message, usage, metrics)

            # Check if hooks want to retry the model call
            if after_model_call_event.retry:
                agent.event_loop_metrics.update_usage(usage)
                agent.event_loop_metrics.update_metrics(metrics)
                logger.debug(
                    "stop_reason=<%s>, retry_requested=<True> | hook requested model retry",
                    stop_reason,
                )
                attempt_count = after_model_call_event._next_attempt_count()
                is_retry_attempt = True
                continue  # Retry the model call

            if stop_reason == "max_tokens":
                message = recover_message_on_max_tokens_reached(message)

            break  # Success! Break out of retry loop

        except InterruptException:
            raise
        except asyncio.CancelledError:
            finished_call.meter(agent)
            raise
        except Exception as e:
            finished_call.meter(agent)
            if raised_while_closing(e):
                # The stream is being closed: no after-model hooks, retry or stop event.
                raise
            after_model_call_event = AfterModelCallEvent(
                agent=agent,
                invocation_state=invocation_state,
                attempt_count=attempt_count,
                invocation_context=invocation_context,
                exception=e,
            )
            await agent.hooks.invoke_callbacks_async(after_model_call_event)

            # Emit backwards-compatible events if retry strategy supports it
            if (
                isinstance(agent._retry_strategy, ModelRetryStrategy)
                and agent._retry_strategy._backwards_compatible_event_to_yield
            ):
                yield agent._retry_strategy._backwards_compatible_event_to_yield

            # Check if hooks want to retry the model call
            if after_model_call_event.retry:
                logger.debug(
                    "exception=<%s>, retry_requested=<True> | hook requested model retry",
                    type(e).__name__,
                )

                attempt_count = after_model_call_event._next_attempt_count()
                is_retry_attempt = True
                continue  # Retry the model call

            # No retry requested, raise the exception
            yield ForceStopEvent(reason=e)
            raise e

    # A hook removed every toolUse block; raised outside the loop so no second AfterModelCallEvent fires.
    if stop_reason == "tool_use" and not any("toolUse" in block for block in message["content"]):
        agent.event_loop_metrics.update_usage(usage)
        agent.event_loop_metrics.update_metrics(metrics)
        no_tool_error = ValueError(
            'Model returned stop_reason "tool_use" but the response contains no toolUse block after the '
            "AfterModelCallEvent hooks ran. The reply was discarded rather than reported as a completed turn."
        )
        yield ForceStopEvent(reason=no_tool_error)
        raise no_tool_error

    try:
        # Add message in trace and mark the end of the stream messages trace
        stream_trace.add_message(message)
        stream_trace.end()

        # Add the response message to the conversation
        await agent._append_messages(
            _without_discarded_output(message, stop_reason), invocation_context=invocation_context
        )

        # Update metrics
        agent.event_loop_metrics.update_usage(usage)
        agent.event_loop_metrics.update_metrics(metrics)

    except Exception as e:
        yield ForceStopEvent(reason=e)
        logger.error("exception=<%s> | event loop cycle failed", type(e).__name__)
        logger.debug("event loop cycle failed", exc_info=True)
        raise EventLoopException(e, invocation_state["request_state"]) from e


def _without_discarded_output(message: Message, stop_reason: StopReason) -> Message:
    # Discarded partial output must not be replayed: refused output re-triggers the classifier on
    # every later turn, and schema-failed output is truncated or invalid. Keep a placeholder so the
    # history still alternates user and assistant.
    placeholder = _DISCARDED_OUTPUT_PLACEHOLDERS.get(stop_reason)
    if placeholder is None:
        return message
    return {
        "role": "assistant",
        "content": [{"text": placeholder.format(stop_reason=stop_reason)}],
        "tracking_id": _ensure_tracking_id(message),
    }


@dataclass
class _FinishedCall:
    """The call the terminal finished in one retry-loop pass, metered by the loop if something above it raises."""

    stop_event: ModelStopReason | None = None

    def meter(self, agent: "Agent") -> None:
        if self.stop_event is not None:
            agent.event_loop_metrics.update_usage(self.stop_event["stop"][2])
            agent.event_loop_metrics.update_metrics(self.stop_event["stop"][3])


def _structured_output_request(ctx: InvokeModelContext) -> "tuple[list[ToolSpec], type[BaseModel] | None]":
    """The tool specs and structured output model to send to the model serving this call.

    On the structured output retry, a provider that enforces structured output itself receives the full tool list.
    Any other provider receives only the forced tool, since it may ignore ``tool_choice``.
    """
    if ctx.structured_output_model is None or getattr(ctx.model, "_supports_structured_output", False) is True:
        return ctx.tool_specs, ctx.structured_output_model
    if not ctx.tool_choice or "tool" not in ctx.tool_choice:
        return ctx.tool_specs, None
    forced_tool = cast(ToolChoiceToolDict, ctx.tool_choice)["tool"]["name"]
    return [tool_spec for tool_spec in ctx.tool_specs if tool_spec["name"] == forced_tool], None


def _make_invoke_model_terminal(
    agent: "Agent",
    cycle_span: Any,
    tracer: Tracer,
    model_state: dict[str, Any],
    invocation_context: InvocationContext,
    finished_call: _FinishedCall,
) -> "Callable[[InvokeModelContext], AsyncGenerator[Any, None]]":
    """Create the terminal function for InvokeModelStage middleware.

    Streams against ``model_state`` (a snapshot owned by the caller) rather than
    ``agent._model_state`` directly, so middleware cannot influence model state. The
    caller writes this dict back to the agent after the chain completes successfully.
    A call adds the usage its stream reported to ``invocation_context``, even if it then raises or its consumer
    stops; such a call is also metered here, since the retry loop sees no result for it. A finished call is left in
    ``finished_call`` for the loop.
    """

    async def terminal(ctx: InvokeModelContext) -> AsyncGenerator[Any, None]:
        # Observe a linked external cancel signal before the model call so the stream's
        # first between-chunk checkpoint sees a cancellation requested by an earlier hook.
        agent._observe_cancellation()

        system_prompt_str, system_prompt_content = split_system_prompt(ctx.system_prompt)
        tool_specs, structured_output_model = _structured_output_request(ctx)

        model_id = ctx.model.config.get("model_id") if hasattr(ctx.model, "config") else None
        model_invoke_span = tracer.start_model_invoke_span(
            messages=ctx.messages,
            parent_span=cycle_span,
            model_id=model_id,
            custom_trace_attributes=agent.trace_attributes,
            system_prompt=system_prompt_str,
            system_prompt_content=system_prompt_content,
        )
        streamed_metadata: MetadataEvent | None = None
        with trace_api.use_span(model_invoke_span, end_on_exit=False):
            try:
                async with contextlib.aclosing(
                    ModelProxy(ctx.model, agent).stream(
                        ctx.messages,
                        tool_specs,
                        system_prompt_str,
                        system_prompt_content=system_prompt_content,
                        tool_choice=ctx.tool_choice,
                        invocation_state=ctx.invocation_state,
                        model_state=model_state,
                        dynamic_trailing_blocks=ctx.dynamic_trailing_blocks,
                        cancel_signal=agent._cancel_signal,
                        agent_metadata=agent._metadata,
                        structured_output_model=structured_output_model,
                        invocation_context=invocation_context,
                    )
                ) as model_stream:
                    async for event in model_stream:
                        if isinstance(event, ModelStreamChunkEvent) and "metadata" in event.chunk:
                            streamed_metadata = event.chunk["metadata"]
                        elif isinstance(event, ModelStopReason):
                            streamed_metadata = None
                            finished_call.stop_event = event
                        yield event

                stop_reason, message, usage, metrics = event["stop"]
                tracer.end_model_invoke_span(model_invoke_span, message, usage, metrics, stop_reason)
            except Exception as e:
                tracer.end_span_with_error(model_invoke_span, str(e), e)
                raise
            except BaseException as cancellation:
                tracer.end_span_with_cancellation(model_invoke_span, cancellation)
                raise
            finally:
                # Set only for a call that reported usage and did not finish: the provider already spent it.
                if streamed_metadata is not None:
                    usage, metrics = extract_usage_metrics(streamed_metadata)
                    agent.event_loop_metrics.update_usage(usage)
                    agent.event_loop_metrics.update_metrics(metrics)

    return terminal


async def _append_cancelled_tool_results(
    agent: "Agent", message: Message, tool_results: list[ToolResult], invocation_context: InvocationContext
) -> None:
    """Append the toolResult message for a tool batch that was cancelled while its tools were running.

    Tools that finished keep their real results. The others get the placeholder that the next invocation would otherwise
    add for every tool in the batch.
    """
    if agent._interrupt_state.activated:
        # The next resume closes the toolUse message; keep finished results so it doesn't rerun them.
        agent._interrupt_state.set_pending_tool_results(tool_results)
        return

    results_by_id = {result["toolUseId"]: result for result in tool_results}
    content: list[ContentBlock] = []
    for block in message["content"]:
        if "toolUse" in block:
            tool_use_id = block["toolUse"]["toolUseId"]
            if tool_use_id in results_by_id:
                content.append({"toolResult": results_by_id[tool_use_id]})
            else:
                content.extend(generate_missing_tool_result_content([tool_use_id]))
    # Unlike a normal batch, this is saved before AfterToolsEvent, whose message has no placeholders.
    try:
        await agent._append_messages({"role": "user", "content": content}, invocation_context=invocation_context)
    except Exception:
        # Never replace the cancellation with an error from a message hook.
        logger.exception("tool_count=<%d> | failed to record the tool results of a cancelled tool batch", len(content))


async def _close_batch_on_cancel(
    agent: "Agent",
    message: Message,
    tool_results: list[ToolResult],
    tool_events: AsyncGenerator[TypedEvent, None],
    invocation_context: InvocationContext,
) -> AsyncGenerator[TypedEvent, None]:
    """Forward the events of a tool batch, recording its tool results if the batch is cancelled."""
    try:
        async with contextlib.aclosing(tool_events):
            async for tool_event in tool_events:
                yield tool_event
    except asyncio.CancelledError:
        await _append_cancelled_tool_results(agent, message, tool_results, invocation_context)
        raise


async def _stop_for_interrupts(
    agent: "Agent",
    message: Message,
    tool_results: list[ToolResult],
    interrupts: list["Interrupt"],
    cycle_start_time: float,
    cycle_trace: Trace,
    cycle_span: Any,
    invocation_state: dict[str, Any],
    tracer: Tracer,
    structured_output_result: "BaseModel | None" = None,
) -> AsyncGenerator[TypedEvent, None]:
    """Persist interrupt state and emit the interrupt stop event.

    Shared by both the pre-execution and post-execution interrupt paths
    so interrupt persistence logic lives in one place.
    """
    # Session state stored on AfterInvocationEvent.
    agent._interrupt_state.pending_tool_execution = PendingToolExecution(
        assistant_message=message,
        completed_tool_results=tool_results,
    )
    agent._interrupt_state.activate()

    agent.event_loop_metrics.end_cycle(cycle_start_time, cycle_trace)
    yield EventLoopStopEvent(
        "interrupt",
        message,
        agent.event_loop_metrics,
        invocation_state["request_state"],
        interrupts,
        structured_output=structured_output_result,
    )
    # End the cycle span before yielding the recursive cycle.
    if cycle_span:
        tracer.end_event_loop_cycle_span(span=cycle_span, message=message)


async def _handle_tool_execution(
    stop_reason: StopReason,
    message: Message,
    agent: "Agent",
    cycle_trace: Trace,
    cycle_span: Any,
    cycle_start_time: float,
    invocation_state: dict[str, Any],
    tracer: Tracer,
    structured_output_context: StructuredOutputContext,
    invocation_context: InvocationContext,
) -> AsyncGenerator[TypedEvent, None]:
    """Handles the execution of tools requested by the model during an event loop cycle.

    Args:
        stop_reason: The reason the model stopped generating.
        message: The message from the model that may contain tool use requests.
        agent: Agent for which tools are being executed.
        cycle_trace: Trace object for the current event loop cycle.
        cycle_span: Span object for tracing the cycle (type may vary).
        cycle_start_time: Start time of the current cycle.
        invocation_state: Additional keyword arguments, including request state.
        tracer: Tracer instance for span management.
        structured_output_context: Optional context for structured output management.
        invocation_context: The request the tool calls belong to.

    Yields:
        Tool stream events along with events yielded from a recursive call to the event loop. The last event is a tuple
        containing:
            - The stop reason,
            - The updated message,
            - The updated event loop metrics,
            - The updated request state.
    """
    tool_uses: list[ToolUse] = [content["toolUse"] for content in message["content"] if "toolUse" in content]
    tool_results: list[ToolResult] = []

    # Merge tool results from a resumed tool interrupt.
    pending_tool_execution = agent._interrupt_state.pending_tool_execution
    if agent._interrupt_state.activated and pending_tool_execution is not None:
        tool_results.extend(pending_tool_execution.completed_tool_results)

        # Filter to only the interrupted tools when resuming from interrupt (tool uses without results)
        tool_use_ids = {tool_result["toolUseId"] for tool_result in tool_results}
        tool_uses = [tool_use for tool_use in tool_uses if tool_use["toolUseId"] not in tool_use_ids]

    before_tools_event = BeforeToolsEvent(
        agent=agent,
        message=message,
        invocation_state=invocation_state,
        invocation_context=invocation_context,
    )
    before_tools_event, interrupts = await agent.hooks.invoke_callbacks_async(before_tools_event)

    if interrupts:
        async with contextlib.aclosing(
            _stop_for_interrupts(
                agent,
                message,
                tool_results,
                interrupts,
                cycle_start_time,
                cycle_trace,
                cycle_span,
                invocation_state,
                tracer,
            )
        ) as interrupt_events:
            async for interrupt_event in interrupt_events:
                yield interrupt_event
        return

    cancel_message = None
    if before_tools_event.cancel:
        cancel_message = (
            before_tools_event.cancel if isinstance(before_tools_event.cancel, str) else "Tool cancelled by hook"
        )
    elif agent._observe_cancellation():
        cancel_message = "Tool execution cancelled"

    structured_output_result = None
    tool_batch_completed = False
    after_tools_exception: Exception | None = None
    try:
        if cancel_message:
            logger.debug("tool_count=<%d> | cancellation detected before tool execution", len(tool_uses))
            for tool_use in tool_uses:
                cancel_result: ToolResult = {
                    "toolUseId": tool_use["toolUseId"],
                    "status": "error",
                    "content": [{"text": cancel_message}],
                }
                tool_results.append(cancel_result)
                yield ToolResultEvent(cancel_result)
        else:
            pending_tool_use_ids = {tool_use["toolUseId"] for tool_use in tool_uses}
            validated_tool_uses: list[ToolUse] = []
            validation_results: list[ToolResult] = []
            invalid_tool_use_ids: list[str] = []
            validate_and_prepare_tools(message, validated_tool_uses, validation_results, invalid_tool_use_ids)
            tool_uses = [
                tool_use
                for tool_use in validated_tool_uses
                if tool_use["toolUseId"] in pending_tool_use_ids and tool_use["toolUseId"] not in invalid_tool_use_ids
            ]
            tool_results.extend(result for result in validation_results if result["toolUseId"] in pending_tool_use_ids)

            tool_events = agent.tool_executor._execute(
                agent,
                tool_uses,
                tool_results,
                cycle_trace,
                cycle_span,
                invocation_state,
                structured_output_context,
                **_invocation_context_kwargs(agent.tool_executor._execute, invocation_context),
            )
            async with contextlib.aclosing(
                _close_batch_on_cancel(agent, message, tool_results, tool_events, invocation_context)
            ) as batch_events:
                async for tool_event in batch_events:
                    if isinstance(tool_event, ToolInterruptEvent):
                        interrupts.extend(tool_event["tool_interrupt_event"]["interrupts"])

                    yield tool_event

            if structured_output_context.is_enabled:
                if structured_output_result := structured_output_context.extract_result(tool_uses):
                    yield StructuredOutputEvent(structured_output=structured_output_result)
                    structured_output_context.stop_loop = True
        tool_batch_completed = True
    finally:
        # Always pair BeforeToolsEvent with AfterToolsEvent, even on cancel/interrupt/error paths.
        tool_result_message: Message = {
            "role": "user",
            "content": [{"toolResult": result} for result in tool_results],
        }
        after_tools_event = AfterToolsEvent(
            agent=agent,
            message=tool_result_message,
            invocation_state=invocation_state,
            invocation_context=invocation_context,
        )
        try:
            after_tools_event, _ = await agent.hooks.invoke_callbacks_async(after_tools_event)
        except Exception as exception:
            # Persist pending interrupts before re-raising so they aren't lost.
            if interrupts:
                agent._interrupt_state.pending_tool_execution = PendingToolExecution(
                    assistant_message=message,
                    completed_tool_results=tool_results,
                )
                agent._interrupt_state.activate()
            if interrupts or not tool_batch_completed:
                raise
            # Completed batch: defer the hook error until the ToolResult is appended, so resuming
            # doesn't re-run tools with side effects (#4338).
            after_tools_exception = exception

    invocation_state["event_loop_parent_cycle_id"] = invocation_state["event_loop_cycle_id"]

    if interrupts:
        async with contextlib.aclosing(
            _stop_for_interrupts(
                agent,
                message,
                tool_results,
                interrupts,
                cycle_start_time,
                cycle_trace,
                cycle_span,
                invocation_state,
                tracer,
                structured_output_result,
            )
        ) as interrupt_events:
            async for interrupt_event in interrupt_events:
                yield interrupt_event
        return

    # Reset interrupt state if tools ran so the next cycle starts clean.
    if not agent._observe_cancellation():
        agent._interrupt_state.end_tool_cycle()
        _record_structured_output_tool_failure(structured_output_context, message, tool_results, invocation_context)
    # Update stored results so replay filter skips already-executed tools on next resume.
    elif cancel_message is None:
        agent._interrupt_state.set_pending_tool_results(tool_results)

    try:
        await agent._append_messages(tool_result_message, invocation_context=invocation_context)
    except Exception as append_error:
        # Keep the append error's own cause; attach the deferred hook error as a note.
        if after_tools_exception is not None:
            add_exception_note(append_error, f"AfterToolsEvent hook also failed: {after_tools_exception!r}")
        raise

    if after_tools_exception is not None:
        raise after_tools_exception

    yield ToolResultMessageEvent(message=tool_result_message)

    agent.event_loop_metrics.end_cycle(cycle_start_time, cycle_trace)

    # Hook requested halt: exit without calling the model again.
    if after_tools_event.end_turn:
        end_turn_value = after_tools_event.end_turn
        if isinstance(end_turn_value, list):
            end_turn_content = list(end_turn_value)
        elif isinstance(end_turn_value, str):
            end_turn_content = [{"text": end_turn_value}]
        else:
            end_turn_content = [{"text": "Turn ended early by hook after tool execution"}]
        end_turn_message: Message = {"role": "assistant", "content": end_turn_content}
        await agent._append_messages(end_turn_message, invocation_context=invocation_context)
        if cycle_span:
            tracer.end_event_loop_cycle_span(
                span=cycle_span, message=end_turn_message, tool_result_message=tool_result_message
            )
        yield EventLoopStopEvent(
            "end_turn",
            end_turn_message,
            agent.event_loop_metrics,
            invocation_state["request_state"],
            structured_output=structured_output_result,
        )
        return

    # Explicit cancel wins over structured-output stop so its terminal message is honored.
    if agent._deferred_cancel or agent._observe_cancellation():
        if agent._cancel_message is not None:
            message = {"role": "assistant", "content": [{"text": agent._cancel_message}]}
            await agent._append_messages(message, invocation_context=invocation_context)
        if cycle_span:
            tracer.end_event_loop_cycle_span(span=cycle_span, message=message, tool_result_message=tool_result_message)
        yield EventLoopStopEvent(
            "cancelled",
            message,
            agent.event_loop_metrics,
            invocation_state["request_state"],
            structured_output=structured_output_result,
        )
        return

    # Deprecated path: the pre-0019 stop tool wrote this flag into user-owned
    # invocation_state. Honor it with a warning so existing callers keep working
    # until they migrate to agent.cancel(after_current_tools=True).
    if invocation_state["request_state"].get("stop_event_loop", False):
        warnings.warn(
            "request_state['stop_event_loop'] is deprecated; call agent.cancel(after_current_tools=True) instead.",
            DeprecationWarning,
            stacklevel=2,
        )
        if cycle_span:
            tracer.end_event_loop_cycle_span(span=cycle_span, message=message, tool_result_message=tool_result_message)
        yield EventLoopStopEvent(
            stop_reason,
            message,
            agent.event_loop_metrics,
            invocation_state["request_state"],
            structured_output=structured_output_result,
        )
        return

    if structured_output_context.stop_loop:
        if cycle_span:
            tracer.end_event_loop_cycle_span(span=cycle_span, message=message, tool_result_message=tool_result_message)
        yield EventLoopStopEvent(
            stop_reason,
            message,
            agent.event_loop_metrics,
            invocation_state["request_state"],
            structured_output=structured_output_result,
        )
        return

    # End the cycle span before the checkpoint pause or the recursive cycle.
    if cycle_span:
        tracer.end_event_loop_cycle_span(span=cycle_span, message=message, tool_result_message=tool_result_message)

    # Emit after_tools checkpoint. Only fires on tool_use cycles: a model that
    # returns end_turn first never reaches this branch.
    if agent._checkpointing:
        cycle_index = agent._checkpoint_cycle_index
        agent._checkpoint_cycle_index = cycle_index + 1
        yield _build_checkpoint_stop_event(
            agent=agent,
            position="after_tools",
            cycle_index=cycle_index,
            message=message,
            request_state=invocation_state["request_state"],
        )
        return

    events = recurse_event_loop(
        agent=agent,
        invocation_state=invocation_state,
        structured_output_context=structured_output_context,
        invocation_context=invocation_context,
    )
    async with contextlib.aclosing(events):
        async for event in events:
            yield event
