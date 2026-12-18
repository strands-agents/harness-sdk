import contextlib
import gc
import threading
import unittest.mock
import weakref

import pytest

from strands import Agent, ToolContext, tool
from strands.bidi.agent import BidiAgent
from strands.bidi.models import BidiModel
from strands.tools import ToolHandle
from strands.tools.tool_provider import ToolProvider
from strands.tools.tools import PythonAgentTool
from strands.types.exceptions import ConcurrencyException
from tests.fixtures.mocked_model_provider import MockedModelProvider


@pytest.fixture
def randint():
    with unittest.mock.patch("strands.tools._caller.random.randint") as mock:
        yield mock


@pytest.fixture
def model():
    return unittest.mock.Mock()


@pytest.fixture
def test_tool():
    @tool(name="test_tool")
    def function(random_string: str) -> str:
        return random_string

    return function


@pytest.fixture
def streaming_tool():
    @tool
    async def count(steps: int):
        """Yield each step, then the total."""
        for step in range(steps):
            yield f"step {step}"
        yield f"counted {steps}"

    return count


@pytest.fixture
def agent(model, test_tool):
    return Agent(model=model, tools=[test_tool])


@pytest.fixture
def bidi_agent(test_tool):
    return BidiAgent(model=unittest.mock.AsyncMock(spec=BidiModel), tools=[test_tool])


def test_agent_tool(randint, agent):
    conversation_manager_spy = unittest.mock.Mock(wraps=agent.conversation_manager)
    agent.conversation_manager = conversation_manager_spy

    randint.return_value = 1

    tru_result = agent.tool.test_tool(random_string="abcdEfghI123")
    exp_result = {
        "content": [
            {
                "text": "abcdEfghI123",
            },
        ],
        "status": "success",
        "toolUseId": "tooluse_test_tool_1",
    }

    assert tru_result == exp_result
    conversation_manager_spy.apply_management.assert_called_with(agent)


@pytest.mark.asyncio
async def test_agent_tool_in_async_context(randint, agent):
    randint.return_value = 123

    tru_result = agent.tool.test_tool(random_string="abcdEfghI123")
    exp_result = {
        "content": [
            {
                "text": "abcdEfghI123",
            },
        ],
        "status": "success",
        "toolUseId": "tooluse_test_tool_123",
    }

    assert tru_result == exp_result


def test_agent_tool_returns_a_tool_handle(agent):
    first, second = agent.tool, agent.tool

    assert first is second
    assert isinstance(first.test_tool, ToolHandle)


@pytest.mark.asyncio
async def test_agent_tool_invoke_async(randint, agent):
    conversation_manager_spy = unittest.mock.Mock(wraps=agent.conversation_manager)
    agent.conversation_manager = conversation_manager_spy

    randint.return_value = 1

    tru_result = await agent.tool.test_tool.invoke_async(random_string="abcdEfghI123")
    exp_result = {"content": [{"text": "abcdEfghI123"}], "status": "success", "toolUseId": "tooluse_test_tool_1"}

    assert tru_result == exp_result
    assert agent.messages[2]["content"] == [{"toolResult": exp_result}]
    conversation_manager_spy.apply_management.assert_called_with(agent)


@pytest.mark.asyncio
async def test_agent_tool_invoke_async_returns_the_last_value_a_streaming_tool_yields(model, streaming_tool):
    agent = Agent(model=model, tools=[streaming_tool])

    tru_result = await agent.tool.count.invoke_async(steps=2)

    assert tru_result["content"] == [{"text": "counted 2"}]


@pytest.mark.asyncio
async def test_agent_tool_invoke_async_calls_an_agent_tool_twice_in_a_row():
    reply = {"role": "assistant", "content": [{"text": "tall"}]}
    inner = Agent(
        name="inner", description="Knows tigers.", model=MockedModelProvider([reply, reply]), callback_handler=None
    )
    agent = Agent(tools=[inner.as_tool()], callback_handler=None)

    tru_results = [
        await agent.tool.inner.invoke_async(input="first"),
        await agent.tool.inner.invoke_async(input="again"),
    ]

    assert [result["status"] for result in tru_results] == ["success", "success"]


@pytest.mark.asyncio
async def test_agent_tool_stream_async(randint, model, streaming_tool):
    agent = Agent(model=model, tools=[streaming_tool])
    conversation_manager_spy = unittest.mock.Mock(wraps=agent.conversation_manager)
    agent.conversation_manager = conversation_manager_spy
    randint.return_value = 1

    tru_events = []
    async for event in agent.tool.count.stream_async(steps=2):
        tru_events.append(event)
        if event["type"] == "tool_result":
            tru_agent_at_result = (
                len(agent.messages),
                agent._concurrency._invocation_lock.locked(),
                agent._direct_tool_calls,
                conversation_manager_spy.apply_management.call_count,
            )

    tool_use = {"toolUseId": "tooluse_count_1", "name": "count", "input": {"steps": 2}}
    exp_result = {"toolUseId": "tooluse_count_1", "status": "success", "content": [{"text": "counted 2"}]}
    exp_events = [
        {"type": "tool_stream", "tool_stream_event": {"tool_use": tool_use, "data": "step 0"}},
        {"type": "tool_stream", "tool_stream_event": {"tool_use": tool_use, "data": "step 1"}},
        {"type": "tool_stream", "tool_stream_event": {"tool_use": tool_use, "data": "counted 2"}},
        {"type": "tool_result", "tool_result": exp_result},
    ]
    exp_agent_at_result = (4, False, 0, 1)

    assert tru_events == exp_events
    assert tru_agent_at_result == exp_agent_at_result
    assert agent.messages[2]["content"] == [{"toolResult": exp_result}]


@pytest.mark.asyncio
async def test_agent_tool_stream_async_holds_the_agent_until_the_stream_ends(streaming_tool, test_tool, alist):
    response = {"role": "assistant", "content": [{"text": "done"}]}
    agent = Agent(model=MockedModelProvider([response]), tools=[streaming_tool, test_tool], callback_handler=None)

    stream = agent.tool.count.stream_async(steps=2)
    await anext(stream)

    with pytest.raises(ConcurrencyException):
        await agent.invoke_async("hi")
    with pytest.raises(ConcurrencyException):
        await agent.tool.test_tool.invoke_async(random_string="recorded")
    tru_unrecorded = await agent.tool.test_tool.invoke_async(random_string="unrecorded", record_direct_tool_call=False)

    await alist(stream)
    tru_next = await agent.invoke_async("hi")

    assert tru_unrecorded["content"] == [{"text": "unrecorded"}]
    assert tru_next.stop_reason == "end_turn"


@pytest.mark.asyncio
async def test_agent_tool_stream_async_while_the_agent_is_invoking(model, streaming_tool, alist):
    agent = Agent(model=model, tools=[streaming_tool])
    agent._concurrency.try_acquire_lock()

    with pytest.raises(ConcurrencyException):
        await alist(agent.tool.count.stream_async(steps=1))
    tru_events = await alist(agent.tool.count.stream_async(steps=1, record_direct_tool_call=False))

    assert tru_events[-1]["tool_result"]["content"] == [{"text": "counted 1"}]
    assert agent.messages == []


@pytest.mark.asyncio
async def test_agent_tool_stream_async_closed_early_records_nothing(model, streaming_tool):
    agent = Agent(model=model, tools=[streaming_tool])

    async with contextlib.aclosing(agent.tool.count.stream_async(steps=2)) as stream:
        await anext(stream)

    assert agent.messages == []
    assert not agent._concurrency._invocation_lock.locked()
    assert (agent._invoking_depth, agent._direct_tool_calls) == (0, 0)


def test_agent_tool_user_message_override(agent):
    agent.tool.test_tool(random_string="abcdEfghI123", user_message_override="test override")

    tru_message = agent.messages[0]
    exp_message = {
        "content": [
            {
                "text": "test override\n",
            },
            {
                "text": (
                    'agent.tool.test_tool direct tool call.\nInput parameters: {"random_string": "abcdEfghI123"}\n'
                ),
            },
        ],
        "role": "user",
        "tracking_id": unittest.mock.ANY,
    }

    assert tru_message == exp_message


@pytest.mark.asyncio
async def test_agent_tool_tool_input_named_self():
    spec = {
        "name": "echo",
        "description": "Echo the input.",
        "inputSchema": {"json": {"type": "object", "properties": {"self": {"type": "string"}}}},
    }

    def echo(tool_use, **kwargs):
        return {
            "toolUseId": tool_use["toolUseId"],
            "status": "success",
            "content": [{"text": tool_use["input"]["self"]}],
        }

    agent = Agent(tools=[PythonAgentTool("echo", spec, echo)])

    tru_results = [agent.tool.echo(self="blocking"), await agent.tool.echo.invoke_async(self="async")]

    assert [result["content"] for result in tru_results] == [[{"text": "blocking"}], [{"text": "async"}]]


def test_agent_tool_record_with_method_override(agent):
    agent.record_direct_tool_call = False
    agent.tool.test_tool(random_string="abcdEfghI123", record_direct_tool_call=True)

    assert len(agent.messages) == 4


def test_agent_tool_do_not_record_tool(agent):
    agent.record_direct_tool_call = False
    agent.tool.test_tool(random_string="abcdEfghI123", user_message_override="test override")

    tru_messages = agent.messages
    exp_messages = []

    assert tru_messages == exp_messages


def test_agent_tool_do_not_record_tool_with_method_override(agent):
    agent.record_direct_tool_call = True
    agent.tool.test_tool(
        random_string="abcdEfghI123", user_message_override="test override", record_direct_tool_call=False
    )

    tru_messages = agent.messages
    exp_messages = []

    assert tru_messages == exp_messages


def test_bidi_agent_tool_recording_raises_while_running(bidi_agent):
    bidi_agent._started = True

    with pytest.raises(ConcurrencyException, match="cannot be recorded while the bidirectional agent is running"):
        bidi_agent.tool.test_tool(random_string="abcdEfghI123")

    assert bidi_agent.messages == []


def test_bidi_agent_tool_without_recording_succeeds_while_running(bidi_agent):
    bidi_agent._started = True

    result = bidi_agent.tool.test_tool(random_string="abcdEfghI123", record_direct_tool_call=False)

    assert result["content"] == [{"text": "abcdEfghI123"}]
    assert bidi_agent.messages == []


def test_agent_tool_runs_while_agent_is_cancelled(agent):
    agent.cancel()

    tru_result = agent.tool.test_tool(random_string="abcdEfghI123", record_direct_tool_call=False)
    exp_result = {"toolUseId": unittest.mock.ANY, "status": "success", "content": [{"text": "abcdEfghI123"}]}
    assert tru_result == exp_result


def test_agent_tool_tool_does_not_exist(agent):
    with pytest.raises(AttributeError):
        agent.tool.does_not_exist()


def test_agent_tool_no_parameter_conflict(agent, randint):
    @tool(name="system_prompter")
    def function(system_prompt: str) -> str:
        return system_prompt

    agent.tool_registry.register_tool(function)

    randint.return_value = 1

    tru_result = agent.tool.system_prompter(system_prompt="tool prompt")
    exp_result = {"toolUseId": "tooluse_system_prompter_1", "status": "success", "content": [{"text": "tool prompt"}]}
    assert tru_result == exp_result


def test_agent_tool_with_name_normalization(agent, randint):
    tool_name = "system-prompter"

    @tool(name=tool_name)
    def function(system_prompt: str) -> str:
        return system_prompt

    agent.tool_registry.register_tool(function)

    randint.return_value = 1

    tru_result = agent.tool.system_prompter(system_prompt="tool prompt")
    exp_result = {"toolUseId": "tooluse_system_prompter_1", "status": "success", "content": [{"text": "tool prompt"}]}
    assert tru_result == exp_result


def test_agent_tool_with_no_normalized_match(agent, randint):
    randint.return_value = 1

    with pytest.raises(AttributeError) as err:
        agent.tool.system_prompter_1(system_prompt="tool prompt")

    assert str(err.value) == "Tool 'system_prompter_1' not found"


def test_agent_tool_non_serializable_parameter_filtering(agent, randint):
    """Test that non-serializable objects in tool parameters are properly filtered during tool call recording."""
    randint.return_value = 42

    # Create a non-serializable object (Agent instance)
    another_agent = Agent()

    # This should not crash even though we're passing non-serializable objects
    result = agent.tool.test_tool(
        random_string="test_value",
        non_serializable_agent=another_agent,  # This would previously cause JSON serialization error
        user_message_override="Testing non-serializable parameter filtering",
    )

    # Verify the tool executed successfully
    expected_result = {
        "content": [{"text": "test_value"}],
        "status": "success",
        "toolUseId": "tooluse_test_tool_42",
    }
    assert result == expected_result

    # The key test: this should not crash during execution
    # Check that we have messages recorded (exact count may vary)
    assert len(agent.messages) > 0

    # Check user message with filtered parameters - this is the main test for the bug fix
    user_message = agent.messages[0]
    assert user_message["role"] == "user"
    assert len(user_message["content"]) == 2

    # Check override message
    assert user_message["content"][0]["text"] == "Testing non-serializable parameter filtering\n"

    # Check tool call description with filtered parameters - this is where JSON serialization would fail
    tool_call_text = user_message["content"][1]["text"]
    assert "agent.tool.test_tool direct tool call." in tool_call_text
    assert '"random_string": "test_value"' in tool_call_text
    assert '"non_serializable_agent": "<<non-serializable: Agent>>"' not in tool_call_text


def test_agent_tool_no_non_serializable_parameters(agent, randint):
    """Test that normal tool calls with only serializable parameters work unchanged."""
    randint.return_value = 555

    # Call with only serializable parameters
    result = agent.tool.test_tool(random_string="normal_call", user_message_override="Normal tool call test")

    # Verify successful execution
    expected_result = {
        "content": [{"text": "normal_call"}],
        "status": "success",
        "toolUseId": "tooluse_test_tool_555",
    }
    assert result == expected_result

    # Check message recording works normally
    assert len(agent.messages) > 0
    user_message = agent.messages[0]
    tool_call_text = user_message["content"][1]["text"]

    # Verify normal parameter serialization (no filtering needed)
    assert "agent.tool.test_tool direct tool call." in tool_call_text
    assert '"random_string": "normal_call"' in tool_call_text
    # Should not contain any "<<non-serializable:" strings
    assert "<<non-serializable:" not in tool_call_text


def test_agent_tool_record_direct_tool_call_disabled_with_non_serializable(agent, randint):
    """Test that when record_direct_tool_call is disabled, non-serializable parameters don't cause issues."""
    randint.return_value = 777

    # Disable tool call recording
    agent.record_direct_tool_call = False

    # This should work fine even with non-serializable parameters since recording is disabled
    result = agent.tool.test_tool(
        random_string="no_recording", non_serializable_agent=Agent(), user_message_override="This shouldn't be recorded"
    )

    # Verify successful execution
    expected_result = {
        "content": [{"text": "no_recording"}],
        "status": "success",
        "toolUseId": "tooluse_test_tool_777",
    }
    assert result == expected_result

    # Verify no messages were recorded
    assert len(agent.messages) == 0


def test_agent_tool_call_parameter_filtering_integration(randint):
    """Test that tool calls properly filter parameters in message recording."""
    randint.return_value = 42

    @tool
    def test_tool(action: str) -> str:
        """Test tool with single parameter."""
        return action

    agent = Agent(tools=[test_tool])

    # Call tool with extra non-spec parameters
    result = agent.tool.test_tool(
        action="test_value",
        agent=agent,  # Should be filtered out
        extra_param="filtered",  # Should be filtered out
    )

    # Verify tool executed successfully
    assert result["status"] == "success"
    assert result["content"] == [{"text": "test_value"}]

    # Check that only spec parameters are recorded in message history
    assert len(agent.messages) > 0
    user_message = agent.messages[0]
    tool_call_text = user_message["content"][0]["text"]

    # Should only contain the 'action' parameter
    assert '"action": "test_value"' in tool_call_text
    assert '"agent"' not in tool_call_text
    assert '"extra_param"' not in tool_call_text


def test_agent_tool_caller_interrupt():
    @tool(context=True)
    def test_tool(tool_context):
        tool_context.interrupt("test-interrupt")

    agent = Agent(tools=[test_tool])

    exp_message = r"cannot raise interrupt in direct tool call"
    with pytest.raises(RuntimeError, match=exp_message):
        agent.tool.test_tool(agent=agent)

    tru_state = agent._interrupt_state.to_dict()
    exp_state = {
        "activated": False,
        "context": {},
        "interrupts": {},
    }
    assert tru_state == exp_state

    tru_messages = agent.messages
    exp_messages = []
    assert tru_messages == exp_messages


def test_agent_tool_caller_interrupt_activated():
    agent = Agent()
    agent._interrupt_state.activated = True

    exp_message = r"cannot directly call tool during interrupt"
    with pytest.raises(RuntimeError, match=exp_message):
        agent.tool.test_tool()


def test_agent_collected_without_cyclic_gc():
    """Verify that Agent is promptly collectable (no persistent reference cycle).

    This ensures that the weakref-based back-references in _ToolCaller and _PluginRegistry
    do not create reference cycles that would delay cleanup until interpreter shutdown.
    When cleanup is deferred to interpreter shutdown, MCPClient.stop() hangs because its
    background thread cannot complete async cleanup at that point.

    Note: On some platforms/versions (e.g. Python 3.14 with deferred refcounting), del may
    not immediately trigger collection. A single gc.collect() is allowed as a fallback since
    it still proves no persistent cycle exists — the agent is collected promptly, not deferred
    to interpreter shutdown.
    """
    gc.disable()
    try:
        agent = Agent()
        ref = weakref.ref(agent)
        del agent

        if ref() is not None:
            # Deferred refcounting (Python 3.14+) may not collect immediately on del;
            # a single gc.collect() should still reclaim it since there are no cycles.
            gc.collect()

        assert ref() is None, "Agent was not collected; a reference cycle likely exists"
    finally:
        gc.enable()


class _MockToolProvider(ToolProvider):
    """Minimal ToolProvider that tracks cleanup calls, mimicking MCPClient lifecycle."""

    def __init__(self):
        self.consumers: set = set()
        self.cleanup_called = False

    async def load_tools(self, **kwargs):
        return []

    def add_consumer(self, consumer_id, **kwargs):
        self.consumers.add(consumer_id)

    def remove_consumer(self, consumer_id, **kwargs):
        self.consumers.discard(consumer_id)
        if not self.consumers:
            self.cleanup_called = True


def test_agent_with_tool_provider_cleaned_up_when_function_returns():
    """Replicate the hang from issue #1732: Agent with MCPClient created inside a function.

    When an Agent using a managed MCPClient (as ToolProvider) is created inside a function,
    the script used to hang on exit. The Agent went out of scope when the function returned,
    but circular references (Agent → _ToolCaller._agent → Agent) prevented refcount-based
    destruction. Cleanup was deferred to the cyclic GC during interpreter shutdown, where
    MCPClient.stop() → thread.join() would hang.

    This test verifies that with the weakref fix, the Agent is destroyed immediately when
    the function returns, and the tool provider's cleanup runs promptly.
    """
    provider = _MockToolProvider()

    def get_agent():
        return Agent(tools=[provider])

    def main():
        agent = get_agent()  # noqa: F841

    gc.disable()
    try:
        main()

        if not provider.cleanup_called:
            # Deferred refcounting (Python 3.14+) may not collect immediately on scope exit;
            # a single gc.collect() should still reclaim it since there are no cycles.
            gc.collect()

        assert provider.cleanup_called, (
            "Tool provider was not cleaned up when the function returned; Agent likely leaked due to a reference cycle"
        )
    finally:
        gc.enable()


def test_agent_with_tool_provider_cleaned_up_on_del():
    """Replicate the working case from issue #1732: Agent at module scope, explicitly deleted.

    In the issue, an Agent created at module level did not hang because module-level variables
    are cleared early during interpreter shutdown (while the runtime is still functional).
    This test verifies the equivalent: explicitly deleting the agent triggers immediate cleanup.
    """
    provider = _MockToolProvider()

    agent = Agent(tools=[provider])
    assert not provider.cleanup_called

    del agent

    if not provider.cleanup_called:
        # Deferred refcounting (Python 3.14+) may not collect immediately on del;
        # a single gc.collect() should still reclaim it since there are no cycles.
        gc.collect()

    assert provider.cleanup_called, "Tool provider was not cleaned up after del agent"


def test_tool_caller_raises_reference_error_after_agent_collected():
    """Verify _ToolCaller raises ReferenceError when the Agent has been garbage collected."""
    agent = Agent()
    caller = agent.tool_caller
    # Clear the weak reference by replacing it directly
    caller._agent_ref = weakref.ref(agent)
    del agent
    gc.collect()

    with pytest.raises(ReferenceError, match="Agent has been garbage collected"):
        _ = caller._agent


@pytest.mark.asyncio
async def test_direct_tool_stop_does_not_cancel_next_invocation():
    """Cancel state a direct agent.tool.stop(...) call sets is cleared when the call ends,
    so the next invocation runs to completion."""
    from strands.vended_tools import stop as stop_tool
    from tests.fixtures.mocked_model_provider import MockedModelProvider

    model = MockedModelProvider([{"role": "assistant", "content": [{"text": "ok"}]}])
    agent = Agent(model=model, tools=[stop_tool])

    agent.tool.stop(message="done", record_direct_tool_call=False)

    assert agent._deferred_cancel is False
    assert agent._cancel_message is None

    result = await agent.invoke_async("hi")
    assert result.stop_reason == "end_turn"


def test_cancel_reaches_a_running_direct_tool_call():
    """agent.cancel() from another thread sets the cancel_signal a direct tool call observes."""
    started = threading.Event()

    @tool(context=True)
    def wait_for_cancel(tool_context: ToolContext) -> str:
        """Block until cancelled."""
        started.set()
        return "cancelled" if tool_context.cancel_signal.wait(timeout=5) else "timed out"

    agent = Agent(tools=[wait_for_cancel])
    canceller = threading.Thread(target=lambda: started.wait(5) and agent.cancel())
    canceller.start()

    tru_result = agent.tool.wait_for_cancel(record_direct_tool_call=False)
    canceller.join()

    assert tru_result["content"] == [{"text": "cancelled"}]
    assert not agent.cancel_signal.is_set()


@pytest.mark.asyncio
async def test_cancel_during_overlapping_direct_tool_call_does_not_reach_next_invocation():
    """Regression test for issue #2156: a cancel of an invocation that overlaps a running
    direct tool call is cleared when the invocation ends, so the next invocation runs."""
    from strands.hooks import BeforeModelCallEvent
    from tests.fixtures.mocked_model_provider import MockedModelProvider

    started = threading.Event()
    release = threading.Event()

    @tool
    def slow() -> str:
        """Block until released."""
        started.set()
        release.wait(5)
        return "ok"

    response = {"role": "assistant", "content": [{"text": "done"}]}
    agent = Agent(model=MockedModelProvider([response, response]), tools=[slow])
    direct_call = threading.Thread(target=lambda: agent.tool.slow(record_direct_tool_call=False))
    direct_call.start()
    started.wait(5)

    cancelled = []

    def cancel_first_invocation(event: BeforeModelCallEvent) -> None:
        if not cancelled:
            cancelled.append(True)
            agent.cancel()

    agent.add_hook(cancel_first_invocation, BeforeModelCallEvent)
    try:
        tru_first = await agent.invoke_async("first")
        tru_next = await agent.invoke_async("next")
    finally:
        release.set()
        direct_call.join()

    assert tru_first.stop_reason == "cancelled"
    assert tru_next.stop_reason == "end_turn"


@pytest.mark.parametrize(
    "cancel_during_direct_call",
    [
        pytest.param(lambda agent: agent.cancel(), id="plain"),
        pytest.param(lambda agent: agent.cancel(message="m", after_current_tools=True), id="deferred"),
        pytest.param(lambda agent: agent.cancel(cancel_background_tasks=True), id="background_tasks"),
        pytest.param(lambda agent: agent.tool.stop(message="bye", record_direct_tool_call=False), id="stop_tool"),
    ],
)
def test_cancel_during_direct_tool_call_does_not_reach_an_invocation_started_later(cancel_during_direct_call):
    """Regression test for issue #2156: a cancel issued while only a direct tool call runs is
    dropped when an agent invocation starts, so that invocation runs to completion."""
    from strands.vended_tools import stop as stop_tool
    from tests.fixtures.mocked_model_provider import MockedModelProvider

    started = threading.Event()
    release = threading.Event()

    @tool
    def slow() -> str:
        """Block until released."""
        started.set()
        release.wait(5)
        return "ok"

    @tool
    def work() -> str:
        """Return immediately."""
        return "ok"

    tool_use = {"role": "assistant", "content": [{"toolUse": {"toolUseId": "t1", "name": "work", "input": {}}}]}
    response = {"role": "assistant", "content": [{"text": "done"}]}
    agent = Agent(model=MockedModelProvider([tool_use, response]), tools=[slow, work, stop_tool], callback_handler=None)
    direct_call = threading.Thread(target=lambda: agent.tool.slow(record_direct_tool_call=False))
    direct_call.start()
    started.wait(5)

    try:
        cancel_during_direct_call(agent)
        tru_result = agent("next")
    finally:
        release.set()
        direct_call.join()

    assert tru_result.stop_reason == "end_turn"


@pytest.mark.parametrize("tool_name", ["failing", "missing"])
def test_direct_tool_call_that_fails_leaves_the_agent_idle(tool_name):
    @tool
    def failing() -> str:
        """Raise."""
        raise RuntimeError("boom")

    agent = Agent(tools=[failing])

    with pytest.raises(AttributeError) if tool_name == "missing" else contextlib.nullcontext():
        getattr(agent.tool, tool_name)(record_direct_tool_call=False)

    assert (agent._invoking_depth, agent._direct_tool_calls) == (0, 0)
    agent.cancel()
    assert not agent.cancel_signal.is_set()
