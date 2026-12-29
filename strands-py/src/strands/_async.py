"""Private async execution utilities."""

import asyncio
import contextvars
from collections.abc import Awaitable, Callable
from concurrent.futures import ThreadPoolExecutor
from typing import TypeVar

T = TypeVar("T")

# The tasks ``run_async`` waits for before its temporary loop closes, or ``None`` outside that loop.
_RUN_ASYNC_BRIDGE: contextvars.ContextVar[set[asyncio.Task] | None] = contextvars.ContextVar(
    "strands_run_async_bridge", default=None
)


def is_run_async_bridge() -> bool:
    """Return whether execution is inside the temporary sync bridge loop."""
    return _RUN_ASYNC_BRIDGE.get() is not None


def track_run_async_task(task: asyncio.Task) -> None:
    """Keep the temporary sync bridge loop open until ``task`` finishes.

    ``run_async`` closes its loop when it returns, which cancels any task still running on it.
    A no-op outside the bridge.
    """
    tasks = _RUN_ASYNC_BRIDGE.get()
    if tasks is not None:
        tasks.add(task)


async def wait_for_tasks(tasks: set[asyncio.Task]) -> None:
    """Wait for the running loop's tasks in ``tasks``, including tasks added while waiting."""
    loop = asyncio.get_running_loop()
    # Copy first, since another loop's thread can change the set while this one reads it.
    while pending := [task for task in tasks.copy() if task.get_loop() is loop and not task.done()]:
        await asyncio.gather(*pending, return_exceptions=True)


def run_async(async_func: Callable[[], Awaitable[T]]) -> T:
    """Run an async function in a separate thread to avoid event loop conflicts.

    This utility handles the common pattern of running async code from sync contexts
    by using ThreadPoolExecutor to isolate the async execution. Before the temporary
    loop closes, it waits for every task registered with ``track_run_async_task``,
    including tasks registered while it waits. It waits whether ``async_func`` returns
    or raises, so an error reaches the caller only after those tasks finish.

    Args:
        async_func: A callable that returns an awaitable

    Returns:
        The result of the async function
    """

    async def execute_async() -> T:
        tasks: set[asyncio.Task] = set()
        # Set inside the loop's main task, so it is scoped to this run and copied into its tasks.
        _RUN_ASYNC_BRIDGE.set(tasks)
        try:
            return await async_func()
        finally:
            await wait_for_tasks(tasks)

    def execute() -> T:
        return asyncio.run(execute_async())

    with ThreadPoolExecutor() as executor:
        context = contextvars.copy_context()
        future = executor.submit(context.run, execute)
        return future.result()


class PerLoopLock:
    """An ``asyncio.Lock`` for an object that is used from more than one event loop.

    An ``asyncio.Lock`` that a task has waited on only works on that task's loop, and every synchronous agent
    call runs on a new loop. This keeps one lock per loop, so it does not exclude tasks on different loops.
    """

    def __init__(self) -> None:
        """Initialize with no locks."""
        # Each loop's lock and how many tasks hold or wait for it. An entry goes away with its last task, so a
        # loop is not kept alive. Only a loop's own thread touches its entry.
        self._locks: dict[asyncio.AbstractEventLoop, tuple[asyncio.Lock, int]] = {}

    async def __aenter__(self) -> None:
        """Acquire the running loop's lock."""
        loop = asyncio.get_running_loop()
        lock, tasks = self._locks.get(loop) or (asyncio.Lock(), 0)
        self._locks[loop] = (lock, tasks + 1)
        try:
            await lock.acquire()
        except BaseException:
            self._leave(loop)
            raise

    async def __aexit__(self, *_: object) -> None:
        """Release the running loop's lock."""
        loop = asyncio.get_running_loop()
        self._locks[loop][0].release()
        self._leave(loop)

    def _leave(self, loop: asyncio.AbstractEventLoop) -> None:
        """Count one task less on ``loop``, forgetting the lock after the last one."""
        lock, tasks = self._locks[loop]
        if tasks == 1:
            del self._locks[loop]
        else:
            self._locks[loop] = (lock, tasks - 1)


def raised_while_closing(error: BaseException) -> bool:
    """Return whether ``error`` was raised while an async generator was being closed.

    Such an error replaces the ``GeneratorExit`` it was raised under. A handler that catches it must re-raise it
    without yielding, since a generator that yields while it is being closed fails with ``RuntimeError``.
    """
    seen: set[int] = set()
    context = error.__context__
    while context is not None and id(context) not in seen:
        if isinstance(context, GeneratorExit):
            return True
        seen.add(id(context))
        context = context.__context__
    return False
