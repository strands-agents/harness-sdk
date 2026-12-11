"""Awaiting a provider call that stops as soon as the agent's cancellation signal is set."""

import asyncio
import enum
import inspect
import threading
from collections.abc import Awaitable
from typing import TypeVar

T = TypeVar("T")

_CANCEL_POLL_INTERVAL = 0.05


class _Cancelled(enum.Enum):
    CANCELLED = enum.auto()


CANCELLED = _Cancelled.CANCELLED
"""Returned by :func:`await_unless_cancelled` when the signal was set before the awaitable completed."""


async def await_unless_cancelled(awaitable: Awaitable[T], cancel_signal: threading.Event | None) -> T | _Cancelled:
    """Await ``awaitable``, giving up and cancelling it once ``cancel_signal`` is set.

    Args:
        awaitable: The provider call to wait for, such as the next event of a response stream.
        cancel_signal: The agent's cancellation signal, or None when the call cannot be cancelled.

    Returns:
        The awaitable's result, or ``CANCELLED`` when the signal was set first. An awaitable is not started once
        the signal is set; one that finishes in the same step the signal is seen keeps its result.
    """
    if cancel_signal is None:
        return await awaitable
    if cancel_signal.is_set():
        # Closed rather than dropped, so an unstarted coroutine raises no "never awaited" warning.
        if inspect.iscoroutine(awaitable):
            awaitable.close()
        return CANCELLED

    task = asyncio.ensure_future(awaitable)
    stopped = False
    try:
        # threading.Event has no async notification hook, so it is polled between short waits on the task.
        while not task.done() and not cancel_signal.is_set():
            await asyncio.wait({task}, timeout=_CANCEL_POLL_INTERVAL)
    finally:
        if not task.done():
            stopped = True
            task.cancel()
        # Also when the task already finished: a caller cancelled at that moment would otherwise leave its error
        # unretrieved.
        await asyncio.gather(task, return_exceptions=True)

    if stopped:
        return CANCELLED
    return task.result()
