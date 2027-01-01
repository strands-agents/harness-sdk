"""Integration tests for Agent retry_strategy parameter."""

import asyncio
import threading
from unittest.mock import ANY, Mock

import pytest

from strands import Agent, ConstantBackoff, ModelRetryStrategy
from strands.event_loop.event_loop import INITIAL_DELAY, MAX_ATTEMPTS, MAX_DELAY
from strands.hooks import AfterModelCallEvent, BeforeModelCallEvent
from strands.types.exceptions import ModelNetworkException, ModelThrottledException
from tests.fixtures.mocked_model_provider import MockedModelProvider

# Agent Retry Strategy Initialization Tests


def test_agent_with_default_retry_strategy():
    """Test that Agent uses ModelRetryStrategy by default when retry_strategy is not provided."""
    agent = Agent()

    # Should have a retry_strategy
    assert agent._retry_strategy is not None

    # Should be ModelRetryStrategy with default parameters
    assert isinstance(agent._retry_strategy, ModelRetryStrategy)
    assert agent._retry_strategy._max_attempts == 6
    assert agent._retry_strategy._initial_delay == 4
    assert agent._retry_strategy._max_delay == 240


def test_agent_with_retry_strategy_none_disables_retries():
    """Test that Agent disables retries when retry_strategy=None is explicitly passed."""
    agent = Agent(retry_strategy=None)

    # Should have a retry_strategy with max_attempts=1 (no retries)
    assert agent._retry_strategy is not None
    assert isinstance(agent._retry_strategy, ModelRetryStrategy)
    assert agent._retry_strategy._max_attempts == 1


def test_agent_with_custom_model_retry_strategy():
    """Test Agent initialization with custom ModelRetryStrategy parameters."""
    custom_strategy = ModelRetryStrategy(max_attempts=3, initial_delay=2, max_delay=60)
    agent = Agent(retry_strategy=custom_strategy)

    assert agent._retry_strategy is custom_strategy
    assert agent._retry_strategy._max_attempts == 3
    assert agent._retry_strategy._initial_delay == 2
    assert agent._retry_strategy._max_delay == 60


def test_agent_rejects_invalid_retry_strategy_type():
    """Test that Agent raises ValueError for non-ModelRetryStrategy retry_strategy."""

    class FakeRetryStrategy:
        pass

    with pytest.raises(ValueError, match="retry_strategy must be an instance of ModelRetryStrategy"):
        Agent(retry_strategy=FakeRetryStrategy())


def test_agent_accepts_subclass_of_model_retry_strategy():
    """Test that Agent accepts subclasses of ModelRetryStrategy."""

    class CustomRetryStrategy(ModelRetryStrategy):
        pass

    Agent(retry_strategy=CustomRetryStrategy())  # does not raise


def test_agent_default_retry_strategy_uses_event_loop_constants():
    """Test that default retry strategy uses constants from event_loop module."""
    agent = Agent()

    assert agent._retry_strategy._max_attempts == MAX_ATTEMPTS
    assert agent._retry_strategy._initial_delay == INITIAL_DELAY
    assert agent._retry_strategy._max_delay == MAX_DELAY


def test_retry_strategy_registered_as_hook():
    """Test that retry_strategy is registered with the hook system."""
    custom_strategy = ModelRetryStrategy(max_attempts=3)
    agent = Agent(retry_strategy=custom_strategy)

    # Verify retry strategy callback is registered
    callbacks = list(agent.hooks.get_callbacks_for(AfterModelCallEvent(agent=agent, exception=None)))

    # Should have at least one callback (from retry strategy)
    assert len(callbacks) > 0

    # Verify one of the callbacks is from the retry strategy
    assert any(
        callback.__self__ is custom_strategy if hasattr(callback, "__self__") else False for callback in callbacks
    )


# Agent Retry Behavior Tests


@pytest.mark.asyncio
async def test_agent_retries_with_default_strategy(mock_sleep):
    """Test that Agent retries on throttling with default ModelRetryStrategy."""
    # Create a model that fails twice with throttling, then succeeds
    model = Mock()
    model.stream.side_effect = [
        ModelThrottledException("ThrottlingException"),
        ModelThrottledException("ThrottlingException"),
        MockedModelProvider([{"role": "assistant", "content": [{"text": "Success after retries"}]}]).stream([]),
    ]

    agent = Agent(model=model)

    result = agent.stream_async("test prompt")
    events = [event async for event in result]

    # Should have succeeded after retries - just check we got events
    assert len(events) > 0

    # Should have slept twice (for two retries)
    assert len(mock_sleep.sleep_calls) == 2
    # First retry: 4 seconds
    assert mock_sleep.sleep_calls[0] == 4
    # Second retry: 8 seconds (exponential backoff)
    assert mock_sleep.sleep_calls[1] == 8


@pytest.mark.asyncio
async def test_agent_retries_network_exception_with_default_strategy(mock_sleep):
    model = Mock()
    model.stream.side_effect = [
        ModelNetworkException("connection dropped"),
        MockedModelProvider([{"role": "assistant", "content": [{"text": "ok"}]}]).stream([]),
    ]

    result = await Agent(model=model).invoke_async("hi")

    assert result.message["content"] == [{"text": "ok"}]
    assert mock_sleep.sleep_calls == [4]


@pytest.mark.asyncio
async def test_agent_retries_stream_that_ends_without_message_stop(mock_sleep):
    """A stream that ends without messageStop is a failed model call, not a silent truncated end_turn."""

    async def truncated_stream(*args, **kwargs):
        yield {"messageStart": {"role": "assistant"}}
        yield {"contentBlockDelta": {"delta": {"text": "partial"}}}
        # No messageStop: the provider aborted the stream mid-body.

    model = Mock()
    model.stream.side_effect = [
        truncated_stream(),
        MockedModelProvider([{"role": "assistant", "content": [{"text": "ok"}]}]).stream([]),
    ]

    result = await Agent(model=model).invoke_async("hi")

    assert result.message["content"] == [{"text": "ok"}]
    assert mock_sleep.sleep_calls == [4]


@pytest.mark.asyncio
async def test_agent_truncated_stream_raises_after_retries_exhausted(mock_sleep):
    """A persistently truncated stream surfaces the failure once the retry budget is spent."""

    def truncated_stream(*args, **kwargs):
        async def gen():
            yield {"messageStart": {"role": "assistant"}}
            yield {"contentBlockDelta": {"delta": {"text": "partial"}}}

        return gen()

    model = Mock()
    model.stream.side_effect = [truncated_stream() for _ in range(6)]

    with pytest.raises(ModelNetworkException):
        await Agent(model=model).invoke_async("hi")

    assert len(mock_sleep.sleep_calls) == 5


@pytest.mark.parametrize("use_external_signal", [False, True])
@pytest.mark.asyncio
async def test_agent_cancel_interrupts_retry_backoff_without_another_model_call(use_external_signal):
    """Cancellation during retry backoff settles promptly without re-entering the provider."""
    model = Mock()
    model.stream.side_effect = [
        ModelThrottledException("ThrottlingException"),
        MockedModelProvider([{"role": "assistant", "content": [{"text": "unexpected retry"}]}]).stream([]),
    ]
    strategy = ModelRetryStrategy(max_attempts=3, initial_delay=30, max_delay=30)
    agent = Agent(model=model, retry_strategy=strategy)
    external_signal = threading.Event()
    first_failure = asyncio.Event()
    hook_events: list[type] = []

    async def record_before(_event: BeforeModelCallEvent) -> None:
        hook_events.append(BeforeModelCallEvent)

    async def record_after(event: AfterModelCallEvent) -> None:
        hook_events.append(AfterModelCallEvent)
        if isinstance(event.exception, ModelThrottledException):
            first_failure.set()

    agent.add_hook(record_before, BeforeModelCallEvent)
    agent.add_hook(record_after, AfterModelCallEvent)
    if use_external_signal:
        invocation = asyncio.create_task(agent.invoke_async("test prompt", cancel_signal=external_signal))
    else:
        invocation = asyncio.create_task(agent.invoke_async("test prompt"))
    await first_failure.wait()
    if use_external_signal:
        external_signal.set()
    else:
        agent.cancel()

    result = await asyncio.wait_for(invocation, timeout=1)

    assert hook_events == [BeforeModelCallEvent, AfterModelCallEvent]
    assert result.message == {
        "role": "assistant",
        "content": [{"text": "Cancelled by user"}],
        "metadata": {
            "usage": {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0},
            "metrics": {"latencyMs": 0},
        },
        "tracking_id": ANY,
    }
    assert result.stop_reason == "cancelled"
    assert model.stream.call_count == 1


@pytest.mark.asyncio
async def test_agent_respects_max_attempts(mock_sleep):
    """Test that Agent respects max_attempts in retry strategy."""
    # Create a model that always fails
    model = Mock()
    model.stream.side_effect = ModelThrottledException("ThrottlingException")

    # Use custom strategy with max 2 attempts
    custom_strategy = ModelRetryStrategy(max_attempts=2, initial_delay=1, max_delay=60)
    agent = Agent(model=model, retry_strategy=custom_strategy)

    with pytest.raises(ModelThrottledException):
        result = agent.stream_async("test prompt")
        _ = [event async for event in result]

    # Should have attempted max_attempts times, which means (max_attempts - 1) sleeps
    # Attempt 0: fail, sleep
    # Attempt 1: fail, no more attempts
    assert len(mock_sleep.sleep_calls) == 1


# Backwards Compatibility Tests


@pytest.mark.asyncio
async def test_event_loop_throttle_event_emitted(mock_sleep):
    """Test that EventLoopThrottleEvent is still emitted for backwards compatibility."""
    # Create a model that fails once with throttling, then succeeds
    model = Mock()
    model.stream.side_effect = [
        ModelThrottledException("ThrottlingException"),
        MockedModelProvider([{"role": "assistant", "content": [{"text": "Success"}]}]).stream([]),
    ]

    agent = Agent(model=model)

    result = agent.stream_async("test prompt")
    events = [event async for event in result]

    # Should have EventLoopThrottleEvent in the stream
    throttle_events = [e for e in events if "event_loop_throttled_delay" in e]
    assert len(throttle_events) > 0

    # Should have the correct delay value
    assert throttle_events[0]["event_loop_throttled_delay"] > 0


@pytest.mark.asyncio
async def test_agent_no_retry_when_retry_strategy_none(mock_sleep):
    """Test that Agent does not retry when retry_strategy=None."""
    # Create a model that fails with throttling
    model = Mock()
    model.stream.side_effect = ModelThrottledException("ThrottlingException")

    # Explicitly disable retries
    agent = Agent(model=model, retry_strategy=None)

    with pytest.raises(ModelThrottledException):
        result = agent.stream_async("test prompt")
        _ = [event async for event in result]

    # Should not have slept at all (no retries)
    assert len(mock_sleep.sleep_calls) == 0


@pytest.mark.asyncio
async def test_agent_retries_with_custom_backoff(mock_sleep):
    model = Mock()
    model.stream.side_effect = [
        ModelThrottledException("ThrottlingException"),
        ModelThrottledException("ThrottlingException"),
        MockedModelProvider([{"role": "assistant", "content": [{"text": "Success"}]}]).stream([]),
    ]
    agent = Agent(model=model, retry_strategy=ModelRetryStrategy(max_attempts=3, backoff=ConstantBackoff(delay=0.25)))

    result = await agent.invoke_async("test prompt")

    assert result.message["content"][0]["text"] == "Success"
    assert mock_sleep.sleep_calls == [0.25, 0.25]


@pytest.mark.asyncio
async def test_hook_requested_retries_do_not_consume_retry_budget(mock_sleep):
    model = Mock()
    model.stream.side_effect = [
        ValueError("transient"),
        ValueError("transient"),
        ModelThrottledException("ThrottlingException"),
        ModelThrottledException("ThrottlingException"),
        MockedModelProvider([{"role": "assistant", "content": [{"text": "Success"}]}]).stream([]),
    ]
    agent = Agent(model=model, retry_strategy=ModelRetryStrategy(max_attempts=3, initial_delay=1))
    attempt_counts = []

    def retry_value_errors(event: AfterModelCallEvent) -> None:
        attempt_counts.append(event.attempt_count)
        if isinstance(event.exception, ValueError):
            event.retry = True

    agent.hooks.add_callback(AfterModelCallEvent, retry_value_errors)

    result = await agent.invoke_async("test prompt")

    assert result.message["content"][0]["text"] == "Success"
    assert mock_sleep.sleep_calls == [1, 2]
    assert attempt_counts == [1, 2, 3, 4, 5]
