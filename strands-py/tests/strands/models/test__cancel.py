import asyncio
import gc
import inspect
import threading

import pytest

from strands.models._cancel import CANCELLED, await_unless_cancelled


@pytest.mark.asyncio
async def test_await_unless_cancelled_returns_the_result_without_a_signal():
    async def produce():
        return "event"

    tru_result = await await_unless_cancelled(produce(), None)
    exp_result = "event"
    assert tru_result == exp_result


@pytest.mark.asyncio
async def test_await_unless_cancelled_returns_the_result_when_it_completes_first():
    async def produce():
        await asyncio.sleep(0)
        return "event"

    tru_result = await await_unless_cancelled(produce(), threading.Event())
    exp_result = "event"
    assert tru_result == exp_result


@pytest.mark.asyncio
async def test_await_unless_cancelled_cancels_the_awaitable_when_the_signal_is_set_while_waiting():
    cancel_signal = threading.Event()
    started = asyncio.Event()
    cleaned_up = asyncio.Event()

    async def produce():
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            cleaned_up.set()

    waiter = asyncio.create_task(await_unless_cancelled(produce(), cancel_signal))
    await started.wait()
    cancel_signal.set()

    tru_result = await asyncio.wait_for(waiter, timeout=5)
    exp_result = CANCELLED
    assert tru_result is exp_result
    assert cleaned_up.is_set()


@pytest.mark.asyncio
async def test_await_unless_cancelled_does_not_start_the_awaitable_when_the_signal_is_already_set():
    cancel_signal = threading.Event()
    cancel_signal.set()
    started = False

    async def send():
        nonlocal started
        started = True

    request = send()
    tru_result = await asyncio.wait_for(await_unless_cancelled(request, cancel_signal), timeout=5)
    exp_result = CANCELLED
    assert tru_result is exp_result
    tru_started = started
    exp_started = False
    assert tru_started == exp_started
    tru_request_state = inspect.getcoroutinestate(request)
    exp_request_state = inspect.CORO_CLOSED
    assert tru_request_state == exp_request_state


@pytest.mark.asyncio
async def test_await_unless_cancelled_propagates_a_cancellation_of_the_awaitable_itself():
    """Only the signal yields CANCELLED; an awaitable cancelled by something else raises as it would unwrapped."""
    future = asyncio.get_running_loop().create_future()
    future.cancel()

    with pytest.raises(asyncio.CancelledError):
        await await_unless_cancelled(future, threading.Event())


@pytest.mark.asyncio
async def test_await_unless_cancelled_propagates_the_awaitable_error():
    async def produce():
        await asyncio.sleep(0)
        raise ValueError("stream failed")

    with pytest.raises(ValueError, match="stream failed"):
        await await_unless_cancelled(produce(), threading.Event())


@pytest.mark.asyncio
async def test_await_unless_cancelled_cancels_the_awaitable_when_the_caller_is_cancelled():
    started = asyncio.Event()
    cleaned_up = asyncio.Event()

    async def produce():
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            cleaned_up.set()

    waiter = asyncio.create_task(await_unless_cancelled(produce(), threading.Event()))
    await started.wait()
    waiter.cancel()

    with pytest.raises(asyncio.CancelledError):
        await waiter
    assert cleaned_up.is_set()


@pytest.mark.asyncio
async def test_await_unless_cancelled_keeps_a_result_that_arrives_with_the_signal():
    cancel_signal = threading.Event()

    async def produce():
        cancel_signal.set()
        return "event"

    tru_result = await await_unless_cancelled(produce(), cancel_signal)
    exp_result = "event"
    assert tru_result == exp_result


@pytest.mark.asyncio
async def test_await_unless_cancelled_retrieves_an_error_that_lands_as_the_caller_is_cancelled():
    """An awaitable that fails just as the caller is cancelled does not leave its error unretrieved."""
    loop = asyncio.get_running_loop()
    unhandled = []
    loop.set_exception_handler(lambda _, context: unhandled.append(context))
    request = loop.create_future()
    waiter = asyncio.create_task(await_unless_cancelled(request, threading.Event()))
    await asyncio.sleep(0)

    request.set_exception(ValueError("stream failed"))
    waiter.cancel()
    await asyncio.wait({waiter})
    tru_waiter_cancelled = waiter.cancelled()
    exp_waiter_cancelled = True
    assert tru_waiter_cancelled == exp_waiter_cancelled
    del request, waiter
    gc.collect()

    tru_unhandled = unhandled
    exp_unhandled = []
    assert tru_unhandled == exp_unhandled
