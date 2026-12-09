"""Tests for _async module."""

import asyncio
import threading

import pytest

from strands._async import run_async, track_run_async_task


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


def test_run_async_waits_for_tracked_tasks_before_closing():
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


def test_run_async_does_not_wait_for_tracked_tasks_on_another_loop():
    """A task on a loop that outlives the bridge is left running, not awaited across loops."""
    other_loop = asyncio.new_event_loop()
    threading.Thread(target=other_loop.run_forever, daemon=True).start()

    async def start_on_other_loop():
        async def start():
            task = asyncio.ensure_future(asyncio.sleep(60))
            track_run_async_task(task)
            return task

        return await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(start(), other_loop))

    task = run_async(start_on_other_loop)

    assert task.done() is False
    other_loop.call_soon_threadsafe(task.cancel)
    other_loop.call_soon_threadsafe(other_loop.stop)
