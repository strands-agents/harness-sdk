import asyncio
import unittest.mock

import pytest

import strands
from strands.hooks import AfterToolCallEvent, BeforeToolCallEvent
from strands.interrupt import Interrupt
from strands.tools.executors import ConcurrentToolExecutor
from strands.tools.structured_output._structured_output_context import StructuredOutputContext
from strands.types._events import ToolInterruptEvent, ToolResultEvent
from strands.types.tools import ToolContext


@pytest.fixture
def executor():
    return ConcurrentToolExecutor()


@pytest.fixture
def structured_output_context():
    return StructuredOutputContext(structured_output_model=None)


@pytest.mark.asyncio
async def test_concurrent_executor_execute(
    executor, agent, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context, alist
):
    tool_uses = [
        {"name": "weather_tool", "toolUseId": "1", "input": {}},
        {"name": "temperature_tool", "toolUseId": "2", "input": {}},
    ]
    stream = executor._execute(
        agent, tool_uses, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context
    )

    tru_events = sorted(await alist(stream), key=lambda event: event.tool_use_id)
    exp_events = [
        ToolResultEvent({"toolUseId": "1", "status": "success", "content": [{"text": "sunny"}]}),
        ToolResultEvent({"toolUseId": "2", "status": "success", "content": [{"text": "75F"}]}),
    ]
    assert tru_events == exp_events

    tru_results = sorted(tool_results, key=lambda result: result.get("toolUseId"))
    exp_results = [exp_events[0].tool_result, exp_events[1].tool_result]
    assert tru_results == exp_results


@pytest.mark.asyncio
async def test_concurrent_executor_preserves_tool_use_result_order(
    executor, agent, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context, alist
):
    @strands.tool(name="slow_order_tool")
    async def slow_order_tool():
        await asyncio.sleep(0.05)
        return "slow"

    @strands.tool(name="fast_order_tool")
    async def fast_order_tool():
        return "fast"

    agent.tool_registry.register_tool(slow_order_tool)
    agent.tool_registry.register_tool(fast_order_tool)

    tool_uses = [
        {"name": "slow_order_tool", "toolUseId": "slow", "input": {}},
        {"name": "fast_order_tool", "toolUseId": "fast", "input": {}},
    ]
    stream = executor._execute(
        agent, tool_uses, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context
    )

    await alist(stream)

    assert [result["toolUseId"] for result in tool_results] == ["slow", "fast"]


@pytest.mark.asyncio
async def test_concurrent_executor_interrupt(
    executor, agent, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context, alist
):
    interrupt = Interrupt(
        id="v1:before_tool_call:test_tool_id_1:78714d6c-613c-5cf4-bf25-7037569941f9",
        name="test_name",
        reason="test reason",
    )

    def interrupt_callback(event):
        if event.tool_use["name"] == "weather_tool":
            event.interrupt("test_name", "test reason")

    agent.hooks.add_callback(BeforeToolCallEvent, interrupt_callback)

    tool_uses = [
        {"name": "weather_tool", "toolUseId": "test_tool_id_1", "input": {}},
        {"name": "temperature_tool", "toolUseId": "test_tool_id_2", "input": {}},
    ]

    stream = executor._execute(
        agent, tool_uses, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context
    )

    tru_events = sorted(await alist(stream), key=lambda event: event.tool_use_id)
    exp_events = [
        ToolInterruptEvent(tool_uses[0], [interrupt]),
        ToolResultEvent({"toolUseId": "test_tool_id_2", "status": "success", "content": [{"text": "75F"}]}),
    ]
    assert tru_events == exp_events

    tru_results = tool_results
    exp_results = [exp_events[1].tool_result]
    assert tru_results == exp_results


@pytest.mark.asyncio
async def test_concurrent_executor_reraises_exceptions(
    executor, agent, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context, alist
):
    """Test that hook re-raised exceptions propagate and cancel remaining tasks."""

    def reraise_callback(event):
        if event.exception is not None:
            raise event.exception

    agent.hooks.add_callback(AfterToolCallEvent, reraise_callback)

    tool_uses = [
        {"name": "exception_tool", "toolUseId": "1", "input": {}},
        {"name": "slow_tool", "toolUseId": "2", "input": {}},
    ]

    stream = executor._execute(
        agent, tool_uses, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context
    )

    with pytest.raises(RuntimeError, match="Tool error"):
        await alist(stream)

    assert tool_results == []


class Abort(BaseException):
    pass


def raising_tool(exception):
    @strands.tool(name="raise_tool")
    def func():
        pass

    async def mock_stream(_tool_use, _invocation_state):
        raise exception
        yield  # make generator

    func.stream = mock_stream
    return func


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "exception",
    [Abort("stop"), asyncio.CancelledError()],
    ids=["base_exception", "cancelled_error"],
)
async def test_concurrent_executor_propagates_base_exception(
    exception,
    executor,
    agent,
    tool_results,
    cycle_trace,
    cycle_span,
    invocation_state,
    structured_output_context,
    alist,
):
    # guards against a BaseException raised by a tool being dropped (#4713)
    agent.tool_registry.register_tool(raising_tool(exception))

    tool_uses = [{"name": "raise_tool", "toolUseId": "1", "input": {}}]
    stream = executor._execute(
        agent, tool_uses, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context
    )

    with pytest.raises(type(exception)):
        await alist(stream)

    assert tool_results == []


@pytest.mark.asyncio
async def test_concurrent_executor_base_exception_cancels_running_tools(
    executor,
    agent,
    tool_results,
    cycle_trace,
    cycle_span,
    invocation_state,
    structured_output_context,
    alist,
):
    # guards against a BaseException raised by a tool being dropped (#4713)
    agent.tool_registry.register_tool(raising_tool(Abort("stop")))

    tool_uses = [
        {"name": "slow_tool", "toolUseId": "1", "input": {}},
        {"name": "raise_tool", "toolUseId": "2", "input": {}},
    ]
    stream = executor._execute(
        agent, tool_uses, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context
    )

    with pytest.raises(Abort):
        await asyncio.wait_for(alist(stream), timeout=1)

    assert tool_results == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("exception", "exp_results"),
    [
        (Abort("stop"), []),
        (asyncio.CancelledError(), [{"toolUseId": "1", "status": "success", "content": [{"text": "sunny"}]}]),
    ],
    ids=["base_exception_discards", "cancelled_error_keeps"],
)
async def test_concurrent_executor_base_exception_completed_results(
    exception,
    exp_results,
    executor,
    agent,
    tool_results,
    cycle_trace,
    cycle_span,
    invocation_state,
    structured_output_context,
):
    # guards against a BaseException raised by a tool being dropped (#4713); a tool's CancelledError
    # is handled as a cancelled batch, which keeps finished results
    weather_received = asyncio.Event()

    @strands.tool(name="late_raise_tool")
    async def late_raise_tool():
        await weather_received.wait()
        raise exception

    agent.tool_registry.register_tool(late_raise_tool)

    tool_uses = [
        {"name": "weather_tool", "toolUseId": "1", "input": {}},
        {"name": "late_raise_tool", "toolUseId": "2", "input": {}},
    ]
    stream = executor._execute(
        agent, tool_uses, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context
    )

    tru_events = []

    async def consume():
        async for event in stream:
            tru_events.append(event)
            weather_received.set()

    with pytest.raises(type(exception)):
        await asyncio.wait_for(consume(), timeout=1)

    exp_events = [ToolResultEvent({"toolUseId": "1", "status": "success", "content": [{"text": "sunny"}]})]
    assert tru_events == exp_events
    assert tool_results == exp_results


@pytest.mark.asyncio
async def test_concurrent_executor_cancellation_cancels_running_tools(
    executor, agent, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context, alist
):
    tool_uses = [
        {"name": "slow_tool", "toolUseId": "1", "input": {}},
        {"name": "slow_tool", "toolUseId": "2", "input": {}},
    ]
    stream = executor._execute(
        agent, tool_uses, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context
    )

    create_task = asyncio.create_task
    tool_tasks = []

    def record_task(coro, **kwargs):
        task = create_task(coro, **kwargs)
        tool_tasks.append(task)
        return task

    consumer = asyncio.create_task(alist(stream))
    with unittest.mock.patch.object(asyncio, "create_task", side_effect=record_task):
        await asyncio.sleep(0.05)
    consumer.cancel()

    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(consumer, timeout=1)

    assert len(tool_tasks) == 2
    assert all(task.cancelled() for task in tool_tasks)
    assert tool_results == []


@pytest.mark.asyncio
async def test_concurrent_executor_cancel_keeps_finished_results_in_request_order(
    executor, agent, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context
):
    tool_uses = [
        {"name": "slow_tool", "toolUseId": "1", "input": {}},
        {"name": "weather_tool", "toolUseId": "2", "input": {}},
        {"name": "temperature_tool", "toolUseId": "3", "input": {}},
    ]
    stream = executor._execute(
        agent, tool_uses, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context
    )

    # Consume one result; the other fast tool's result waits in the queue until the cancel drains it.
    first_event = await anext(stream)
    await asyncio.sleep(0.05)
    with pytest.raises(asyncio.CancelledError):
        await stream.athrow(asyncio.CancelledError())

    assert isinstance(first_event, ToolResultEvent)
    tru_results = tool_results
    exp_results = [
        {"toolUseId": "2", "status": "success", "content": [{"text": "sunny"}]},
        {"toolUseId": "3", "status": "success", "content": [{"text": "75F"}]},
    ]
    assert tru_results == exp_results


@pytest.mark.parametrize("fail_fast_tool", [False, True])
@pytest.mark.asyncio
async def test_concurrent_executor_keeps_compat_keys_until_all_tools_finish(
    executor, agent, tool_results, cycle_trace, cycle_span, structured_output_context, fail_fast_tool, alist
):
    """Concurrent tools keep compat keys until the last concurrent task exits, then clean up."""
    compat_keys = ("model", "messages", "system_prompt", "tool_config")
    fast_after_hook_done = asyncio.Event()
    slow_keys_after_fast_exited: dict[str, bool] = {}

    @strands.tool(name="fast_tool", context=True)
    async def fast_tool(tool_context: ToolContext) -> str:
        tool_context.invocation_state["from_fast"] = True
        if fail_fast_tool:
            raise RuntimeError("boom")
        return "fast"

    @strands.tool(name="slow_tool", context=True)
    async def slow_tool(tool_context: ToolContext) -> str:
        await fast_after_hook_done.wait()
        await asyncio.sleep(0)
        slow_keys_after_fast_exited.update({k: k in tool_context.invocation_state for k in compat_keys})
        tool_context.invocation_state["from_slow"] = True
        return "slow"

    agent.tool_registry.register_tool(fast_tool)
    agent.tool_registry.register_tool(slow_tool)

    def _on_after_tool(event: AfterToolCallEvent) -> None:
        if event.tool_use["name"] == "fast_tool":
            fast_after_hook_done.set()

    agent.hooks.add_callback(AfterToolCallEvent, _on_after_tool)

    invocation_state: dict[str, object] = {"user_key": "abc"}
    tool_uses = [
        {"name": "fast_tool", "toolUseId": "1", "input": {}},
        {"name": "slow_tool", "toolUseId": "2", "input": {}},
    ]

    await alist(
        executor._execute(
            agent, tool_uses, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context
        )
    )

    assert slow_keys_after_fast_exited == {k: True for k in compat_keys}
    assert all(k not in invocation_state for k in compat_keys)
    assert invocation_state["agent"] is agent
    assert invocation_state["user_key"] == "abc"
    assert invocation_state["from_fast"] is True
    assert invocation_state["from_slow"] is True
