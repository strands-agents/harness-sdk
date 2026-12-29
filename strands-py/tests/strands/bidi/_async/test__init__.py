import asyncio
from unittest.mock import AsyncMock

import pytest

from strands.bidi._async import stop_all, stop_on_failure


@pytest.mark.asyncio
async def test_stop_exception():
    func1 = AsyncMock()
    func2 = AsyncMock(side_effect=ValueError("stop 2 failed"))
    func3 = AsyncMock()
    func4 = AsyncMock(side_effect=ValueError("stop 4 failed"))

    with pytest.raises(Exception, match=r"failed stop sequence") as exc_info:
        await stop_all(func1, func2, func3, func4)

    func1.assert_called_once()
    func2.assert_called_once()
    func3.assert_called_once()
    func4.assert_called_once()

    tru_message = str(exc_info.value)
    assert "ValueError('stop 2 failed')" in tru_message
    assert "ValueError('stop 4 failed')" in tru_message


@pytest.mark.asyncio
async def test_stop_cancellation():
    # guards against a cancelled stop skipping the stops after it (#6980)
    func1 = AsyncMock(side_effect=asyncio.CancelledError)
    func2 = AsyncMock(side_effect=ValueError("stop 2 failed"))
    func3 = AsyncMock()

    with pytest.raises(asyncio.CancelledError):
        await stop_all(func1, func2, func3)

    func1.assert_called_once()
    func2.assert_called_once()
    func3.assert_called_once()


@pytest.mark.asyncio
async def test_stop_success():
    func1 = AsyncMock()
    func2 = AsyncMock()
    func3 = AsyncMock()

    await stop_all(func1, func2, func3)

    func1.assert_called_once()
    func2.assert_called_once()
    func3.assert_called_once()


@pytest.mark.asyncio
async def test_stop_on_failure_success():
    stop = AsyncMock()

    async with stop_on_failure(stop):
        pass

    stop.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("error_type", [RuntimeError, asyncio.CancelledError], ids=["error", "cancellation"])
async def test_stop_on_failure_stops_and_raises(error_type):
    stop = AsyncMock()
    error = error_type("start failed")

    with pytest.raises(error_type) as exc_info:
        async with stop_on_failure(stop):
            raise error

    assert exc_info.value is error
    stop.assert_awaited_once()


@pytest.mark.asyncio
async def test_stop_on_failure_keeps_error_when_stop_fails(caplog):
    error = RuntimeError("start failed")

    with pytest.raises(RuntimeError) as exc_info:
        async with stop_on_failure(AsyncMock(side_effect=ValueError("stop failed"))):
            raise error

    assert exc_info.value is error
    assert "error=<stop failed> | stop failed after a failed start" in caplog.text
