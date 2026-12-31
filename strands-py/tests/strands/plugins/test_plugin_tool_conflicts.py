"""Tests for plugin tool registration conflicts."""

from unittest.mock import MagicMock

import pytest

from strands import Agent
from strands.plugins import Plugin
from strands.tools import tool


class _PingPlugin(Plugin):
    """Plugin exposing a single tool named 'ping'."""

    def __init__(self, name: str) -> None:
        self._name = name
        super().__init__()

    @property
    def name(self) -> str:
        return self._name

    @tool
    def ping(self) -> str:
        """Ping.

        Returns:
            The plugin name.
        """
        return self._name


@tool
def ping() -> str:
    """Ping.

    Returns:
        A fixed reply.
    """
    return "agent"


def test_second_plugin_with_same_tool_name_raises():
    """A second plugin exposing the same tool name must not silently replace the first."""
    with pytest.raises(ValueError, match=r"tool_name=<ping>, plugin_name=<b> \| tool already registered"):
        Agent(model=MagicMock(), plugins=[_PingPlugin("a"), _PingPlugin("b")])


def test_plugin_tool_conflicting_with_agent_tool_raises():
    """A plugin tool that collides with a tool passed through ``tools`` is rejected."""
    with pytest.raises(ValueError, match=r"tool_name=<ping>, plugin_name=<a> \| tool already registered"):
        Agent(model=MagicMock(), tools=[ping], plugins=[_PingPlugin("a")])
