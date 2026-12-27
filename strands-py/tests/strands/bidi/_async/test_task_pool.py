import asyncio

import pytest

from strands.bidi._async._task_pool import _TaskPool


@pytest.fixture
def task_pool() -> _TaskPool:
    return _TaskPool()


def test_len(task_pool):
    tru_len = len(task_pool)
    exp_len = 0
    assert tru_len == exp_len


@pytest.mark.asyncio
async def test_create(task_pool: _TaskPool) -> None:
    event = asyncio.Event()

    async def coro():
        await event.wait()

    task = task_pool.create(coro())

    tru_len = len(task_pool)
    exp_len = 1
    assert tru_len == exp_len

    event.set()
    await task

    tru_len = len(task_pool)
    exp_len = 0
    assert tru_len == exp_len


@pytest.mark.asyncio
async def test_cancel(task_pool: _TaskPool) -> None:
    event = asyncio.Event()

    async def coro():
        await event.wait()

    task = task_pool.create(coro())
    await task_pool.cancel()

    tru_len = len(task_pool)
    exp_len = 0
    assert tru_len == exp_len

    assert task.done()


@pytest.mark.asyncio
async def test_cancel_caller_cancelled(task_pool: _TaskPool) -> None:
    # guards against cancel() swallowing a cancellation of its caller (#6980)
    event = asyncio.Event()
    unwinding = asyncio.Event()

    async def coro():
        try:
            await event.wait()
        except asyncio.CancelledError:
            unwinding.set()
            await event.wait()  # still unwinding when the caller is cancelled

    task_pool.create(coro())
    cancel_task = asyncio.create_task(task_pool.cancel())
    await unwinding.wait()
    cancel_task.cancel()

    with pytest.raises(asyncio.CancelledError):
        await cancel_task


@pytest.mark.asyncio
async def test_cancel_exception(task_pool: _TaskPool) -> None:
    # guards against a task's exception being lost when another task ends cancelled (#6980)
    event = asyncio.Event()

    async def coro():
        await event.wait()

    async def failing_coro():
        try:
            await event.wait()
        except asyncio.CancelledError as error:
            raise ValueError("task failed") from error

    task_pool.create(coro())
    task_pool.create(failing_coro())
    await asyncio.sleep(0)  # let the tasks reach their await

    with pytest.raises(ValueError, match="task failed"):
        await task_pool.cancel()
