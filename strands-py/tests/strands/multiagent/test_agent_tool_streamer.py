"""Tests for nested-agent tool stream wrapping."""

from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock

import pytest

from strands import Agent, tool
from strands.agent.agent_result import AgentResult
from strands.interrupt import Interrupt, InterruptException, _InterruptState
from strands.multiagent._agent_tool_streamer import (
    _INTERRUPTED_TURNS_KEY,
    _PARENT_LOOP_KEYS,
    _AgentToolStreamer,
    _ChildAgentAdapter,
    _ChildMultiAgentAdapter,
)
from strands.multiagent.base import Status
from strands.multiagent.graph import GraphResult
from strands.multiagent.swarm import SwarmResult
from strands.types._snapshot import Snapshot
from tests.fixtures.mocked_model_provider import MockedModelProvider

TOOL_USE = {"toolUseId": "t", "name": "tool", "input": {}}


async def _stream(*events: dict[str, Any]):
    """Yield test events."""
    for event in events:
        yield event


AGENT_ADAPTER = _ChildAgentAdapter(label="Child", agent_name="child")
MULTI_AGENT_ADAPTER = _ChildMultiAgentAdapter(label="Swarm")


@pytest.mark.parametrize("result_type", [GraphResult, SwarmResult])
def test_multiagent_adapter_classifies_graph_and_swarm_interrupts(result_type):
    result = result_type(status=Status.INTERRUPTED, interrupts=[Interrupt("approval", "confirm")])

    assert MULTI_AGENT_ADAPTER.classify(Mock(), result) == [Interrupt("approval", "confirm")]


def test_multiagent_adapter_reports_incomplete_result_with_its_label():
    result = SwarmResult(status=Status.FAILED, execution_count=2)

    assert MULTI_AGENT_ADAPTER.classify(Mock(), result) == (
        f"Swarm stopped before completing (status=failed, 2 iterations). Partial output:\n{result}"
    )


@pytest.mark.parametrize(
    ("stop_reason", "text", "expected"),
    [
        (
            "content_filtered",
            "half an answer\n",
            "Child stopped before finishing (stop_reason=content_filtered).\n\nPartial output:\nhalf an answer",
        ),
        ("refusal", "", "Child stopped before finishing (stop_reason=refusal)."),
    ],
)
def test_agent_adapter_reports_a_child_that_produced_no_answer_as_an_error(stop_reason, text, expected):
    result = Mock(spec=AgentResult, stop_reason=stop_reason, __str__=lambda self: text)

    assert AGENT_ADAPTER.classify(Mock(), result) == expected


@pytest.mark.parametrize("stop_reason", ["end_turn", "guardrail_intervened"])
def test_agent_adapter_treats_an_answer_as_success(stop_reason):
    assert AGENT_ADAPTER.classify(Mock(), Mock(stop_reason=stop_reason, __str__=lambda self: "answer")) is None


def test_agent_adapter_restores_system_prompt():
    child = Agent(
        model=MockedModelProvider([]),
        system_prompt=[{"text": "You research."}, {"cachePoint": {"type": "default"}}],
        callback_handler=None,
    )
    snapshot = AGENT_ADAPTER.take_snapshot(child)

    child.system_prompt = [*child.system_prompt_content, {"text": "injected"}]
    AGENT_ADAPTER.restore(child, snapshot)

    assert child.system_prompt_content == [{"text": "You research."}, {"cachePoint": {"type": "default"}}]


def test_multiagent_adapter_round_trips_orchestrator_state():
    source = Mock(id="swarm")
    source.serialize_state.return_value = {"status": "interrupted"}
    target = Mock(id="swarm", _interrupt_state=_InterruptState(activated=True))
    snapshot = MULTI_AGENT_ADAPTER.take_snapshot(source)

    awaiting_responses = MULTI_AGENT_ADAPTER.restore(target, Snapshot.from_dict(snapshot.to_dict()))

    assert awaiting_responses is True
    target.deserialize_state.assert_called_once_with({"status": "interrupted"})


@pytest.mark.asyncio
async def test_stream_skips_terminal_result_and_retains_it(alist):
    child = Mock()
    result = Mock(spec=AgentResult, stop_reason="completed", interrupts=[])
    tool_streamer = _AgentToolStreamer(
        interrupt_state=None,
        tool_use_id=TOOL_USE["toolUseId"],
        namespace="v1:test",
    )

    tru_events = await alist(
        tool_streamer.stream(AGENT_ADAPTER, child, _stream({"text": "progress"}, {"result": result}))
    )

    assert tru_events == [{"text": "progress"}]
    assert tool_streamer.result is result


@pytest.mark.asyncio
async def test_stream_stores_and_namespaces_child_interrupts(alist):
    child = Mock()
    child.take_snapshot.return_value = Snapshot(scope="agent", schema_version="1.0", data={}, app_data={})
    result = Mock(spec=AgentResult, stop_reason="interrupt", interrupts=[Interrupt("approval", "confirm")])
    tool_streamer = _AgentToolStreamer(
        interrupt_state=_InterruptState(),
        tool_use_id=TOOL_USE["toolUseId"],
        namespace="v1:test",
    )

    tru_events = await alist(tool_streamer.stream(AGENT_ADAPTER, child, _stream({"result": result})))

    assert tru_events == []
    assert tool_streamer.interrupts == [Interrupt("v1:test:t:approval", "confirm")]
    assert set(tool_streamer._interrupt_state.context[_INTERRUPTED_TURNS_KEY]) == {"t"}  # type: ignore[union-attr]


@pytest.mark.asyncio
async def test_stream_returns_error_when_child_does_not_produce_a_result(alist):
    child = Mock()
    tool_streamer = _AgentToolStreamer(interrupt_state=None, tool_use_id=TOOL_USE["toolUseId"], namespace="v1:test")

    tru_events = await alist(tool_streamer.stream(AGENT_ADAPTER, child, _stream({"text": "progress"})))

    assert tru_events == [
        {"text": "progress"},
    ]
    assert tool_streamer.error == "Child did not produce a result."


@pytest.mark.parametrize(
    "scope,adapter,wrap",
    [
        ("agent", AGENT_ADAPTER, lambda state: {"interrupt_state": state}),
        ("multiAgent", MULTI_AGENT_ADAPTER, lambda state: {"state": {"_internal_state": {"interrupt_state": state}}}),
    ],
)
def test_resume_reraises_unloadable_turns_that_still_await_an_approval(scope, adapter, wrap):
    interrupt = Interrupt("v1:test:t:approval", "confirm", response="approved")
    awaited = _InterruptState(interrupts={"approval": Interrupt("approval", "confirm")}, activated=True)
    parent_state = _InterruptState(
        interrupts={interrupt.id: interrupt},
        context={
            _INTERRUPTED_TURNS_KEY: {
                "t": {
                    "scope": scope,
                    "schema_version": "0.0",
                    "created_at": "2026-01-01T00:00:00+00:00",
                    "data": wrap(awaited.to_dict()),
                    "app_data": {},
                }
            }
        },
        activated=True,
    )
    child = Mock()
    tool_streamer = _AgentToolStreamer(
        interrupt_state=parent_state, tool_use_id=TOOL_USE["toolUseId"], namespace="v1:test"
    )

    responses = tool_streamer.resume(adapter, child, "unavailable")

    assert responses is None
    assert tool_streamer.interrupts == [Interrupt(interrupt.id, "confirm")]
    assert parent_state.context[_INTERRUPTED_TURNS_KEY]["t"]["schema_version"] == "0.0"


@pytest.mark.parametrize("turn", [None, "garbage", {"data": "x"}, {"data": {"interrupt_state": {"interrupts": 1}}}])
def test_resume_returns_error_when_saved_turn_is_missing_or_unreadable(turn):
    interrupt = Interrupt("v1:test:t:approval", "confirm", response="approved")
    parent_state = _InterruptState(
        interrupts={interrupt.id: interrupt},
        context={_INTERRUPTED_TURNS_KEY: {} if turn is None else {"t": turn}},
        activated=True,
    )
    child = Mock()
    child._interrupt_state = SimpleNamespace(activated=False)
    tool_streamer = _AgentToolStreamer(
        interrupt_state=parent_state, tool_use_id=TOOL_USE["toolUseId"], namespace="v1:test"
    )

    responses = tool_streamer.resume(AGENT_ADAPTER, child, "unavailable")

    assert responses is None
    assert tool_streamer.error == "unavailable"


@pytest.mark.asyncio
async def test_raise_unfinished_raises_from_stream_and_resume(alist):
    child = Mock()
    child.take_snapshot.return_value = Snapshot(scope="agent", schema_version="1.0", data={}, app_data={})
    result = Mock(spec=AgentResult, stop_reason="interrupt", interrupts=[Interrupt("approval", "confirm")])
    parent_state = _InterruptState()
    tool_streamer = _AgentToolStreamer(
        interrupt_state=parent_state, tool_use_id=TOOL_USE["toolUseId"], namespace="v1:test", raise_unfinished=True
    )

    with pytest.raises(InterruptException) as exc_info:
        await alist(tool_streamer.stream(AGENT_ADAPTER, child, _stream({"result": result})))
    assert exc_info.value.interrupt == Interrupt("v1:test:t:approval", "confirm")

    parent_state.interrupts = {exc_info.value.interrupt.id: exc_info.value.interrupt}
    parent_state.activated = True
    resumed = _AgentToolStreamer(
        interrupt_state=parent_state, tool_use_id=TOOL_USE["toolUseId"], namespace="v1:test", raise_unfinished=True
    )
    child._interrupt_state = SimpleNamespace(activated=False)
    with pytest.raises(RuntimeError, match="^unavailable$"):
        resumed.resume(AGENT_ADAPTER, child, "unavailable")


@pytest.mark.asyncio
async def test_stream_clears_completed_child_turn_and_preserves_siblings(alist):
    parent_state = _InterruptState(context={_INTERRUPTED_TURNS_KEY: {"t": {"snapshot": "child"}, "t2": {}}})
    child = Mock()
    child.cancel_signal.is_set.return_value = False
    result = Mock(spec=AgentResult, stop_reason="end_turn", interrupts=[])
    tool_streamer = _AgentToolStreamer(
        interrupt_state=parent_state, tool_use_id=TOOL_USE["toolUseId"], namespace="v1:test"
    )

    await alist(tool_streamer.stream(AGENT_ADAPTER, child, _stream({"result": result})))

    assert parent_state.context[_INTERRUPTED_TURNS_KEY] == {"t2": {}}


def test_parent_loop_keys_match_what_a_real_agent_writes():
    captured: dict[str, Any] = {}

    @tool(context=True)
    def capture(tool_context) -> str:
        """Record the invocation state the tool sees."""
        captured.update(tool_context.invocation_state)
        return "ok"

    def tool_use_message(tool_use_id):
        return {
            "role": "assistant",
            "content": [{"toolUse": {"toolUseId": tool_use_id, "name": "capture", "input": {}}}],
        }

    # Two cycles, so the second also carries event_loop_parent_cycle_id.
    agent = Agent(
        model=MockedModelProvider(
            [tool_use_message("t1"), tool_use_message("t2"), {"role": "assistant", "content": [{"text": "done"}]}]
        ),
        tools=[capture],
        callback_handler=None,
    )

    agent("go", invocation_state={"caller": True})

    assert set(captured) - {"caller"} == _PARENT_LOOP_KEYS
