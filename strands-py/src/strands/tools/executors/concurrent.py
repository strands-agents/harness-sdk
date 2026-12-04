"""Concurrent tool executor implementation."""

import asyncio
from collections.abc import AsyncGenerator
from typing import TYPE_CHECKING, Any

from typing_extensions import override

from ...telemetry.metrics import Trace
from ...types._events import ToolInterruptEvent, ToolResultEvent, TypedEvent
from ...types.tools import ToolResult, ToolUse
from ._executor import ToolExecutor, _lookup_tool

if TYPE_CHECKING:  # pragma: no cover
    from ...agent import Agent
    from ...agent.invocation_context import InvocationContext
    from ..structured_output._structured_output_context import StructuredOutputContext

_Lane = list[tuple[int, ToolUse]]


class ConcurrentToolExecutor(ToolExecutor):
    """Concurrent tool executor.

    Every tool call in a turn runs in parallel, except calls whose tools share an
    ``AgentTool.concurrency_group``: those contend on one shared resource, so they run one at a
    time, in request order, while the rest of the turn proceeds concurrently.
    """

    @override
    async def _execute(
        self,
        agent: "Agent",
        tool_uses: list[ToolUse],
        tool_results: list[ToolResult],
        cycle_trace: Trace,
        cycle_span: Any,
        invocation_state: dict[str, Any],
        structured_output_context: "StructuredOutputContext | None" = None,
        invocation_context: "InvocationContext | None" = None,
    ) -> AsyncGenerator[TypedEvent, None]:
        """Execute tools concurrently, serializing calls that share a concurrency group.

        Args:
            agent: The agent for which tools are being executed.
            tool_uses: Metadata and inputs for the tools to be executed.
            tool_results: List of tool results from each tool execution.
            cycle_trace: Trace object for the current event loop cycle.
            cycle_span: Span object for tracing the cycle.
            invocation_state: Context for the tool invocation.
            structured_output_context: Context for structured output handling.
            invocation_context: The request the tool calls belong to, handed to each tool's
                ``ToolContext``.

        Yields:
            Events from the tool execution stream.
        """
        lanes = _partition(agent, tool_uses)
        task_queue: asyncio.Queue[tuple[int, int, Any]] = asyncio.Queue()
        lane_events = [asyncio.Event() for _ in lanes]
        task_results: list[list[ToolResult]] = [[] for _ in tool_uses]
        completed_results: dict[int, ToolResult] = {}
        stop_event = object()

        tasks = []
        try:
            for lane_id, lane in enumerate(lanes):
                tasks.append(
                    asyncio.create_task(
                        self._lane(
                            agent,
                            lane,
                            task_results,
                            cycle_trace,
                            cycle_span,
                            invocation_state,
                            lane_id,
                            task_queue,
                            lane_events[lane_id],
                            stop_event,
                            structured_output_context,
                            invocation_context,
                        )
                    )
                )

            task_count = len(tasks)
            while task_count:
                lane_id, index, event = await task_queue.get()
                if event is stop_event:
                    task_count -= 1
                    continue

                if isinstance(event, Exception):
                    raise event

                if isinstance(event, ToolResultEvent):
                    completed_results[index] = event.tool_result
                yield event
                lane_events[lane_id].set()
            for results in task_results:
                tool_results.extend(results)
        except asyncio.CancelledError:
            # The batch was cancelled. A task adds to task_results only after its last event is consumed, so report
            # finished tools from their result events instead, including results still in the queue.
            while not task_queue.empty():
                _, index, event = task_queue.get_nowait()
                if isinstance(event, ToolResultEvent):
                    completed_results[index] = event.tool_result
            tool_results.extend(completed_results[index] for index in sorted(completed_results))
            raise
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _lane(
        self,
        agent: "Agent",
        lane: _Lane,
        task_results: list[list[ToolResult]],
        cycle_trace: Trace,
        cycle_span: Any,
        invocation_state: dict[str, Any],
        lane_id: int,
        task_queue: asyncio.Queue,
        lane_event: asyncio.Event,
        stop_event: object,
        structured_output_context: "StructuredOutputContext | None",
        invocation_context: "InvocationContext | None" = None,
    ) -> None:
        """Run a lane's tool calls in request order and put their events in the task queue.

        Most lanes hold one call, which keeps the one-task-per-call behavior. A lane holding a
        concurrency group runs its calls sequentially, and an interrupt raised by one call stops
        the lane's remaining calls, mirroring the sequential executor.

        Args:
            agent: The agent executing the tools.
            lane: Request-ordered (index, tool use) pairs whose executions must not overlap.
            task_results: Per-call result slots, indexed like the original tool uses.
            cycle_trace: Trace object for the current event loop cycle.
            cycle_span: Span object for tracing the cycle.
            invocation_state: Context for tool execution.
            lane_id: Unique identifier for this lane.
            task_queue: Queue to put tool events into.
            lane_event: Event to signal when the lane can continue streaming.
            stop_event: Sentinel object to signal lane completion.
            structured_output_context: Context for structured output handling.
            invocation_context: The request the tool calls belong to.
        """
        index = lane[0][0]
        try:
            for index, tool_use in lane:
                interrupted = False
                events = ToolExecutor._stream_with_trace(
                    agent,
                    tool_use,
                    task_results[index],
                    cycle_trace,
                    cycle_span,
                    invocation_state,
                    structured_output_context,
                    invocation_context=invocation_context,
                )
                async for event in events:
                    if isinstance(event, ToolInterruptEvent):
                        interrupted = True

                    task_queue.put_nowait((lane_id, index, event))
                    await lane_event.wait()
                    lane_event.clear()

                if interrupted:
                    break

        except Exception as exception:
            task_queue.put_nowait((lane_id, index, exception))

        finally:
            task_queue.put_nowait((lane_id, index, stop_event))


def _partition(agent: "Agent", tool_uses: list[ToolUse]) -> list[_Lane]:
    """Partition a turn's tool calls into lanes that may run concurrently with one another.

    Each call gets its own lane, except calls whose tools share a ``concurrency_group``: those
    join one lane in request order. The group resolves from the tool the model requested, before
    any hook renames or reroutes the call; a call that names no registered tool has no group, and
    its own lane surfaces the standard unknown-tool error.

    Args:
        agent: The agent whose registry resolves each requested tool.
        tool_uses: Metadata and inputs for the tools to be executed, in request order.

    Returns:
        Lanes in first-appearance order, each holding its calls in request order.
    """
    lanes: list[_Lane] = []
    group_lanes: dict[str, _Lane] = {}
    for index, tool_use in enumerate(tool_uses):
        tool = _lookup_tool(agent, tool_use["name"])
        group = tool.concurrency_group if tool is not None else None
        if group is None:
            lanes.append([(index, tool_use)])
            continue

        lane = group_lanes.get(group)
        if lane is None:
            lane = []
            group_lanes[group] = lane
            lanes.append(lane)
        lane.append((index, tool_use))
    return lanes
