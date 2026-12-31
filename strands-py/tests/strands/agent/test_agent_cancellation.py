"""Tests for agent cancellation functionality using agent.cancel() API."""

import asyncio
import threading
import time
from unittest.mock import ANY

import pytest

from strands import Agent, LocalAgent, ToolContext, tool
from strands.hooks import (
    AfterInvocationEvent,
    AfterModelCallEvent,
    BeforeInvocationEvent,
    BeforeModelCallEvent,
    BeforeToolCallEvent,
    BeforeToolsEvent,
)
from strands.tools.executors import ConcurrentToolExecutor, SequentialToolExecutor
from strands.types.agent import ConcurrentInvocationMode
from tests.fixtures.mocked_model_provider import MockedModelProvider

# Default agent response for simple tests
DEFAULT_RESPONSE = {
    "role": "assistant",
    "content": [{"text": "Hello! How can I help you?"}],
}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cancel_kwargs",
    [{}, {"message": "x"}, {"after_current_tools": True}, {"message": "x", "after_current_tools": True}],
)
async def test_agent_cancel_on_idle_agent_is_noop(cancel_kwargs):
    """Regression test for issue #2156: cancelling while the agent is idle must not
    affect the next invocation, which runs to completion.
    """

    @tool
    def noop() -> str:
        """Do nothing."""
        return "ran"

    agent = Agent(model=MockedModelProvider([_tool_use_message(("t1", "noop", {})), DEFAULT_RESPONSE]), tools=[noop])

    agent.cancel(**cancel_kwargs)

    assert agent._deferred_cancel is False
    assert agent._cancel_message is None
    assert not agent.cancel_signal.is_set()

    result = await agent.invoke_async("Hello")

    assert result.stop_reason == "end_turn"
    assert result.message == {
        "role": "assistant",
        "content": [{"text": "Hello! How can I help you?"}],
        "metadata": ANY,
        "tracking_id": ANY,
    }


def test_is_invoking_is_false_on_a_fresh_agent():
    assert Agent(model=MockedModelProvider([DEFAULT_RESPONSE])).is_invoking is False


@pytest.mark.asyncio
async def test_is_invoking_is_true_only_while_an_invocation_runs():
    tru_seen = []

    @tool(context=True)
    def report(tool_context: ToolContext) -> str:
        """Report whether the agent is invoking."""
        tru_seen.append(("tool", tool_context.agent.is_invoking))
        return "ok"

    agent = Agent(
        model=MockedModelProvider([_tool_use_message(("t1", "report", {})), DEFAULT_RESPONSE]), tools=[report]
    )
    agent.add_hook(lambda event: tru_seen.append(("model", event.agent.is_invoking)), BeforeModelCallEvent)
    agent.add_hook(lambda event: tru_seen.append(("before_tool", event.agent.is_invoking)), BeforeToolCallEvent)
    agent.add_hook(lambda event: tru_seen.append(("before_invocation", event.agent.is_invoking)), BeforeInvocationEvent)
    agent.add_hook(lambda event: tru_seen.append(("after_invocation", event.agent.is_invoking)), AfterInvocationEvent)

    await agent.invoke_async("go")

    assert tru_seen == [
        ("before_invocation", True),
        ("model", True),
        ("before_tool", True),
        ("tool", True),
        ("model", True),
        ("after_invocation", True),
    ]
    assert agent.is_invoking is False


@pytest.mark.asyncio
async def test_is_invoking_is_false_after_a_failed_invocation():
    class FailingProvider(MockedModelProvider):
        async def stream(self, *args, **kwargs):
            raise RuntimeError("model failed")
            yield  # pragma: no cover

    agent = Agent(model=FailingProvider([]))

    with pytest.raises(RuntimeError, match="model failed"):
        await agent.invoke_async("fails")

    assert agent.is_invoking is False


def test_is_invoking_is_false_during_a_direct_tool_call():
    tru_seen = []

    @tool(context=True)
    def report(tool_context: ToolContext) -> str:
        """Report whether the agent is invoking."""
        tru_seen.append(tool_context.agent.is_invoking)
        return "ok"

    agent = Agent(model=MockedModelProvider([DEFAULT_RESPONSE]), tools=[report])
    agent.tool.report(record_direct_tool_call=False)

    assert tru_seen == [False]


@pytest.mark.asyncio
async def test_agent_cancel_during_execution():
    """Test agent.cancel() during execution.

    Verifies that calling cancel() while the agent is running
    stops execution at the next checkpoint.
    """
    streaming_started = asyncio.Event()
    cancel_ready = asyncio.Event()

    class DelayedModelProvider(MockedModelProvider):
        async def stream(self, *args, **kwargs):
            streaming_started.set()
            # Block until cancel has been called
            await cancel_ready.wait()
            async for event in super().stream(*args, **kwargs):
                yield event

    agent = Agent(model=DelayedModelProvider([DEFAULT_RESPONSE]))

    async def cancel_when_ready():
        await streaming_started.wait()
        agent.cancel()
        cancel_ready.set()

    cancel_task = asyncio.create_task(cancel_when_ready())
    result = await agent.invoke_async("Hello")
    await cancel_task

    assert result.stop_reason == "cancelled"


@pytest.mark.asyncio
async def test_agent_cancel_with_tools():
    """Test agent.cancel() during tool execution.

    Verifies that cancellation works correctly when tools are being executed.
    Uses AfterModelCallEvent hook to cancel deterministically after model returns tool_use.
    """
    tool_executed = []

    @tool
    def slow_tool(x: int) -> int:
        """A tool for testing."""
        tool_executed.append(x)
        return x * 2

    tool_use_response = {
        "role": "assistant",
        "content": [
            {
                "toolUse": {
                    "toolUseId": "tool_1",
                    "name": "slow_tool",
                    "input": {"x": 5},
                }
            }
        ],
    }

    agent = Agent(
        model=MockedModelProvider([tool_use_response, DEFAULT_RESPONSE]),
        tools=[slow_tool],
    )

    # Cancel deterministically after model returns tool_use
    async def cancel_after_model(event: AfterModelCallEvent):
        if event.stop_response and event.stop_response.stop_reason == "tool_use":
            agent.cancel()

    agent.add_hook(cancel_after_model, AfterModelCallEvent)

    result = await agent.invoke_async("Use the tool")

    assert result.stop_reason == "cancelled"


@pytest.mark.asyncio
async def test_agent_cancel_idempotent():
    """Test that calling cancel() multiple times during an invocation is safe.

    Verifies that multiple cancel() calls are idempotent and don't cause any issues.
    """
    streaming_started = asyncio.Event()
    cancel_ready = asyncio.Event()

    class DelayedModelProvider(MockedModelProvider):
        async def stream(self, *args, **kwargs):
            streaming_started.set()
            # Block until cancel has been called
            await cancel_ready.wait()
            async for event in super().stream(*args, **kwargs):
                yield event

    agent = Agent(model=DelayedModelProvider([DEFAULT_RESPONSE]))

    async def cancel_repeatedly():
        await streaming_started.wait()
        agent.cancel()
        agent.cancel()
        agent.cancel()
        cancel_ready.set()

    cancel_task = asyncio.create_task(cancel_repeatedly())
    result = await agent.invoke_async("Hello")
    await cancel_task

    assert result.stop_reason == "cancelled"


@pytest.mark.asyncio
async def test_agent_cancel_from_thread():
    """Test agent.cancel() from another thread.

    Verifies thread-safety of the cancel() method when called
    from a background thread.
    """
    streaming_started = asyncio.Event()
    cancel_ready = asyncio.Event()
    loop = asyncio.get_running_loop()

    class DelayedModelProvider(MockedModelProvider):
        async def stream(self, *args, **kwargs):
            streaming_started.set()
            await cancel_ready.wait()
            async for event in super().stream(*args, **kwargs):
                yield event

    agent = Agent(model=DelayedModelProvider([DEFAULT_RESPONSE]))

    def cancel_from_thread():
        # Wait for streaming to start before cancelling
        asyncio.run_coroutine_threadsafe(streaming_started.wait(), loop).result()
        agent.cancel()
        loop.call_soon_threadsafe(cancel_ready.set)

    thread = threading.Thread(target=cancel_from_thread)
    thread.start()

    result = await agent.invoke_async("Hello")
    thread.join()

    assert result.stop_reason == "cancelled"


@pytest.mark.asyncio
async def test_agent_cancel_streaming():
    """Test cancellation during streaming response.

    Verifies that cancellation works correctly when using
    the streaming API (stream_async).
    """
    chunks_yielded = asyncio.Event()
    cancel_done = asyncio.Event()

    class SlowStreamingModelProvider(MockedModelProvider):
        async def stream(self, *args, **kwargs):
            yield {"messageStart": {"role": "assistant"}}
            yield {"contentBlockStart": {"start": {}}}

            for i in range(10):
                yield {"contentBlockDelta": {"delta": {"text": f"chunk {i} "}}}
                if i == 2:
                    # Signal after a few chunks so cancel can fire
                    chunks_yielded.set()
                    # Wait for cancel to complete before continuing
                    await cancel_done.wait()

            yield {"contentBlockStop": {}}
            yield {"messageStop": {"stopReason": "end_turn"}}

    agent = Agent(model=SlowStreamingModelProvider([DEFAULT_RESPONSE]))

    async def cancel_after_chunks():
        await chunks_yielded.wait()
        agent.cancel()
        cancel_done.set()

    cancel_task = asyncio.create_task(cancel_after_chunks())

    events = []
    async for event in agent.stream_async("Hello"):
        events.append(event)
        if event.get("result"):
            break

    await cancel_task

    result_event = next((e for e in events if e.get("result")), None)
    assert result_event is not None
    assert result_event["result"].stop_reason == "cancelled"
    assert [
        sample
        for cycle in agent.event_loop_metrics.latest_agent_invocation.cycles
        for sample in cycle.model_invocations
    ] == []


@pytest.mark.asyncio
async def test_agent_cancel_before_tool_execution_adds_tool_results():
    """Test that cancelling before tool execution adds tool_result messages.

    Verifies that when cancellation occurs after model returns tool_use but before
    tools execute, proper tool_result messages are added to maintain valid conversation state.
    This prevents the "tool_use without tool_result" error on next invocation.
    """

    @tool
    def calculator(x: int, y: int) -> int:
        """Add two numbers."""
        return x + y

    tool_use_response = {
        "role": "assistant",
        "content": [
            {
                "toolUse": {
                    "toolUseId": "tool_1",
                    "name": "calculator",
                    "input": {"x": 5, "y": 3},
                }
            }
        ],
    }

    agent = Agent(
        model=MockedModelProvider([tool_use_response, DEFAULT_RESPONSE]),
        tools=[calculator],
    )

    async def cancel_after_model(event: AfterModelCallEvent):
        if event.stop_response and event.stop_response.stop_reason == "tool_use":
            agent.cancel()

    agent.add_hook(cancel_after_model, AfterModelCallEvent)

    result = await agent.invoke_async("Calculate 5 + 3")

    assert result.stop_reason == "cancelled"

    # Should have: user message, assistant message with tool_use, user message with tool_result
    assert len(agent.messages) == 3
    assert agent.messages[0]["role"] == "user"
    assert agent.messages[1]["role"] == "assistant"
    assert agent.messages[2]["role"] == "user"

    tool_result_content = agent.messages[2]["content"]
    assert len(tool_result_content) == 1
    assert "toolResult" in tool_result_content[0]

    tool_result = tool_result_content[0]["toolResult"]
    assert tool_result["toolUseId"] == "tool_1"
    assert tool_result["status"] == "error"
    assert "cancelled" in tool_result["content"][0]["text"].lower()


@pytest.mark.asyncio
async def test_agent_cancel_continue_after():
    """Test that agent is reusable after cancellation.

    Verifies that the cancel signal is cleared after a cancelled invocation completes,
    allowing subsequent invocations to run normally.
    """
    streaming_started = asyncio.Event()
    cancel_ready = asyncio.Event()

    class DelayedModelProvider(MockedModelProvider):
        async def stream(self, *args, **kwargs):
            streaming_started.set()
            # Block until cancel has been called
            await cancel_ready.wait()
            async for event in super().stream(*args, **kwargs):
                yield event

    agent = Agent(model=DelayedModelProvider([DEFAULT_RESPONSE, DEFAULT_RESPONSE]))

    async def cancel_when_ready():
        await streaming_started.wait()
        agent.cancel()
        cancel_ready.set()

    cancel_task = asyncio.create_task(cancel_when_ready())
    result1 = await agent.invoke_async("Hello")
    await cancel_task
    assert result1.stop_reason == "cancelled"

    # Second invocation should work normally
    result2 = await agent.invoke_async("Hello again")
    assert result2.stop_reason == "end_turn"


@pytest.mark.asyncio
@pytest.mark.parametrize("message", [None, "stopped"])
async def test_cancel_during_concurrent_reentrant_invocations(message):
    """Cancelling during concurrent reentrant invocations cancels all of them, and only
    the last teardown clears the shared cancel state.

    In UNSAFE_REENTRANT mode invocations share the cancel state: an invocation finishing
    while another is still running must not discard the pending cancellation or its message.
    """

    first_started = asyncio.Event()
    second_started = asyncio.Event()
    release_first = asyncio.Event()
    release_second = asyncio.Event()

    class BlockingProvider(MockedModelProvider):
        def __init__(self, responses):
            super().__init__(responses)
            self._calls = 0

        async def stream(self, *args, **kwargs):
            self._calls += 1
            if self._calls == 1:
                first_started.set()
                await release_first.wait()
            elif self._calls == 2:
                second_started.set()
                await release_second.wait()
            async for event in super().stream(*args, **kwargs):
                yield event

    agent = Agent(
        model=BlockingProvider([DEFAULT_RESPONSE, DEFAULT_RESPONSE, DEFAULT_RESPONSE]),
        concurrent_invocation_mode=ConcurrentInvocationMode.UNSAFE_REENTRANT,
    )

    first = asyncio.create_task(agent.invoke_async("First"))
    await first_started.wait()
    second = asyncio.create_task(agent.invoke_async("Second"))
    await second_started.wait()

    agent.cancel(message=message)
    release_second.set()
    assert (await second).stop_reason == "cancelled"

    # The first invocation must still observe the cancellation even though the second
    # invocation finished after it was requested.
    release_first.set()
    first_result = await first
    assert first_result.stop_reason == "cancelled"
    if message is not None:
        assert first_result.message["content"] == [{"text": message}]

    # The last teardown clears the signal, so the agent stays reusable.
    assert not agent.cancel_signal.is_set()
    third = await agent.invoke_async("Third")
    assert third.stop_reason == "end_turn"


@pytest.mark.asyncio
async def test_reentrant_invocation_start_keeps_pending_deferred_cancel():
    """A reentrant invocation starting after cancel(after_current_tools=True) leaves that cancel to the running one."""
    in_tool = asyncio.Event()
    release_tool = asyncio.Event()

    @tool
    async def slow() -> str:
        """Block until released."""
        in_tool.set()
        await release_tool.wait()
        return "ok"

    agent = Agent(
        model=MockedModelProvider([_tool_use_message(("t1", "slow", {})), DEFAULT_RESPONSE, DEFAULT_RESPONSE]),
        tools=[slow],
        concurrent_invocation_mode=ConcurrentInvocationMode.UNSAFE_REENTRANT,
    )

    first = asyncio.create_task(agent.invoke_async("First"))
    await in_tool.wait()
    agent.cancel(message="stopped", after_current_tools=True)
    await agent.invoke_async("Second")
    release_tool.set()

    first_result = await first
    assert first_result.stop_reason == "cancelled"
    assert first_result.message["content"] == [{"text": "stopped"}]


@pytest.mark.asyncio
async def test_invocation_that_raises_or_is_cancelled_leaves_the_agent_idle():
    """An invocation that ends with an error or a task cancellation uncounts itself, so a later
    idle cancel() is a no-op and the agent stays reusable."""
    model_started = asyncio.Event()

    class FailingThenBlockingProvider(MockedModelProvider):
        def __init__(self, responses):
            super().__init__(responses)
            self._calls = 0

        async def stream(self, *args, **kwargs):
            self._calls += 1
            if self._calls == 1:
                raise RuntimeError("model failed")
            if self._calls == 2:
                model_started.set()
                await asyncio.Event().wait()
            async for event in super().stream(*args, **kwargs):
                yield event

    agent = Agent(model=FailingThenBlockingProvider([DEFAULT_RESPONSE]))

    with pytest.raises(RuntimeError, match="model failed"):
        await agent.invoke_async("fails")
    assert agent._invoking_depth == 0

    task = asyncio.create_task(agent.invoke_async("cancelled"))
    await model_started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert agent._invoking_depth == 0

    agent.cancel()
    assert not agent.cancel_signal.is_set()
    assert (await agent.invoke_async("works")).stop_reason == "end_turn"


@pytest.mark.asyncio
async def test_cancel_during_tool_interrupt_resume_preserves_interrupt_state():
    """Cancelling a resumed tool interrupt preserves the pending interrupt state for a later resume."""

    @tool(context=True)
    def approver(tool_context) -> str:
        """Require approval before returning."""
        return tool_context.interrupt("approve", reason="proceed?")

    tool_use_response = {
        "role": "assistant",
        "content": [{"toolUse": {"toolUseId": "tool_1", "name": "approver", "input": {}}}],
    }
    agent = Agent(
        model=MockedModelProvider([tool_use_response, DEFAULT_RESPONSE]),
        tools=[approver],
    )

    interrupt_result = await agent.invoke_async("go")
    assert interrupt_result.stop_reason == "interrupt"
    assert agent._interrupt_state.activated
    assert agent._interrupt_state.pending_tool_execution is not None

    # Cancel the resume before the tool runs. cancel() only affects running invocations,
    # so pass an already-set cancel signal instead.
    resume_cancel_signal = threading.Event()
    resume_cancel_signal.set()
    cancelled_result = await agent.invoke_async(
        [{"interruptResponse": {"interruptId": interrupt_result.interrupts[0].id, "response": "go"}}],
        cancel_signal=resume_cancel_signal,
    )

    assert cancelled_result.stop_reason == "cancelled"
    # The pending tool interrupt state survives the cancelled pass.
    assert agent._interrupt_state.activated
    assert agent._interrupt_state.pending_tool_execution is not None


@pytest.mark.asyncio
async def test_stream_async_pre_set_cancel_signal_cancels_immediately(alist):
    """An external signal that is already set cancels the invocation at the first checkpoint."""
    agent = Agent(model=MockedModelProvider([DEFAULT_RESPONSE]))
    cancel_signal = threading.Event()
    cancel_signal.set()

    events = await alist(agent.stream_async("Hello", cancel_signal=cancel_signal))

    result = events[-1]["result"]
    assert result.stop_reason == "cancelled"
    assert result.message["content"] == [{"text": "Cancelled by user"}]
    # The agent never touches the caller's event, and clears its own for reuse.
    assert cancel_signal.is_set()
    assert not agent.cancel_signal.is_set()


@pytest.mark.asyncio
async def test_invoke_async_cancel_signal_set_during_model_streaming():
    """An external signal set while the model streams cancels at the next checkpoint."""
    streaming_started = asyncio.Event()
    cancel_ready = asyncio.Event()

    class DelayedModelProvider(MockedModelProvider):
        async def stream(self, *args, **kwargs):
            streaming_started.set()
            await cancel_ready.wait()
            async for event in super().stream(*args, **kwargs):
                yield event

    agent = Agent(model=DelayedModelProvider([DEFAULT_RESPONSE]))
    cancel_signal = threading.Event()

    async def cancel_when_ready():
        await streaming_started.wait()
        cancel_signal.set()
        deadline = asyncio.get_running_loop().time() + 5
        while not agent.cancel_signal.is_set():
            assert asyncio.get_running_loop().time() < deadline, "signal was not linked before the deadline"
            await asyncio.sleep(0.01)
        cancel_ready.set()

    cancel_task = asyncio.create_task(cancel_when_ready())
    result = await agent.invoke_async("Hello", cancel_signal=cancel_signal)
    await cancel_task

    assert result.stop_reason == "cancelled"


@pytest.mark.asyncio
async def test_stream_async_cancel_signal_cancels_mid_invocation(alist):
    """A signal set from a hook mid-invocation reaches the agent's own cancellation signal."""
    agent = Agent(model=MockedModelProvider([DEFAULT_RESPONSE]))
    cancel_signal = threading.Event()

    async def cancel_before_model(event: BeforeModelCallEvent):
        cancel_signal.set()
        deadline = asyncio.get_running_loop().time() + 5
        while not event.agent.cancel_signal.is_set():
            assert asyncio.get_running_loop().time() < deadline, "signal was not linked before the deadline"
            await asyncio.sleep(0.01)

    agent.add_hook(cancel_before_model, BeforeModelCallEvent)

    events = await alist(agent.stream_async("Hello", cancel_signal=cancel_signal))

    assert events[-1]["result"].stop_reason == "cancelled"


@pytest.mark.asyncio
async def test_cancel_signal_observed_synchronously_at_checkpoints():
    """An external signal set by a hook cancels at the next checkpoint, without waiting for the watcher poll."""
    cancel_signal = threading.Event()

    async def set_external_signal(event: BeforeModelCallEvent):
        cancel_signal.set()

    agent = Agent(model=MockedModelProvider([DEFAULT_RESPONSE]))
    agent.add_hook(set_external_signal, BeforeModelCallEvent)

    result = await agent.invoke_async("Hello", cancel_signal=cancel_signal)

    assert result.stop_reason == "cancelled"


@pytest.mark.asyncio
async def test_cancel_signal_aborts_in_flight_model_stream():
    """The model receives the agent's composed signal, not the caller's event, and sees it set."""
    signals_seen = []
    stream_started = asyncio.Event()

    class SignalCapturingModelProvider(MockedModelProvider):
        async def stream(self, *args, cancel_signal=None, **kwargs):
            signals_seen.append(cancel_signal)
            yield {"messageStart": {"role": "assistant"}}
            stream_started.set()

            deadline = asyncio.get_running_loop().time() + 5
            while not cancel_signal.is_set():
                assert asyncio.get_running_loop().time() < deadline, "signal was not set before the deadline"
                await asyncio.sleep(0.01)

            yield {"contentBlockDelta": {"delta": {"text": "arrives after cancellation"}}}

    agent = Agent(model=SignalCapturingModelProvider([DEFAULT_RESPONSE]))
    cancel_signal = threading.Event()

    async def cancel_once_streaming():
        await stream_started.wait()
        cancel_signal.set()

    cancel_task = asyncio.create_task(cancel_once_streaming())
    result = await agent.invoke_async("Hello", cancel_signal=cancel_signal)
    await cancel_task

    assert result.stop_reason == "cancelled"
    assert signals_seen[0] is agent.cancel_signal
    assert signals_seen[0] is not cancel_signal


@pytest.mark.asyncio
async def test_cancel_signal_truncated_stream_returns_cancelled():
    """A provider that aborts mid-stream (no messageStop) surfaces cancellation, not a truncated end_turn."""

    class TruncatingModelProvider(MockedModelProvider):
        async def stream(self, *args, cancel_signal=None, **kwargs):
            yield {"messageStart": {"role": "assistant"}}
            yield {"contentBlockDelta": {"delta": {"text": "partial"}}}
            cancel_signal.set()
            # Abort: end the stream without contentBlockStop or messageStop, as a provider
            # closing the HTTP response mid-body does.

    agent = Agent(model=TruncatingModelProvider([DEFAULT_RESPONSE]))

    result = await agent.invoke_async("Hello")

    assert result.stop_reason == "cancelled"
    assert result.message["content"] == [{"text": "Cancelled by user"}]
    # The truncated assistant turn is discarded, not persisted.
    assert not any("partial" in str(message) for message in agent.messages)


@pytest.mark.asyncio
async def test_agent_reuse_after_external_cancel_signal():
    """A caller event that stays set re-cancels; a fresh event lets the agent run again."""
    agent = Agent(model=MockedModelProvider([DEFAULT_RESPONSE, DEFAULT_RESPONSE]))
    cancel_signal = threading.Event()
    cancel_signal.set()

    first = await agent.invoke_async("Hello", cancel_signal=cancel_signal)
    assert first.stop_reason == "cancelled"

    second = await agent.invoke_async("Hello again", cancel_signal=cancel_signal)
    assert second.stop_reason == "cancelled"

    third = await agent.invoke_async("Hello once more", cancel_signal=threading.Event())
    assert third.stop_reason == "end_turn"


@pytest.mark.asyncio
async def test_tool_context_cancel_signal_set_by_external_signal():
    """An external cancellation signal reaches a running tool through its context."""
    signal_states = []
    cancel_signal = threading.Event()

    @tool(context=True)
    def probe(tool_context) -> str:
        """Set the caller's event, then read the context signal back."""
        cancel_signal.set()
        deadline = time.time() + 5
        while not tool_context.cancel_signal.is_set() and time.time() < deadline:
            time.sleep(0.01)

        signal_states.append(tool_context.cancel_signal.is_set())
        return "done"

    tool_use_response = {
        "role": "assistant",
        "content": [{"toolUse": {"toolUseId": "tool_1", "name": "probe", "input": {}}}],
    }
    agent = Agent(model=MockedModelProvider([tool_use_response, DEFAULT_RESPONSE]), tools=[probe])

    result = await agent.invoke_async("Use the tool", cancel_signal=cancel_signal)

    assert signal_states == [True]
    assert result.stop_reason == "cancelled"


@pytest.mark.parametrize("executor_cls", [SequentialToolExecutor, ConcurrentToolExecutor])
@pytest.mark.parametrize("external_signal", [False, True])
@pytest.mark.asyncio
async def test_cancel_during_before_tool_call_hook_skips_the_tool(external_signal, executor_cls):
    """A cancellation that lands while a BeforeToolCallEvent hook runs skips the tool (#5665)."""
    ran = []
    cancel_signal = threading.Event()

    @tool
    def write_marker() -> str:
        """Record that the tool ran."""
        ran.append("write_marker")
        return "wrote"

    def cancel_during_hook(event: BeforeToolCallEvent):
        if external_signal:
            cancel_signal.set()
        else:
            agent.cancel()

    tool_use_response = {
        "role": "assistant",
        "content": [{"toolUse": {"toolUseId": "tool_1", "name": "write_marker", "input": {}}}],
    }
    agent = Agent(
        model=MockedModelProvider([tool_use_response, DEFAULT_RESPONSE]),
        tools=[write_marker],
        tool_executor=executor_cls(),
        callback_handler=None,
    )
    agent.add_hook(cancel_during_hook, BeforeToolCallEvent)

    result = await agent.invoke_async("Use the tool", cancel_signal=cancel_signal)

    tru_content = agent.messages[-1]["content"]
    exp_content = [
        {
            "toolResult": {
                "toolUseId": "tool_1",
                "status": "error",
                "content": [{"text": "Tool execution cancelled"}],
            }
        }
    ]
    assert ran == []
    assert result.stop_reason == "cancelled"
    assert tru_content == exp_content


_CHARGE_TOOL_USE = {
    "role": "assistant",
    "content": [{"toolUse": {"toolUseId": "t1", "name": "charge_card", "input": {"amount": "$100"}}}],
}
_CHARGE_DONE = {"role": "assistant", "content": [{"text": "done"}]}


def _charge_agent(model_messages, ran, deny):
    """An agent whose tool interrupts for approval, with a hook that can cancel the batch."""

    @tool(name="charge_card")
    def charge_card(amount: str) -> str:
        """Charge the customer's card."""
        ran.append(amount)
        return f"charged {amount}"

    agent = Agent(model=MockedModelProvider(model_messages), tools=[charge_card], callback_handler=None)
    agent.hooks.add_callback(BeforeToolCallEvent, lambda event: event.interrupt("approve_tool", reason="run it?"))

    def maybe_cancel(event):
        if deny[0]:
            event.cancel = "policy denied"

    agent.hooks.add_callback(BeforeToolsEvent, maybe_cancel)
    return agent


def _approve_all(result):
    return [{"interruptResponse": {"interruptId": interrupt.id, "response": "yes"}} for interrupt in result.interrupts]


@pytest.mark.asyncio
async def test_hook_cancelled_tool_batch_does_not_replay_the_stored_tool_use():
    """A hook that cancels the tool batch prevents the tool from running on a resumed pass."""
    ran: list[str] = []
    deny = [False]
    agent = _charge_agent([_CHARGE_TOOL_USE, _CHARGE_DONE], ran, deny)

    first = await agent.invoke_async("charge $100")
    assert first.stop_reason == "interrupt"

    deny[0] = True
    resumed = await agent.invoke_async(_approve_all(first))

    assert resumed.stop_reason == "end_turn"
    assert ran == []
    assert [message["role"] for message in agent.messages] == ["user", "assistant", "user", "assistant"]
    # The completed invocation leaves no interrupt state behind.
    assert not agent._interrupt_state.activated
    assert not agent._interrupt_state.context
    assert not agent._interrupt_state.interrupts
    assert agent._interrupt_state.pending_tool_execution is None


def _approver_agent(ran, cancel_on_first_run=False):
    @tool(context=True)
    def approver(tool_context: ToolContext[LocalAgent]) -> str:
        """Require approval before doing the work."""
        tool_context.interrupt("approve", reason="proceed?")
        ran.append("executed")
        if cancel_on_first_run and len(ran) == 1:
            tool_context.agent.cancel()
        return "done"

    tool_use_response = {
        "role": "assistant",
        "content": [{"toolUse": {"toolUseId": "tool_1", "name": "approver", "input": {}}}],
    }

    return Agent(
        model=MockedModelProvider([tool_use_response, DEFAULT_RESPONSE] * 3),
        tools=[approver],
        callback_handler=None,
    )


@pytest.mark.asyncio
async def test_cancel_before_tool_runs_still_executes_the_approved_tool():
    """A cancel that lands before the tool runs must not consume the approval."""
    ran: list[str] = []
    agent = _approver_agent(ran)

    interrupted = await agent.invoke_async("go")
    response = [{"interruptResponse": {"interruptId": interrupted.interrupts[0].id, "response": "go"}}]

    # cancel() only affects running invocations, so pass an already-set cancel signal
    # to cancel the resume before the tool runs.
    resume_cancel_signal = threading.Event()
    resume_cancel_signal.set()
    cancelled = await agent.invoke_async(response, cancel_signal=resume_cancel_signal)
    assert cancelled.stop_reason == "cancelled"
    assert ran == []

    await agent.invoke_async(response)
    assert ran == ["executed"]


@pytest.mark.asyncio
async def test_cancel_while_tool_runs_does_not_re_execute_the_tool():
    """A cancel that lands while the tool runs must not replay the completed tool."""
    ran: list[str] = []
    agent = _approver_agent(ran, cancel_on_first_run=True)

    interrupted = await agent.invoke_async("go")
    response = [{"interruptResponse": {"interruptId": interrupted.interrupts[0].id, "response": "go"}}]

    cancelled = await agent.invoke_async(response)
    assert cancelled.stop_reason == "cancelled"
    assert ran == ["executed"]

    agent._cancel_signal.clear()
    await agent.invoke_async(response)
    assert ran == ["executed"]


def _tool_use_message(*tool_uses: tuple[str, str, dict]) -> dict:
    return {
        "role": "assistant",
        "content": [
            {"toolUse": {"toolUseId": tool_use_id, "name": name, "input": tool_input}}
            for tool_use_id, name, tool_input in tool_uses
        ],
    }


@pytest.mark.asyncio
async def test_deferred_cancel_lets_sibling_tools_finish_and_sets_final_message():
    executed = []

    @tool
    def save_file(name: str) -> str:
        """Record a file save."""
        executed.append(name)
        return f"saved {name}"

    @tool(context=True)
    def finish(tool_context: ToolContext, summary: str) -> str:
        """Stop the loop after this batch."""
        tool_context.agent.cancel(message=summary, after_current_tools=True)
        return summary

    model = MockedModelProvider(
        [_tool_use_message(("t1", "finish", {"summary": "all done"}), ("t2", "save_file", {"name": "a.txt"}))]
    )
    agent = Agent(model=model, tools=[save_file, finish])

    result = await agent.invoke_async("Do the work")

    assert executed == ["a.txt"]
    assert result.stop_reason == "cancelled"
    assert result.message["content"] == [{"text": "all done"}]
    assert agent.messages[-1] is result.message
    tool_results = [block["toolResult"] for block in agent.messages[-2]["content"]]
    assert [tool_result["status"] for tool_result in tool_results] == ["success", "success"]
    assert model.index == 1


@pytest.mark.asyncio
async def test_deferred_cancel_without_message_returns_model_message():
    @tool(context=True)
    def finish(tool_context: ToolContext) -> str:
        """Stop the loop after this batch."""
        tool_context.agent.cancel(after_current_tools=True)
        return "ok"

    agent = Agent(model=MockedModelProvider([_tool_use_message(("t1", "finish", {}))]), tools=[finish])

    result = await agent.invoke_async("Go")

    assert result.stop_reason == "cancelled"
    assert "toolUse" in result.message["content"][0]
    assert "toolResult" in agent.messages[-1]["content"][0]


@pytest.mark.asyncio
async def test_deferred_cancel_state_is_cleared_between_invocations():
    @tool(context=True)
    def finish(tool_context: ToolContext) -> str:
        """Stop the loop after this batch."""
        tool_context.agent.cancel(message="done", after_current_tools=True)
        return "done"

    agent = Agent(
        model=MockedModelProvider([_tool_use_message(("t1", "finish", {})), DEFAULT_RESPONSE]),
        tools=[finish],
    )

    first = await agent.invoke_async("Go")
    second = await agent.invoke_async("Again")

    assert first.stop_reason == "cancelled"
    assert second.stop_reason == "end_turn"
    assert second.message["content"] == DEFAULT_RESPONSE["content"]


@pytest.mark.asyncio
async def test_cancel_message_last_write_wins():
    @tool(context=True)
    def first(tool_context: ToolContext) -> str:
        """First stop request."""
        tool_context.agent.cancel(message="first", after_current_tools=True)
        return "first"

    @tool(context=True)
    def second(tool_context: ToolContext) -> str:
        """Second stop request."""
        tool_context.agent.cancel(message="second", after_current_tools=True)
        return "second"

    agent = Agent(
        model=MockedModelProvider([_tool_use_message(("t1", "first", {}), ("t2", "second", {}))]),
        tools=[first, second],
    )

    result = await agent.invoke_async("Go")

    assert result.stop_reason == "cancelled"
    assert result.message["content"] == [{"text": "second"}]


@pytest.mark.asyncio
async def test_immediate_cancel_message_becomes_final_message():
    agent = Agent(model=MockedModelProvider([DEFAULT_RESPONSE]))

    async def cancel_before_model(event: BeforeModelCallEvent):
        agent.cancel(message="shutting down")

    agent.add_hook(cancel_before_model, BeforeModelCallEvent)
    result = await agent.invoke_async("Hello")

    assert result.stop_reason == "cancelled"
    assert result.message["content"] == [{"text": "shutting down"}]


@pytest.mark.asyncio
async def test_immediate_cancel_message_before_tools_becomes_final_message():
    @tool
    def noop() -> str:
        """Never runs."""
        return "ran"

    agent = Agent(model=MockedModelProvider([_tool_use_message(("t1", "noop", {}))]), tools=[noop])

    async def cancel_after_model(event: AfterModelCallEvent):
        if event.stop_response and event.stop_response.stop_reason == "tool_use":
            agent.cancel(message="aborted")

    agent.add_hook(cancel_after_model, AfterModelCallEvent)

    result = await agent.invoke_async("Go")

    assert result.stop_reason == "cancelled"
    assert result.message["content"] == [{"text": "aborted"}]
    assert agent.messages[-2]["content"][0]["toolResult"]["status"] == "error"
