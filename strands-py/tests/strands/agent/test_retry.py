"""Unit tests for retry strategy implementations."""

import asyncio
import math
import threading
from unittest.mock import Mock, patch

import pytest

from strands import ModelRetryStrategy
from strands.hooks import AfterInvocationEvent, AfterModelCallEvent, HookRegistry
from strands.retry import BackoffContext, ConstantBackoff, LinearBackoff, RetryDecision
from strands.retry.model_retry_strategy import _wait_for_retry_delay
from strands.types._events import EventLoopThrottleEvent
from strands.types.exceptions import ModelNetworkException, ModelThrottledException

# ModelRetryStrategy Tests


def test_model_retry_strategy_init_with_defaults():
    """Test ModelRetryStrategy initialization with default parameters."""
    strategy = ModelRetryStrategy()
    assert strategy._max_attempts == 6
    assert strategy._initial_delay == 4
    assert strategy._max_delay == 240
    assert strategy._current_attempt == 0


def test_model_retry_strategy_init_with_custom_parameters():
    """Test ModelRetryStrategy initialization with custom parameters."""
    strategy = ModelRetryStrategy(max_attempts=3, initial_delay=2, max_delay=60)
    assert strategy._max_attempts == 3
    assert strategy._initial_delay == 2
    assert strategy._max_delay == 60
    assert strategy._current_attempt == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("initial_delay", "max_delay", "exp_sleeps"),
    [
        (2, 32, [2, 4, 8, 16, 32, 32]),
        (10, 50, [10, 20, 40, 50, 50, 50]),
    ],
)
async def test_model_retry_strategy_default_backoff_doubles_up_to_max_delay(
    mock_sleep, initial_delay, max_delay, exp_sleeps
):
    strategy = ModelRetryStrategy(max_attempts=7, initial_delay=initial_delay, max_delay=max_delay)

    for _ in exp_sleeps:
        await strategy._handle_after_model_call(
            AfterModelCallEvent(agent=Mock(), exception=ModelThrottledException("Throttled"))
        )

    assert mock_sleep.sleep_calls == exp_sleeps


def test_model_retry_strategy_register_hooks():
    """Test that ModelRetryStrategy registers AfterModelCallEvent and AfterInvocationEvent callbacks."""
    strategy = ModelRetryStrategy()
    registry = HookRegistry()

    strategy.register_hooks(registry)

    # Verify AfterModelCallEvent callback was registered
    assert AfterModelCallEvent in registry._registered_callbacks
    assert len(registry._registered_callbacks[AfterModelCallEvent]) == 1

    # Verify AfterInvocationEvent callback was registered
    assert AfterInvocationEvent in registry._registered_callbacks
    assert len(registry._registered_callbacks[AfterInvocationEvent]) == 1


@pytest.mark.asyncio
async def test_model_retry_strategy_retry_on_throttle_exception_first_attempt(mock_sleep):
    """Test retry behavior on first ModelThrottledException."""
    strategy = ModelRetryStrategy(max_attempts=3, initial_delay=2, max_delay=60)
    mock_agent = Mock()

    event = AfterModelCallEvent(
        agent=mock_agent,
        exception=ModelThrottledException("Throttled"),
    )

    await strategy._handle_after_model_call(event)

    # Should set retry to True
    assert event.retry is True
    # Should sleep for initial_delay (attempt 0: 2 * 2^0 = 2)
    assert mock_sleep.sleep_calls == [2]
    # Should increment attempt
    assert strategy._current_attempt == 1


@pytest.mark.asyncio
async def test_model_retry_strategy_retry_on_network_exception(mock_sleep):
    strategy = ModelRetryStrategy(max_attempts=3, backoff=ConstantBackoff(delay=0.5))
    event = AfterModelCallEvent(agent=Mock(), exception=ModelNetworkException("connection dropped"))

    await strategy._handle_after_model_call(event)

    assert event.retry is True
    assert mock_sleep.sleep_calls == [0.5]


@pytest.mark.asyncio
async def test_model_retry_strategy_skips_delay_when_already_cancelled(monkeypatch):
    """A retry requested after cancellation does not start a backoff sleep."""

    async def unexpected_sleep(_delay):
        raise AssertionError("cancelled retry should not sleep")

    monkeypatch.setattr("strands.retry.model_retry_strategy.asyncio.sleep", unexpected_sleep)
    cancel_signal = threading.Event()
    cancel_signal.set()
    strategy = ModelRetryStrategy(max_attempts=3, initial_delay=2, max_delay=60)
    event = AfterModelCallEvent(
        agent=Mock(cancel_signal=cancel_signal),
        exception=ModelThrottledException("Throttled"),
    )

    await strategy._handle_after_model_call(event)

    assert event.retry is True


@pytest.mark.asyncio
async def test_wait_for_retry_delay_waits_until_delay_expires():
    """An uncancelled retry observes its full configured delay."""
    loop = asyncio.get_running_loop()
    started = loop.time()

    await _wait_for_retry_delay(0.1, threading.Event())

    assert loop.time() - started >= 0.1


@pytest.mark.asyncio
async def test_wait_for_retry_delay_returns_when_cancelled():
    """Cancellation interrupts a long retry delay."""
    loop = asyncio.get_running_loop()
    cancel_signal = threading.Event()
    loop.call_later(0.01, cancel_signal.set)

    await asyncio.wait_for(_wait_for_retry_delay(30, cancel_signal), timeout=1)

    assert cancel_signal.is_set()


@pytest.mark.asyncio
async def test_model_retry_strategy_exponential_backoff(mock_sleep):
    """Test exponential backoff calculation."""
    strategy = ModelRetryStrategy(max_attempts=5, initial_delay=2, max_delay=16)
    mock_agent = Mock()

    # Simulate multiple retries
    for _ in range(4):
        event = AfterModelCallEvent(
            agent=mock_agent,
            exception=ModelThrottledException("Throttled"),
        )
        await strategy._handle_after_model_call(event)
        assert event.retry is True

    # Verify exponential backoff with max_delay cap
    # attempt 0: 2*2^0=2, attempt 1: 2*2^1=4, attempt 2: 2*2^2=8, attempt 3: 2*2^3=16 (capped)
    assert mock_sleep.sleep_calls == [2, 4, 8, 16]


@pytest.mark.asyncio
async def test_model_retry_strategy_no_retry_after_max_attempts(mock_sleep):
    """Test that retry is not set after reaching max_attempts."""
    strategy = ModelRetryStrategy(max_attempts=2, initial_delay=2, max_delay=60)
    mock_agent = Mock()

    # First attempt
    event1 = AfterModelCallEvent(
        agent=mock_agent,
        exception=ModelThrottledException("Throttled"),
    )
    await strategy._handle_after_model_call(event1)
    assert event1.retry is True
    assert strategy._current_attempt == 1

    # Second attempt (at max_attempts)
    event2 = AfterModelCallEvent(
        agent=mock_agent,
        exception=ModelThrottledException("Throttled"),
    )
    await strategy._handle_after_model_call(event2)
    # Should NOT retry after reaching max_attempts
    assert event2.retry is False
    assert strategy._current_attempt == 2


@pytest.mark.asyncio
async def test_model_retry_strategy_no_retry_on_non_throttle_exception():
    """Test that retry is not set for non-throttling exceptions."""
    strategy = ModelRetryStrategy()
    mock_agent = Mock()

    event = AfterModelCallEvent(
        agent=mock_agent,
        exception=ValueError("Some other error"),
    )

    await strategy._handle_after_model_call(event)

    # Should not retry on non-throttling exceptions
    assert event.retry is False
    assert strategy._current_attempt == 0


@pytest.mark.asyncio
async def test_model_retry_strategy_no_retry_on_success():
    """Test that retry is not set when model call succeeds."""
    strategy = ModelRetryStrategy()
    mock_agent = Mock()

    event = AfterModelCallEvent(
        agent=mock_agent,
        stop_response=AfterModelCallEvent.ModelStopResponse(
            message={"role": "assistant", "content": [{"text": "Success"}]},
            stop_reason="end_turn",
        ),
    )

    await strategy._handle_after_model_call(event)

    # Should not retry on success
    assert event.retry is False


@pytest.mark.asyncio
async def test_model_retry_strategy_reset_on_success(mock_sleep):
    """Test that strategy resets attempt counter on successful call."""
    strategy = ModelRetryStrategy(max_attempts=3, initial_delay=2, max_delay=60)
    mock_agent = Mock()

    # First failure
    event1 = AfterModelCallEvent(
        agent=mock_agent,
        exception=ModelThrottledException("Throttled"),
    )
    await strategy._handle_after_model_call(event1)
    assert event1.retry is True
    assert strategy._current_attempt == 1
    # Should sleep for initial_delay (attempt 0: 2 * 2^0 = 2)
    assert mock_sleep.sleep_calls == [2]

    # Success - should reset
    event2 = AfterModelCallEvent(
        agent=mock_agent,
        stop_response=AfterModelCallEvent.ModelStopResponse(
            message={"role": "assistant", "content": [{"text": "Success"}]},
            stop_reason="end_turn",
        ),
    )
    await strategy._handle_after_model_call(event2)
    assert event2.retry is False
    # Should reset to initial state
    assert strategy._current_attempt == 0


@pytest.mark.asyncio
async def test_model_retry_strategy_skips_if_already_retrying():
    """Test that strategy skips processing if event.retry is already True."""
    strategy = ModelRetryStrategy(max_attempts=3, initial_delay=2, max_delay=60)
    mock_agent = Mock()

    event = AfterModelCallEvent(
        agent=mock_agent,
        exception=ModelThrottledException("Throttled"),
    )
    # Simulate another hook already set retry to True
    event.retry = True

    await strategy._handle_after_model_call(event)

    # Should not modify state since another hook already triggered retry
    assert strategy._current_attempt == 0
    assert event.retry is True


@pytest.mark.asyncio
async def test_model_retry_strategy_reset_on_after_invocation():
    """Test that strategy resets state on AfterInvocationEvent."""
    strategy = ModelRetryStrategy(max_attempts=3, initial_delay=2, max_delay=60)
    mock_agent = Mock()

    # Simulate some retry attempts
    strategy._current_attempt = 3

    event = AfterInvocationEvent(agent=mock_agent, result=Mock())
    await strategy._handle_after_invocation(event)

    # Should reset to initial state
    assert strategy._current_attempt == 0


@pytest.mark.asyncio
async def test_model_retry_strategy_backwards_compatible_event_set_on_retry(mock_sleep):
    """Test that _backwards_compatible_event_to_yield is set when retrying."""
    strategy = ModelRetryStrategy(max_attempts=3, initial_delay=2, max_delay=60)
    mock_agent = Mock()

    event = AfterModelCallEvent(
        agent=mock_agent,
        exception=ModelThrottledException("Throttled"),
    )

    await strategy._handle_after_model_call(event)

    # Should have set the backwards compatible event
    assert strategy._backwards_compatible_event_to_yield is not None
    assert isinstance(strategy._backwards_compatible_event_to_yield, EventLoopThrottleEvent)
    assert strategy._backwards_compatible_event_to_yield["event_loop_throttled_delay"] == 2


@pytest.mark.asyncio
async def test_model_retry_strategy_backwards_compatible_event_cleared_on_success():
    """Test that _backwards_compatible_event_to_yield is cleared on success."""
    strategy = ModelRetryStrategy(max_attempts=3, initial_delay=2, max_delay=60)
    mock_agent = Mock()

    # Set a previous backwards compatible event
    strategy._backwards_compatible_event_to_yield = EventLoopThrottleEvent(delay=2)

    event = AfterModelCallEvent(
        agent=mock_agent,
        stop_response=AfterModelCallEvent.ModelStopResponse(
            message={"role": "assistant", "content": [{"text": "Success"}]},
            stop_reason="end_turn",
        ),
    )

    await strategy._handle_after_model_call(event)

    # Should have cleared the backwards compatible event
    assert strategy._backwards_compatible_event_to_yield is None


@pytest.mark.asyncio
async def test_model_retry_strategy_backwards_compatible_event_not_set_on_max_attempts(mock_sleep):
    """Test that _backwards_compatible_event_to_yield is not set when max attempts reached."""
    strategy = ModelRetryStrategy(max_attempts=1, initial_delay=2, max_delay=60)
    mock_agent = Mock()

    event = AfterModelCallEvent(
        agent=mock_agent,
        exception=ModelThrottledException("Throttled"),
    )

    await strategy._handle_after_model_call(event)

    # Should not have set the backwards compatible event since max attempts reached
    assert strategy._backwards_compatible_event_to_yield is None
    assert event.retry is False


@pytest.mark.asyncio
async def test_model_retry_strategy_no_retry_when_no_exception_and_no_stop_response():
    """Test that retry is not set when there's no exception and no stop_response."""
    strategy = ModelRetryStrategy()
    mock_agent = Mock()

    # Event with neither exception nor stop_response
    event = AfterModelCallEvent(
        agent=mock_agent,
        exception=None,
        stop_response=None,
    )

    await strategy._handle_after_model_call(event)

    # Should not retry and should reset state
    assert event.retry is False
    assert strategy._current_attempt == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "exception, expect_retry",
    [
        (TimeoutError("timed out"), True),
        (ModelThrottledException("Throttled"), True),
        (ValueError("unrelated"), False),
    ],
)
async def test_model_retry_strategy_subclass_overrides_is_retryable(mock_sleep, exception, expect_retry):
    """Test that subclassing and overriding is_retryable controls which exceptions are retried."""

    class PermissiveRetryStrategy(ModelRetryStrategy):
        def is_retryable(self, exception: Exception) -> bool:
            return super().is_retryable(exception) or isinstance(exception, TimeoutError)

    strategy = PermissiveRetryStrategy(max_attempts=3, initial_delay=2, max_delay=60)
    mock_agent = Mock()

    event = AfterModelCallEvent(agent=mock_agent, exception=exception)
    await strategy._handle_after_model_call(event)

    assert event.retry is expect_retry


def _throttled_event():
    return AfterModelCallEvent(agent=Mock(), exception=ModelThrottledException("Throttled"))


@pytest.mark.asyncio
async def test_model_retry_strategy_uses_custom_backoff(mock_sleep):
    strategy = ModelRetryStrategy(max_attempts=4, backoff=LinearBackoff(base_delay=1.5, jitter="none"))

    for _ in range(3):
        await strategy._handle_after_model_call(_throttled_event())

    assert mock_sleep.sleep_calls == [1.5, 3.0, 4.5]


@pytest.mark.asyncio
async def test_model_retry_strategy_passes_backoff_context(mock_sleep):
    contexts = []

    class RecordingBackoff:
        def next_delay(self, context: BackoffContext) -> float:
            contexts.append(context)
            return 2.0

    strategy = ModelRetryStrategy(max_attempts=4, backoff=RecordingBackoff())
    with patch("strands.retry.model_retry_strategy.time.monotonic", side_effect=[100.0, 103.5, 110.0]):
        for _ in range(3):
            await strategy._handle_after_model_call(_throttled_event())

    assert contexts == [
        BackoffContext(attempt=1, elapsed=0.0, last_delay=None),
        BackoffContext(attempt=2, elapsed=3.5, last_delay=2.0),
        BackoffContext(attempt=3, elapsed=10.0, last_delay=2.0),
    ]


@pytest.mark.asyncio
async def test_model_retry_strategy_reset_clears_backoff_state(mock_sleep):
    contexts = []

    class RecordingBackoff:
        def next_delay(self, context: BackoffContext) -> float:
            contexts.append(context)
            return 1.0

    strategy = ModelRetryStrategy(backoff=RecordingBackoff())
    await strategy._handle_after_model_call(_throttled_event())
    await strategy._handle_after_invocation(Mock())
    await strategy._handle_after_model_call(_throttled_event())

    assert contexts[1] == BackoffContext(attempt=1, elapsed=0.0, last_delay=None)


def test_model_retry_strategy_uses_falsy_custom_backoff():
    class FalsyBackoff:
        def __bool__(self):
            return False

        def next_delay(self, context):
            return 7

    backoff = FalsyBackoff()

    assert ModelRetryStrategy(backoff=backoff)._backoff is backoff


def test_model_retry_strategy_accepts_infinite_max_delay():
    strategy = ModelRetryStrategy(max_delay=math.inf)
    delays = [strategy._backoff.next_delay(BackoffContext(attempt=attempt, elapsed=0)) for attempt in (1, 2, 3)]
    assert delays == [4, 8, 16]


@pytest.mark.parametrize("delay_kwargs", [{"initial_delay": 2}, {"max_delay": 60}])
def test_model_retry_strategy_rejects_backoff_with_delay_parameters(delay_kwargs):
    with pytest.raises(ValueError, match="cannot be combined with backoff"):
        ModelRetryStrategy(backoff=ConstantBackoff(), **delay_kwargs)


@pytest.mark.asyncio
async def test_model_retry_strategy_compute_retry_decision_override(mock_sleep):
    class FixedDecision(ModelRetryStrategy):
        async def compute_retry_decision(self, event):
            return RetryDecision(retry=True, wait=0.5)

    strategy = FixedDecision()
    event = AfterModelCallEvent(agent=Mock(), exception=ValueError("not throttling"))
    await strategy._handle_after_model_call(event)

    assert event.retry is True
    assert mock_sleep.sleep_calls == [0.5]
    assert strategy._backwards_compatible_event_to_yield == EventLoopThrottleEvent(delay=0.5)


@pytest.mark.asyncio
async def test_model_retry_strategy_compute_retry_decision_override_uses_attempt_count(mock_sleep):
    class AsyncDecision(ModelRetryStrategy):
        async def compute_retry_decision(self, event):
            return RetryDecision(retry=event.attempt_count < 2, wait=0.25)

    strategy = AsyncDecision()
    first = AfterModelCallEvent(agent=Mock(), exception=ValueError("x"), attempt_count=1)
    second = AfterModelCallEvent(agent=Mock(), exception=ValueError("x"), attempt_count=2)
    await strategy._handle_after_model_call(first)
    await strategy._handle_after_model_call(second)

    assert (first.retry, second.retry) == (True, False)
    assert mock_sleep.sleep_calls == [0.25]


@pytest.mark.asyncio
async def test_model_retry_strategy_compute_retry_decision_not_called_when_already_retrying():
    class Recording(ModelRetryStrategy):
        calls = 0

        async def compute_retry_decision(self, event):
            Recording.calls += 1
            return RetryDecision(retry=False)

    event = _throttled_event()
    event.retry = True
    await Recording()._handle_after_model_call(event)

    assert Recording.calls == 0


def _stop_event(stop_reason):
    return AfterModelCallEvent(
        agent=Mock(),
        stop_response=AfterModelCallEvent.ModelStopResponse(
            message={"role": "assistant", "content": [{"text": "partial"}]},
            stop_reason=stop_reason,
        ),
    )


async def _retries_of(strategy, events):
    for event in events:
        await strategy._handle_after_model_call(event)
    return [event.retry for event in events]


@pytest.mark.asyncio
@pytest.mark.parametrize("stop_reason", ["refusal", "content_filtered"])
async def test_model_retry_strategy_retries_a_refusal_at_once_until_refusal_retries_is_used_up(mock_sleep, stop_reason):
    strategy = ModelRetryStrategy(refusal_retries=2)

    retries = await _retries_of(strategy, [_stop_event(stop_reason) for _ in range(3)])

    assert (retries, mock_sleep.sleep_calls) == ([True, True, False], [])


@pytest.mark.asyncio
async def test_model_retry_strategy_does_not_retry_a_refusal_when_refusal_retries_is_not_set():
    retries = await _retries_of(ModelRetryStrategy(), [_stop_event("refusal")])

    assert retries == [False]


@pytest.mark.asyncio
async def test_model_retry_strategy_starts_a_fresh_refusal_budget_when_a_model_call_succeeds():
    strategy = ModelRetryStrategy(refusal_retries=1)

    retries = await _retries_of(
        strategy, [_stop_event("refusal"), _stop_event("end_turn"), _stop_event("refusal"), _stop_event("refusal")]
    )

    assert retries == [True, False, True, False]


@pytest.mark.asyncio
async def test_model_retry_strategy_starts_a_fresh_refusal_budget_when_the_invocation_ends():
    strategy = ModelRetryStrategy(refusal_retries=1)
    await _retries_of(strategy, [_stop_event("refusal")])

    await strategy._handle_after_invocation(AfterInvocationEvent(agent=Mock()))
    retries = await _retries_of(strategy, [_stop_event("refusal")])

    assert retries == [True]


@pytest.mark.asyncio
async def test_model_retry_strategy_does_not_use_the_refusal_budget_when_another_hook_already_retried():
    strategy = ModelRetryStrategy(refusal_retries=1)
    retried_elsewhere = _stop_event("refusal")
    retried_elsewhere.retry = True

    retries = await _retries_of(strategy, [retried_elsewhere, _stop_event("refusal")])

    assert retries == [True, True]


@pytest.mark.asyncio
@pytest.mark.parametrize("stop_reason", ["end_turn", "max_tokens", "guardrail_intervened"])
async def test_model_retry_strategy_leaves_other_stop_reasons_alone(stop_reason):
    retries = await _retries_of(ModelRetryStrategy(refusal_retries=3), [_stop_event(stop_reason)])

    assert retries == [False]


@pytest.mark.parametrize("refusal_retries", [-1, 1.5, "2"])
def test_model_retry_strategy_rejects_refusal_retries_that_is_not_a_whole_number(refusal_retries):
    with pytest.raises(ValueError, match="ModelRetryStrategy: refusal_retries must be an integer >= 0"):
        ModelRetryStrategy(refusal_retries=refusal_retries)
