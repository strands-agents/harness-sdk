"""Unit tests for bidirectional streaming telemetry instrumentation.

Tests that spans are created, closed, and attributed correctly for:
- Session lifecycle (start/stop)
- Connection establishment (model.start)
- Response lifecycle (ResponseStart/ResponseComplete)
- Tool call execution
- Connection restart on timeout
- Barge-in events
- Usage accumulation
"""

import asyncio
import unittest.mock

import pytest
import pytest_asyncio
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor, SpanExporter, SpanExportResult
from opentelemetry.trace import StatusCode

import strands.bidi._telemetry as _telemetry
from strands import tool
from strands.bidi.agent import BidiAgent
from strands.bidi.hooks import (
    BidiAfterConnectionRestartEvent,
    BidiBeforeConnectionRestartEvent,
)
from strands.bidi.models import BidiModel, ConnectionTimeoutError
from strands.bidi.types import (
    BidiAudioDeltaEvent,
    BidiBargeInEvent,
    BidiConnectionStopEvent,
    BidiResponseStartEvent,
    BidiResponseStopEvent,
    BidiToolUseBlocksEvent,
    BidiTranscriptStartEvent,
    BidiUsageEvent,
)
from strands.telemetry.tracer import Tracer
from strands.types._events import ToolResultMessageEvent


class _InMemoryExporter(SpanExporter):
    """Collects finished spans in a list for test assertions."""

    def __init__(self):
        self.spans = []

    def export(self, spans):
        self.spans.extend(spans)
        return SpanExportResult.SUCCESS

    def shutdown(self):
        pass

    def get_finished_spans(self):
        return list(self.spans)


@tool(name="mock_tool")
async def mock_tool_func() -> str:
    """A mock tool.

    Returns:
        Result.
    """
    return "tool result"


@tool(name="current_span_tool")
async def current_span_tool() -> str:
    """Return the name of the current span.

    Returns:
        Span name.
    """
    return _current_span_name()


def _current_span_name():
    return getattr(trace.get_current_span(), "name", None)


@pytest.fixture(autouse=True)
def otel_setup():
    """Patch the tracer singleton to use an in-memory provider."""
    exporter = _InMemoryExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))

    import strands.telemetry.tracer as tracer_module

    # Get or create the tracer singleton, then swap its internal tracer
    tracer = tracer_module.get_tracer()
    original_tracer = tracer.tracer
    tracer.tracer = provider.get_tracer(tracer.service_name)

    yield exporter

    tracer.tracer = original_tracer


@pytest.fixture
def agent():
    model = unittest.mock.AsyncMock(spec=BidiModel)
    model.get_connection_config.return_value = {}
    model.restart = unittest.mock.AsyncMock()
    return BidiAgent(model=model, tools=[mock_tool_func])


@pytest_asyncio.fixture
async def loop(agent):
    return agent._loop


@pytest.mark.asyncio
async def test_session_span_created_on_start(loop, agent, agenerator, otel_setup):
    """Session span is created after model.start() succeeds."""
    agent.model.receive = unittest.mock.Mock(return_value=agenerator([]))

    await loop.start()

    assert loop._session_span is not None

    await loop.stop()

    spans = otel_setup.get_finished_spans()
    session_spans = [s for s in spans if "bidi_session" in s.name]
    assert len(session_spans) == 1
    assert session_spans[0].attributes["gen_ai.operation.name"] == "bidi_session"


@pytest.mark.asyncio
async def test_session_span_closed_on_stop(loop, agent, agenerator):
    """Session span is ended when stop() is called."""
    agent.model.receive = unittest.mock.Mock(return_value=agenerator([]))

    await loop.start()
    session_span = loop._session_span

    await loop.stop()

    assert loop._session_span is None
    assert not session_span.is_recording()


@pytest.mark.asyncio
async def test_session_span_current_in_model_reader(loop, agent, agenerator):
    """Spans made while reading the model nest under the session span."""
    span_names = []

    def receive():
        span_names.append(_current_span_name())
        return agenerator([])

    agent.model.receive = unittest.mock.Mock(side_effect=receive)

    await loop.start()
    await loop._model_task
    await loop.stop()

    assert span_names == ["bidi_session Strands Agents"]


@pytest.mark.asyncio
async def test_session_span_records_error_on_start_failure(loop, agent, otel_setup):
    """Session and connection spans record error when model.start() fails."""
    agent.model.start = unittest.mock.AsyncMock(side_effect=ConnectionError("bad credentials"))

    with pytest.raises(ConnectionError, match="bad credentials"):
        await loop.start()

    assert loop._session_span is None

    spans = otel_setup.get_finished_spans()
    session_spans = [s for s in spans if "bidi_session" in s.name]
    connect_spans = [s for s in spans if "bidi_connect" in s.name]

    assert len(session_spans) == 1
    assert session_spans[0].status.status_code == StatusCode.ERROR

    assert len(connect_spans) == 1
    assert connect_spans[0].status.status_code == StatusCode.ERROR


@pytest.mark.asyncio
async def test_connection_span_created_during_start(loop, agent, agenerator, otel_setup):
    """A bidi_connect span wraps model.start()."""
    agent.model.receive = unittest.mock.Mock(return_value=agenerator([]))

    await loop.start()
    await loop.stop()

    spans = otel_setup.get_finished_spans()
    connect_spans = [s for s in spans if "bidi_connect" in s.name]
    assert len(connect_spans) == 1
    assert connect_spans[0].attributes["gen_ai.operation.name"] == "bidi_connect"


@pytest.mark.asyncio
async def test_connection_span_current_during_start(loop, agent, agenerator):
    """Spans made while the model connects nest under the bidi_connect span."""
    span_names = []
    agent.model.start.side_effect = lambda **_: span_names.append(_current_span_name())
    agent.model.receive = unittest.mock.Mock(return_value=agenerator([]))

    await loop.start()
    await loop.stop()

    assert span_names == ["bidi_connect"]


@pytest.mark.asyncio
async def test_response_span_lifecycle(loop, agent, agenerator):
    """Response spans open on ResponseStart and close on ResponseComplete."""
    events = [
        BidiResponseStartEvent(response_id="resp-1"),
        BidiResponseStopEvent(response_id="resp-1"),
    ]
    agent.model.receive = unittest.mock.Mock(return_value=agenerator(events))

    await loop.start()

    received = []
    async for event in loop.receive():
        received.append(event)
        if isinstance(event, BidiResponseStopEvent):
            break

    assert len(received) == 2

    await loop.stop()


@pytest.mark.asyncio
async def test_response_span_records_response_id(loop, agent, agenerator, otel_setup):
    """Response spans identify the response."""
    events = [
        BidiResponseStartEvent(response_id="resp-2"),
        BidiResponseStopEvent(response_id="resp-2"),
    ]
    agent.model.receive = unittest.mock.Mock(return_value=agenerator(events))

    await loop.start()

    async for event in loop.receive():
        if isinstance(event, BidiResponseStopEvent):
            break

    await loop.stop()

    spans = otel_setup.get_finished_spans()
    response_spans = [s for s in spans if "bidi_response" in s.name]
    assert len(response_spans) == 1
    assert response_spans[0].attributes["gen_ai.response.id"] == "resp-2"


@pytest.mark.asyncio
async def test_response_span_records_time_to_first_audio(loop, agent, agenerator, otel_setup):
    """Response span records time to first audio when audio is emitted."""
    events = [
        BidiResponseStartEvent(response_id="resp-audio"),
        BidiAudioDeltaEvent(audio="", format="pcm", sample_rate=24000, channels=1, content_id="audio"),
        BidiResponseStopEvent(response_id="resp-audio"),
    ]
    agent.model.receive = unittest.mock.Mock(return_value=agenerator(events))

    await loop.start()

    async for event in loop.receive():
        if isinstance(event, BidiResponseStopEvent):
            break

    await loop.stop()

    spans = otel_setup.get_finished_spans()
    response_spans = [s for s in spans if "bidi_response" in s.name]
    assert len(response_spans) == 1
    assert response_spans[0].attributes["gen_ai.server.time_to_first_audio"] >= 0


@pytest.mark.asyncio
async def test_response_span_omits_time_to_first_audio_when_no_audio(loop, agent, agenerator, otel_setup):
    """Response span omits the time-to-first-audio attribute when no audio is emitted."""
    events = [
        BidiResponseStartEvent(response_id="resp-noaudio"),
        BidiResponseStopEvent(response_id="resp-noaudio"),
    ]
    agent.model.receive = unittest.mock.Mock(return_value=agenerator(events))

    await loop.start()

    async for event in loop.receive():
        if isinstance(event, BidiResponseStopEvent):
            break

    await loop.stop()

    spans = otel_setup.get_finished_spans()
    response_spans = [s for s in spans if "bidi_response" in s.name]
    assert len(response_spans) == 1
    assert "gen_ai.server.time_to_first_audio" not in response_spans[0].attributes


@pytest.mark.asyncio
@pytest.mark.parametrize("tool_count", [1, 2])
async def test_tool_call_span_created(loop, agent, agenerator, otel_setup, tool_count):
    """Each call in a tool group gets its own execution span."""
    tool_uses = [{"toolUseId": f"call-{index}", "name": "mock_tool", "input": {}} for index in range(tool_count)]
    events = [BidiToolUseBlocksEvent(tool_uses)]
    agent.model.receive = unittest.mock.Mock(return_value=agenerator(events))

    await loop.start()

    async for event in loop.receive():
        if isinstance(event, ToolResultMessageEvent):
            break

    await loop.stop()

    tru_spans = sorted(
        (span.attributes["gen_ai.tool.call.id"], span.attributes["gen_ai.tool.name"], span.status.status_code)
        for span in otel_setup.get_finished_spans()
        if "execute_tool" in span.name
    )
    exp_spans = [(call["toolUseId"], "mock_tool", StatusCode.OK) for call in tool_uses]
    assert tru_spans == exp_spans


@pytest.mark.asyncio
async def test_tool_call_span_current_during_tool(loop, agent, agenerator):
    """Spans made by a tool nest under its execute_tool span."""
    agent.tool_registry.process_tools([current_span_tool])
    tool_use = {"toolUseId": "t1", "name": "current_span_tool", "input": {}}
    agent.model.receive = unittest.mock.Mock(return_value=agenerator([BidiToolUseBlocksEvent([tool_use])]))

    await loop.start()

    async for event in loop.receive():
        if isinstance(event, ToolResultMessageEvent):
            break

    await loop.stop()

    tru_result = event["message"]["content"][0]["toolResult"]["content"]
    exp_result = [{"text": "execute_tool current_span_tool"}]
    assert tru_result == exp_result


@pytest.mark.asyncio
async def test_tool_call_span_closed_on_error(loop, agent, agenerator, otel_setup):
    """Tool call span is closed with error status when tool execution raises."""
    tool_use = {"toolUseId": "t1", "name": "mock_tool", "input": {}}
    events = [BidiToolUseBlocksEvent([tool_use])]
    agent.model.receive = unittest.mock.Mock(return_value=agenerator(events))
    agent._tool_executor._stream = unittest.mock.Mock(side_effect=RuntimeError("tool boom"))

    await loop.start()

    with pytest.raises(RuntimeError, match="tool boom"):
        async for _ in loop.receive():
            pass

    await loop.stop()

    spans = otel_setup.get_finished_spans()
    tool_spans = [s for s in spans if "execute_tool" in s.name]
    assert len(tool_spans) == 1
    assert tool_spans[0].status.status_code == StatusCode.ERROR


@pytest.mark.asyncio
async def test_connection_restart_span(loop, agent, agenerator, otel_setup):
    """Connection restart creates a span with error message."""
    timeout_error = ConnectionTimeoutError("8 minute timeout")
    close_event = BidiConnectionStopEvent(connection_id="test", reason="user_request")

    agent.model.receive = unittest.mock.Mock(side_effect=[timeout_error, agenerator([close_event])])

    await loop.start()

    received = []
    async for event in loop.receive():
        received.append(event)
        if len(received) >= 2:
            break

    await loop.stop()

    spans = otel_setup.get_finished_spans()
    restart_spans = [s for s in spans if "bidi_connection_restart" in s.name]
    assert len(restart_spans) == 1
    assert restart_spans[0].attributes["gen_ai.bidi.restart_reason"] == "timeout"
    assert restart_spans[0].attributes["gen_ai.bidi.restart_error_message"] == "8 minute timeout"


@pytest.mark.asyncio
async def test_restart_spans_current_during_restart(loop, agent, agenerator):
    """Spans made while restarting nest under the restart span, and the new reader's under the session span."""
    span_names = []
    timeout_error = ConnectionTimeoutError("8 minute timeout")
    close_event = BidiConnectionStopEvent(connection_id="test", reason="user_request")

    def receive():
        if span_names:
            span_names.append(_current_span_name())
            return agenerator([close_event])
        raise timeout_error

    agent.model.restart.side_effect = lambda *_, **__: span_names.append(_current_span_name())
    agent.model.receive = unittest.mock.Mock(side_effect=receive)

    await loop.start()

    async for event in loop.receive():
        if isinstance(event, BidiConnectionStopEvent):
            break

    await loop.stop()

    assert span_names == ["bidi_connection_restart", "bidi_session Strands Agents"]


@pytest.mark.asyncio
async def test_before_restart_hook_exception_propagates(loop, agent, agenerator):
    """A raising before-restart hook propagates out of receive() and leaves the send gate closed."""
    timeout_error = ConnectionTimeoutError("8 minute timeout")
    agent.model.receive = unittest.mock.Mock(side_effect=[timeout_error, agenerator([])])

    def raise_hook(event: BidiBeforeConnectionRestartEvent) -> None:
        raise RuntimeError("hook boom")

    agent.hooks.add_callback(BidiBeforeConnectionRestartEvent, raise_hook)

    await loop.start()

    with pytest.raises(RuntimeError, match="hook boom"):
        async for _ in loop.receive():
            pass

    assert not loop._send_gate.is_set()

    await loop.stop()


@pytest.mark.asyncio
async def test_restart_failure_propagates_and_reports(loop, agent, agenerator):
    """A failed restart surfaces to receive(), keeps the gate closed, and fires the after-restart hook."""
    timeout_error = ConnectionTimeoutError("8 minute timeout")
    agent.model.receive = unittest.mock.Mock(side_effect=[timeout_error, agenerator([])])
    agent.model.restart = unittest.mock.AsyncMock(side_effect=ConnectionError("restart failed"))

    after_errors = []
    agent.hooks.add_callback(BidiAfterConnectionRestartEvent, lambda event: after_errors.append(event.exception))

    await loop.start()

    with pytest.raises(ConnectionError, match="restart failed"):
        async for _ in loop.receive():
            pass

    assert not loop._send_gate.is_set()
    assert len(after_errors) == 1
    assert isinstance(after_errors[0], ConnectionError)

    await loop.stop()


@pytest.mark.asyncio
async def test_barge_in_event_recorded_on_session_span(loop, agent, agenerator, otel_setup):
    """Barge-in events are added to the session span."""
    events = [
        BidiResponseStartEvent(response_id="resp-3"),
        BidiBargeInEvent(),
        BidiResponseStopEvent(response_id="resp-3"),
    ]
    agent.model.receive = unittest.mock.Mock(return_value=agenerator(events))

    await loop.start()

    async for event in loop.receive():
        if isinstance(event, BidiResponseStopEvent):
            break

    await loop.stop()

    spans = otel_setup.get_finished_spans()
    session_spans = [s for s in spans if "bidi_session" in s.name]
    assert len(session_spans) == 1

    span_events = session_spans[0].events
    assert any(event.name == "bidi_barge_in" for event in span_events)


@pytest.mark.asyncio
async def test_usage_accumulation(loop, agent, agenerator, otel_setup):
    """Usage events accumulate tokens on the loop and session span."""
    events = [
        BidiUsageEvent(input_tokens=100, output_tokens=50, total_tokens=150, input_token_details={"cache_read": 20}),
        BidiUsageEvent(input_tokens=200, output_tokens=75, total_tokens=275),
    ]
    agent.model.receive = unittest.mock.Mock(return_value=agenerator(events))

    await loop.start()

    received = []
    async for event in loop.receive():
        received.append(event)
        if len(received) >= 2:
            break

    assert loop._accumulated_input_tokens == 300
    assert loop._accumulated_output_tokens == 125
    assert loop._accumulated_total_tokens == 425
    assert loop._accumulated_cache_read_tokens == 20

    await loop.stop()

    spans = otel_setup.get_finished_spans()
    session_spans = [s for s in spans if "bidi_session" in s.name]
    assert session_spans[0].attributes["gen_ai.usage.input_tokens"] == 300
    assert session_spans[0].attributes["gen_ai.usage.output_tokens"] == 125
    assert session_spans[0].attributes["gen_ai.usage.total_tokens"] == 425
    assert session_spans[0].attributes["gen_ai.usage.cache_read.input_tokens"] == 20
    # deprecated alias kept so existing consumers keep resolving, value-identical to the semconv name
    assert (
        session_spans[0].attributes["gen_ai.usage.cache_read_input_tokens"]
        == session_spans[0].attributes["gen_ai.usage.cache_read.input_tokens"]
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("remove_message", [False, True])
async def test_response_span_closed_on_model_error(loop, agent, otel_setup, remove_message):
    """Transcript cleanup preserves model errors and closes response spans."""
    model_error = RuntimeError("model crashed")

    async def failing_receive():
        yield BidiResponseStartEvent(response_id="resp-err")
        yield BidiTranscriptStartEvent("user", "user-transcript")
        if remove_message:
            agent.messages.pop(0)
        raise model_error

    agent.model.receive = unittest.mock.Mock(return_value=failing_receive())

    await loop.start()
    try:
        with pytest.raises(RuntimeError, match="model crashed") as exc_info:
            async for _ in loop.receive():
                pass
        assert exc_info.value is model_error
        await loop._model_task
    finally:
        await loop.stop()

    spans = otel_setup.get_finished_spans()
    response_spans = [s for s in spans if "bidi_response" in s.name]
    assert len(response_spans) == 1
    assert response_spans[0].status.status_code == StatusCode.ERROR


@pytest.mark.asyncio
async def test_session_span_records_error_raised_by_receive(loop, agent, agenerator, otel_setup):
    """The session span ends with the error that receive() raised, and the next session starts clean."""
    agent.model.receive = unittest.mock.Mock(side_effect=[RuntimeError("model crashed"), agenerator([])])

    await loop.start()

    with pytest.raises(RuntimeError, match="model crashed"):
        async for _ in loop.receive():
            pass

    await loop.stop()
    await loop.start()
    await loop.stop()

    tru_statuses = [
        (span.status.status_code, span.status.description)
        for span in otel_setup.get_finished_spans()
        if "bidi_session" in span.name
    ]
    exp_statuses = [(StatusCode.ERROR, "model crashed"), (StatusCode.OK, None)]
    assert tru_statuses == exp_statuses


@pytest.mark.asyncio
async def test_no_crash_without_otel_configured(loop, agent, agenerator):
    """Telemetry doesn't crash when OTel is not configured (no-op tracer)."""
    events = [
        BidiResponseStartEvent(response_id="resp-noop"),
        BidiResponseStopEvent(response_id="resp-noop"),
    ]
    agent.model.receive = unittest.mock.Mock(return_value=agenerator(events))

    await loop.start()

    async for event in loop.receive():
        if isinstance(event, BidiResponseStopEvent):
            break

    await loop.stop()


def test_end_session_span_latest_conventions_suppresses_deprecated_cache_name(monkeypatch):
    """Opting into the latest conventions emits the semconv cache name only, without the deprecated alias."""
    monkeypatch.setenv("OTEL_SEMCONV_STABILITY_OPT_IN", "gen_ai_latest_experimental")
    tracer = Tracer()
    span = unittest.mock.MagicMock()

    _telemetry.end_session_span(
        tracer, span, input_tokens=300, output_tokens=125, total_tokens=425, cache_read_input_tokens=20
    )

    emitted = span.set_attributes.call_args[0][0]
    assert emitted["gen_ai.usage.cache_read.input_tokens"] == 20
    assert "gen_ai.usage.cache_read_input_tokens" not in emitted


@pytest.mark.asyncio
async def test_tool_group_shutdown_closes_spans(loop, agent, agenerator, otel_setup):
    started = {name: asyncio.Event() for name in ("first", "second")}
    stopped = []

    @tool
    async def wait_for_shutdown(name: str) -> str:
        """Wait until cancelled by the agent."""
        started[name].set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.append(name)
        return "done"

    agent.tool_registry.register_tool(wait_for_shutdown)
    calls = [{"toolUseId": name, "name": wait_for_shutdown.tool_name, "input": {"name": name}} for name in started]
    agent.model.receive = unittest.mock.Mock(return_value=agenerator([BidiToolUseBlocksEvent(calls)]))
    await loop.start()
    try:
        await asyncio.wait_for(asyncio.gather(*(event.wait() for event in started.values())), 2)
    finally:
        await loop.stop()
    assert sorted(stopped) == ["first", "second"]
    tru_call_ids = sorted(
        span.attributes["gen_ai.tool.call.id"]
        for span in otel_setup.get_finished_spans()
        if "execute_tool" in span.name
    )
    exp_call_ids = ["first", "second"]
    assert tru_call_ids == exp_call_ids
