"""Utilities for async operations."""

import asyncio
from collections.abc import Awaitable, Callable

from ._lock import _Lock
from ._task_group import _TaskGroup
from ._task_pool import _TaskPool

__all__ = ["_Lock", "_TaskGroup", "_TaskPool"]


async def stop_all(*funcs: Callable[..., Awaitable[None]]) -> None:
    """Call all stops in sequence and aggregate errors.

    A failure or cancellation in one stop call will not block subsequent stop calls.

    Args:
        funcs: Stop functions to call in sequence.

    Raises:
        asyncio.CancelledError: If any stop function is cancelled, even if others fail.
        RuntimeError: If any stop function raises an exception.
    """
    cancellation: asyncio.CancelledError | None = None
    exceptions = []
    for func in funcs:
        try:
            await func()
        except asyncio.CancelledError as error:
            cancellation = error
        except Exception as exception:
            exceptions.append({"func_name": func.__name__, "exception": repr(exception)})

    if cancellation is not None:
        raise cancellation

    if exceptions:
        raise RuntimeError(f"exceptions={exceptions} | failed stop sequence")
