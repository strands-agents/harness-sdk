import asyncio

import pytest

import strands
from strands.hooks import AfterToolCallEvent, BeforeToolCallEvent
from strands.interrupt import Interrupt
from strands.tools.executors import ConcurrentToolExecutor
from strands.tools.structured_output._structured_output_context import StructuredOutputContext
from strands.types._events import ToolInterruptEvent, ToolResultEvent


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


@pytest.mark.asyncio
async def test_concurrent_executor_runs_same_group_calls_in_request_order(
    executor, agent, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context, alist
):
    checkpoints = []

    @strands.tool(name="first_file_tool", concurrency_group="filesystem")
    async def first_file_tool():
        checkpoints.append("first_start")
        await asyncio.sleep(0.05)
        checkpoints.append("first_end")
        return "first"

    @strands.tool(name="second_file_tool", concurrency_group="filesystem")
    async def second_file_tool():
        checkpoints.append("second_start")
        return "second"

    agent.tool_registry.register_tool(first_file_tool)
    agent.tool_registry.register_tool(second_file_tool)

    tool_uses = [
        {"name": "first_file_tool", "toolUseId": "1", "input": {}},
        {"name": "second_file_tool", "toolUseId": "2", "input": {}},
    ]
    stream = executor._execute(
        agent, tool_uses, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context
    )
    await alist(stream)

    tru_checkpoints = checkpoints
    exp_checkpoints = ["first_start", "first_end", "second_start"]
    assert tru_checkpoints == exp_checkpoints

    tru_result_ids = [result["toolUseId"] for result in tool_results]
    exp_result_ids = ["1", "2"]
    assert tru_result_ids == exp_result_ids


@pytest.mark.asyncio
async def test_concurrent_executor_runs_ungrouped_call_alongside_a_group(
    executor, agent, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context, alist
):
    gate = asyncio.Event()

    @strands.tool(name="gated_file_tool", concurrency_group="filesystem")
    async def gated_file_tool():
        await asyncio.wait_for(gate.wait(), timeout=1)
        return "gated"

    @strands.tool(name="gate_opener_tool")
    async def gate_opener_tool():
        gate.set()
        return "opened"

    agent.tool_registry.register_tool(gated_file_tool)
    agent.tool_registry.register_tool(gate_opener_tool)

    tool_uses = [
        {"name": "gated_file_tool", "toolUseId": "1", "input": {}},
        {"name": "gate_opener_tool", "toolUseId": "2", "input": {}},
    ]
    stream = executor._execute(
        agent, tool_uses, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context
    )
    await alist(stream)

    tru_statuses = {result["toolUseId"]: result["status"] for result in tool_results}
    exp_statuses = {"1": "success", "2": "success"}
    assert tru_statuses == exp_statuses


@pytest.mark.asyncio
async def test_concurrent_executor_interrupt_stops_remaining_group_calls(
    executor, agent, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context, alist
):
    ran = []

    @strands.tool(name="interrupted_file_tool", concurrency_group="filesystem")
    def interrupted_file_tool():
        ran.append("interrupted_file_tool")
        return "never"

    @strands.tool(name="follower_file_tool", concurrency_group="filesystem")
    def follower_file_tool():
        ran.append("follower_file_tool")
        return "follower"

    agent.tool_registry.register_tool(interrupted_file_tool)
    agent.tool_registry.register_tool(follower_file_tool)

    def interrupt_callback(event):
        if event.tool_use["name"] == interrupted_file_tool.tool_name:
            event.interrupt("test_name", "test reason")

    agent.hooks.add_callback(BeforeToolCallEvent, interrupt_callback)

    tool_uses = [
        {"name": "interrupted_file_tool", "toolUseId": "1", "input": {}},
        {"name": "follower_file_tool", "toolUseId": "2", "input": {}},
        {"name": "weather_tool", "toolUseId": "3", "input": {}},
    ]
    stream = executor._execute(
        agent, tool_uses, tool_results, cycle_trace, cycle_span, invocation_state, structured_output_context
    )
    events = await alist(stream)

    assert "follower_file_tool" not in ran

    tru_interrupted_ids = [event.tool_use_id for event in events if isinstance(event, ToolInterruptEvent)]
    exp_interrupted_ids = ["1"]
    assert tru_interrupted_ids == exp_interrupted_ids

    tru_result_ids = [result["toolUseId"] for result in tool_results]
    exp_result_ids = ["3"]
    assert tru_result_ids == exp_result_ids
