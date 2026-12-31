"""Tests for _async module."""

import asyncio
import gc
import weakref

import pytest

from strands._async import PerLoopLock, run_async, track_run_async_task


def test_run_async_with_return_value():
    """Test run_async returns correct value."""

    async def async_with_value():
        return 42

    result = run_async(async_with_value)
    assert result == 42


def test_run_async_exception_propagation():
    """Test that exceptions are properly propagated."""

    async def async_with_exception():
        raise ValueError("test exception")

    with pytest.raises(ValueError, match="test exception"):
        run_async(async_with_exception)


def test_run_async_waits_for_tracked_tasks_before_returning():
    """Tracked tasks finish before the loop closes, including tasks tracked while waiting."""
    completed = []

    async def write(name):
        await asyncio.sleep(0.01)
        completed.append(name)

    async def write_then_track_another():
        await write("first")
        track_run_async_task(asyncio.ensure_future(write("second")))

    async def start_writes():
        track_run_async_task(asyncio.ensure_future(write_then_track_another()))
        return "returned"

    result = run_async(start_writes)

    assert result == "returned"
    assert completed == ["first", "second"]


def test_run_async_waits_for_tracked_tasks_before_raising():
    """An error from the async function reaches the caller after tracked tasks finish."""
    completed = []

    async def write(name):
        await asyncio.sleep(0.01)
        completed.append(name)

    async def start_write_then_raise():
        track_run_async_task(asyncio.ensure_future(write("first")))
        raise ValueError("test exception")

    with pytest.raises(ValueError, match="test exception"):
        run_async(start_write_then_raise)

    assert completed == ["first"]


@pytest.mark.asyncio
async def test_run_async_skips_tracked_tasks_on_another_loop():
    """A tracked task on the caller's loop is left running instead of awaited across loops."""
    release = asyncio.Event()
    task = asyncio.ensure_future(release.wait())

    async def track():
        track_run_async_task(task)

    run_async(track)

    assert task.done() is False
    release.set()
    await task


def test_per_loop_lock_does_not_keep_a_loop_alive():
    lock = PerLoopLock()

    async def overlap():
        async def hold():
            async with lock:
                await asyncio.sleep(0)

        tasks = [asyncio.create_task(hold()) for _ in range(3)]
        await asyncio.sleep(0)
        tasks[1].cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    loop = asyncio.new_event_loop()
    loop.run_until_complete(overlap())
    loop.close()
    loop_reference = weakref.ref(loop)
    del loop
    gc.collect()

    assert loop_reference() is None
