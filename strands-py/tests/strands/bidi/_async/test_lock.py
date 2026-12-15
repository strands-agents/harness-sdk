import asyncio

import pytest

from strands.bidi._async._lock import _Lock
from strands.types.exceptions import ConcurrencyException


@pytest.fixture
def lock() -> _Lock:
    return _Lock("lock held by caller")


@pytest.mark.asyncio
async def test_lock_raises_when_holder_awaits_task_that_acquires(lock: _Lock) -> None:
    async def acquire():
        async with lock:
            pass

    async with lock:
        with pytest.raises(ConcurrencyException, match="lock held by caller"):
            await asyncio.create_task(acquire())


@pytest.mark.asyncio
async def test_lock_raises_on_reentry_through_another_lock(lock: _Lock) -> None:
    async with lock:
        async with _Lock("other lock held by caller"):
            with pytest.raises(ConcurrencyException, match="^lock held by caller$"):
                async with lock:
                    pass


@pytest.mark.asyncio
@pytest.mark.parametrize("reacquired", [False, True])
async def test_lock_waits_for_task_started_by_holder_after_release(lock: _Lock, reacquired: bool) -> None:
    acquiring = asyncio.Event()

    async def acquire():
        acquiring.set()
        async with lock:
            pass

    async with lock:
        task = asyncio.create_task(acquire())

    if reacquired:
        async with lock:
            await acquiring.wait()
            assert not task.done()

    await task
