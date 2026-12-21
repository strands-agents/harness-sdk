"""Fixtures for agent tests."""

from unittest.mock import AsyncMock

import pytest

try:
    from strands.multiagent.a2a._compat import A2A_V1
except ImportError:  # the `a2a` extra is not installed
    A2A_V1 = None

# The A2A test modules build a2a-sdk objects of one major line, and only one line is installed: `*_v0_3.py` runs on
# a2a-sdk 0.3, its unsuffixed twin on 1.x.
if A2A_V1 is not None:
    collect_ignore = ["test_a2a_agent_v0_3.py" if A2A_V1 else "test_a2a_agent.py"]


@pytest.fixture
def mock_sleep(monkeypatch):
    """Mock retry waits to avoid delays in tests and track requested delays."""
    sleep_calls = []

    async def _mock_sleep(delay, _cancel_signal):
        sleep_calls.append(delay)

    mock = AsyncMock(side_effect=_mock_sleep)
    monkeypatch.setattr("strands.retry.model_retry_strategy._wait_for_retry_delay", mock)

    # Return both the mock and the sleep_calls list for verification
    mock.sleep_calls = sleep_calls
    return mock
