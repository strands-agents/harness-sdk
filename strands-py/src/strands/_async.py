"""Private async execution utilities."""

import asyncio
import contextvars
from collections.abc import Awaitable, Callable
from concurrent.futures import ThreadPoolExecutor
from typing import TypeVar

T = TypeVar("T")


class _Bridge:
    """The temporary loop ``run_async`` creates, and the tasks it waits for before closing."""

    def __init__(self) -> None:
        self._loop = asyncio.get_running_loop()
        self._tasks: set[asyncio.Task] = set()

    def track(self, task: asyncio.Task) -> None:
        """Wait for ``task`` before closing, unless it runs on a loop that outlives this one."""
        if task.get_loop() is not self._loop:
            return
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def drain(self) -> None:
        """Wait for every tracked task, including tasks tracked while waiting."""
        while pending := [task for task in self._tasks if not task.done()]:
            await asyncio.gather(*pending, return_exceptions=True)


_RUN_ASYNC_BRIDGE: contextvars.ContextVar[_Bridge | None] = contextvars.ContextVar(
    "strands_run_async_bridge", default=None
)


def is_run_async_bridge() -> bool:
    """Return whether execution is inside the temporary sync bridge loop."""
    return _RUN_ASYNC_BRIDGE.get() is not None


def track_run_async_task(task: asyncio.Task) -> None:
    """Keep the temporary sync bridge loop open until ``task`` finishes.

    ``run_async`` closes its loop when it returns, which cancels any task still running on it.
    Use this for detached work that must not be lost, such as memory writes. A no-op outside
    the bridge.
    """
    bridge = _RUN_ASYNC_BRIDGE.get()
    if bridge is not None:
        bridge.track(task)


def run_async(async_func: Callable[[], Awaitable[T]]) -> T:
    """Run an async function in a separate thread to avoid event loop conflicts.

    This utility handles the common pattern of running async code from sync contexts
    by using ThreadPoolExecutor to isolate the async execution. Before the temporary
    loop closes, it waits for every task registered with ``track_run_async_task``,
    including tasks registered while it waits.

    Args:
        async_func: A callable that returns an awaitable

    Returns:
        The result of the async function
    """

    async def execute_async() -> T:
        bridge = _Bridge()
        # Set inside the loop's main task, so it is scoped to this run and copied into its tasks.
        _RUN_ASYNC_BRIDGE.set(bridge)
        try:
            return await async_func()
        finally:
            await bridge.drain()

    def execute() -> T:
        return asyncio.run(execute_async())

    with ThreadPoolExecutor() as executor:
        context = contextvars.copy_context()
        future = executor.submit(context.run, execute)
        return future.result()
