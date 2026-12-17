"""Retry strategy for model invocations.

Retry strategies implement the HookProvider protocol and register callbacks for AfterModelCallEvent to determine
when and how to retry failed model calls.
"""

import asyncio
import logging
import threading
import time
from typing import Any

from ..hooks.events import AfterInvocationEvent, AfterModelCallEvent
from ..hooks.registry import HookProvider, HookRegistry
from ..types._events import EventLoopThrottleEvent, TypedEvent
from ..types.event_loop import _REFUSAL_STOP_REASONS, StopReason
from ..types.exceptions import ModelNetworkException, ModelThrottledException
from .backoff_strategy import BackoffContext, BackoffStrategy, ExponentialBackoff
from .retry_strategy import RetryDecision

logger = logging.getLogger(__name__)

_DEFAULT_MAX_ATTEMPTS = 6
_DEFAULT_INITIAL_DELAY = 4
_DEFAULT_MAX_DELAY = 240


async def _wait_for_retry_delay(delay: float, cancel_signal: threading.Event) -> None:
    """Wait for a retry delay or cancellation without blocking an executor thread."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + delay
    # threading.Event has no async notification hook; poll as the Agent's external-signal linker does.
    while not cancel_signal.is_set():
        remaining = deadline - loop.time()
        if remaining <= 0:
            return
        await asyncio.sleep(min(remaining, 0.05))


class ModelRetryStrategy(HookProvider):
    """Default retry strategy for model throttling and network failures.

    Retries model calls on retryable exceptions (``ModelThrottledException`` and ``ModelNetworkException`` by
    default), waiting between attempts for the delay computed by ``backoff``.
    Without ``backoff``, delay doubles after each attempt: initial_delay, initial_delay*2, initial_delay*4, etc.,
    capped at max_delay. State resets after successful calls.

    With defaults (initial_delay=4, max_delay=240, max_attempts=6), delays are:
    4s → 8s → 16s → 32s → 64s (5 retries before giving up on the 6th attempt).

    The attempt budget counts only failures this strategy retries; retries requested by other hooks do not consume
    it.

    With ``refusal_retries``, a response that a safety filter stopped (``refusal`` or ``content_filtered``) is
    retried at once, up to that many times per model call. The refused response stays out of the conversation.

    An instance holds per-invocation retry state, so it should back a single agent at a time. Sharing one instance
    across agents that run concurrently is unsupported; create one instance per agent.

    Extension points:

    - Override ``is_retryable`` to expand or narrow the set of retryable exceptions.
    - Pass a ``BackoffStrategy`` to change the delay between retries.
    - Override ``compute_retry_decision`` for full control over whether and how long to wait.

    Args:
        max_attempts: Total model attempts before re-raising the exception.
        initial_delay: Base delay in seconds for the default exponential backoff.
        max_delay: Upper bound in seconds for the default exponential backoff.
        backoff: Strategy that computes the delay between retries.
        refusal_retries: Times to call the model again after a safety filter stops its response.
    """

    def __init__(
        self,
        *,
        max_attempts: int = _DEFAULT_MAX_ATTEMPTS,
        initial_delay: float | None = None,
        max_delay: float | None = None,
        backoff: BackoffStrategy | None = None,
        refusal_retries: int = 0,
    ):
        """Initialize the retry strategy.

        Args:
            max_attempts: Total model attempts before re-raising the exception. Defaults to 6.
            initial_delay: Base delay in seconds for the default exponential backoff; used for the first retry,
                then doubles. Defaults to 4.
            max_delay: Upper bound in seconds for the default exponential backoff. Defaults to 240.
            backoff: Strategy that computes the delay between retries. Defaults to a jitter-free
                ``ExponentialBackoff`` built from ``initial_delay`` and ``max_delay``. Note that the built-in
                backoffs default to ``jitter="full"`` when constructed directly; pass ``jitter="none"`` to keep the
                deterministic default schedule.
            refusal_retries: Times to call the model again, at once, after a safety filter stops its response
                (``refusal`` or ``content_filtered``). Defaults to 0.

        Raises:
            ValueError: If ``backoff`` is combined with ``initial_delay`` or ``max_delay``, or ``refusal_retries``
                is not an integer >= 0.
        """
        if backoff is not None and (initial_delay is not None or max_delay is not None):
            raise ValueError(
                f"{type(self).__name__}: initial_delay and max_delay cannot be combined with backoff; "
                "configure the delays on the backoff instead"
            )
        if not isinstance(refusal_retries, int) or refusal_retries < 0:
            raise ValueError(
                f"{type(self).__name__}: refusal_retries must be an integer >= 0 (got {refusal_retries!r})"
            )

        self._max_attempts = max_attempts
        self._initial_delay = _DEFAULT_INITIAL_DELAY if initial_delay is None else initial_delay
        self._max_delay = _DEFAULT_MAX_DELAY if max_delay is None else max_delay
        self._backoff: BackoffStrategy = (
            ExponentialBackoff(base_delay=self._initial_delay, max_delay=self._max_delay, jitter="none")
            if backoff is None
            else backoff
        )
        self._refusal_retries = refusal_retries
        self._current_attempt = 0
        self._refusals_retried = 0
        self._last_delay: float | None = None
        self._first_failure_at: float | None = None
        self._backwards_compatible_event_to_yield: TypedEvent | None = None

    def is_retryable(self, exception: Exception) -> bool:
        """Whether the exception should be retried.

        Args:
            exception: The exception raised by the model call.

        Returns:
            True if the exception should trigger a retry, False otherwise.
        """
        return isinstance(exception, (ModelThrottledException, ModelNetworkException))

    async def compute_retry_decision(self, event: AfterModelCallEvent) -> RetryDecision:
        """Decide whether to retry the failed model call, and how long to wait first.

        Called only for failed model calls that no other hook has already marked for retry.

        Each call for a retryable exception consumes one attempt from the ``max_attempts`` budget. An override that
        returns its own ``RetryDecision`` without calling ``super()`` neither consumes nor is bounded by that budget,
        so it must enforce its own limit.

        Args:
            event: The AfterModelCallEvent for the failed model call.

        Returns:
            ``RetryDecision(retry=False)`` to let the exception propagate, or ``RetryDecision(retry=True, wait=...)``
            to retry after sleeping for ``wait`` seconds.
        """
        if event.exception is None or not self.is_retryable(event.exception):
            return RetryDecision(retry=False)

        self._current_attempt += 1
        if self._current_attempt >= self._max_attempts:
            logger.debug(
                "current_attempt=<%d>, max_attempts=<%d> | max retry attempts reached, not retrying",
                self._current_attempt,
                self._max_attempts,
            )
            return RetryDecision(retry=False)

        now = time.monotonic()
        if self._first_failure_at is None:
            self._first_failure_at = now
        delay = self._backoff.next_delay(
            BackoffContext(
                attempt=self._current_attempt,
                elapsed=now - self._first_failure_at,
                last_delay=self._last_delay,
            )
        )
        self._last_delay = delay

        logger.debug(
            "retry_delay_seconds=<%s>, max_attempts=<%s>, current_attempt=<%s> "
            "| %s encountered | delaying before next retry",
            delay,
            self._max_attempts,
            self._current_attempt,
            type(event.exception).__name__,
        )
        return RetryDecision(retry=True, wait=delay)

    def register_hooks(self, registry: HookRegistry, **kwargs: Any) -> None:
        """Register callbacks for AfterModelCallEvent and AfterInvocationEvent.

        Args:
            registry: The hook registry to register callbacks with.
            **kwargs: Additional keyword arguments for future extensibility.
        """
        registry.add_callback(AfterModelCallEvent, self._handle_after_model_call)
        registry.add_callback(AfterInvocationEvent, self._handle_after_invocation)

    def _reset_retry_state(self) -> None:
        """Reset retry state to initial values."""
        self._current_attempt = 0
        self._refusals_retried = 0
        self._last_delay = None
        self._first_failure_at = None

    async def _handle_after_invocation(self, event: AfterInvocationEvent) -> None:
        """Reset retry state after invocation completes.

        Args:
            event: The AfterInvocationEvent signaling invocation completion.
        """
        self._reset_retry_state()

    async def _handle_after_model_call(self, event: AfterModelCallEvent) -> None:
        """Handle model call completion and determine if retry is needed.

        If the call failed and ``compute_retry_decision`` asks for a retry, sleeps for the decided delay and sets
        event.retry to True. A response a safety filter stopped is retried at once while ``refusal_retries`` allows.
        Other successful calls reset the retry state to prepare for future calls.

        Args:
            event: The AfterModelCallEvent containing call results or exception.
        """
        self._backwards_compatible_event_to_yield = None

        # Another hook already triggered a retry; don't stack additional delay on top.
        if event.retry:
            return

        if event.stop_response is not None:
            if self._retries_refusal(event.stop_response.stop_reason):
                event.retry = True
                return
            logger.debug(
                "stop_reason=<%s> | model call succeeded, resetting retry state",
                event.stop_response.stop_reason,
            )
            self._reset_retry_state()
            return

        if event.exception is None:
            self._reset_retry_state()
            return

        decision = await self.compute_retry_decision(event)
        # RetryDecision guarantees wait is set when retry is True; the None check narrows the type.
        if not decision.retry or decision.wait is None:
            return

        self._backwards_compatible_event_to_yield = EventLoopThrottleEvent(delay=decision.wait)
        # Wait for the delay or cancellation, whichever comes first.
        await _wait_for_retry_delay(decision.wait, event.agent.cancel_signal)
        # Set retry so the event loop can observe cancellation before another model call.
        event.retry = True

    def _retries_refusal(self, stop_reason: StopReason) -> bool:
        if stop_reason not in _REFUSAL_STOP_REASONS or self._refusals_retried >= self._refusal_retries:
            return False
        self._refusals_retried += 1
        logger.debug(
            "stop_reason=<%s>, refusal_retry=<%d>, refusal_retries=<%d> "
            "| safety filter stopped the model response, retrying",
            stop_reason,
            self._refusals_retried,
            self._refusal_retries,
        )
        return True
