"""Lock that raises instead of deadlocking when its holder tries to acquire it again."""

import asyncio
import contextvars
from typing import Any

from ...types.exceptions import ConcurrencyException

# Locks held by the current task or by the task that started it, one token per acquisition.
_HELD: contextvars.ContextVar[frozenset[object]] = contextvars.ContextVar("_HELD", default=frozenset())


class _Lock:
    """An asyncio.Lock that raises when the holder, or a task it started, tries to acquire it again.

    asyncio.Lock deadlocks in that case. Other tasks wait as usual, as does a task the holder started once the
    holder releases.
    """

    def __init__(self, error: str) -> None:
        """Set up the lock.

        Args:
            error: Message of the ConcurrencyException raised on re-entry.
        """
        self._lock = asyncio.Lock()
        self._error = error
        self._token: object | None = None

    async def __aenter__(self) -> None:
        """Acquire the lock.

        Raises:
            ConcurrencyException: If the caller holds the lock, or was started by the task that holds it.
        """
        if self._token in _HELD.get():
            raise ConcurrencyException(self._error)

        await self._lock.acquire()
        self._token = object()
        _HELD.set(_HELD.get() | {self._token})

    async def __aexit__(self, *_: Any) -> None:
        """Release the lock."""
        _HELD.set(_HELD.get() - {self._token})
        self._token = None
        self._lock.release()
