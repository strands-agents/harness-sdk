"""The ``load_tools`` tool a model calls to load the input schemas of deferred tools.

Mirrors ``load-tools.ts`` in TypeScript.
"""

import weakref
from collections.abc import Callable, Sequence
from typing import TYPE_CHECKING

from ..types.tools import AgentTool, ToolContext, ToolResult
from .decorator import DecoratedFunctionTool, tool
from .executors._executor import _lookup_tool

if TYPE_CHECKING:
    from ..types.agent import LocalAgent

LOAD_TOOLS_TOOL_NAME = "load_tools"
"""Name of the tool a model calls to load the input schemas of deferred tools."""

_LOADERS: weakref.WeakSet[AgentTool] = weakref.WeakSet()
"""The loaders :func:`create_load_tools` made, told apart from a user's tool of the same name by identity."""


def is_load_tools(tool_instance: AgentTool | None) -> bool:
    """Whether a tool is the SDK's ``load_tools``, rather than a user's tool with that name."""
    return tool_instance is not None and tool_instance in _LOADERS


def create_load_tools(deferred_tools: Callable[["LocalAgent"], Sequence[str]]) -> DecoratedFunctionTool:
    """Create the tool a model calls to load deferred tools.

    It returns one ``toolReference`` per tool and nothing else, since the Claude API rejects a tool result that mixes
    tool references with other content. A name that isn't a deferred tool fails the whole call, so the model can call
    again with the right names.

    Args:
        deferred_tools: Returns the names of the agent's deferred tools.

    Returns:
        The ``load_tools`` tool.
    """

    @tool(name=LOAD_TOOLS_TOOL_NAME, context=True)
    def load_tools(names: list[str], tool_context: ToolContext) -> ToolResult:
        """Load tools whose parameters are not shown yet, so you can call them. Load every tool you need in one call.

        Args:
            names: Names of the tools to load.
            tool_context: Injected by the framework. Not user-facing.
        """
        if not names:
            raise ValueError("names must list at least one tool")
        agent = tool_context.agent
        loaded = loadable_names(agent, deferred_tools(agent), names)
        return {
            "toolUseId": tool_context.tool_use["toolUseId"],
            "status": "success",
            "content": [{"toolReference": {"name": name}} for name in loaded],
        }

    load_tools.tool_spec["inputSchema"]["json"]["properties"]["names"]["minItems"] = 1  # the decorator can't express it
    _LOADERS.add(load_tools)
    return load_tools


def loadable_names(agent: "LocalAgent", deferred: Sequence[str], requested: Sequence[str]) -> list[str]:
    """The names a load asks for, each once, when every one is a deferred tool.

    One bad name loads none, since a result that mixes tool references with text loses Claude's native references.

    Raises:
        ValueError: Naming each one that is no tool or is shown in full.
    """
    names = list(dict.fromkeys(requested))
    missing = [name for name in names if _lookup_tool(agent, name) is None]
    shown = [name for name in names if name not in deferred and name not in missing]
    if missing or shown:
        raise ValueError(_nothing_loaded(missing, shown))
    return names


def _nothing_loaded(missing: list[str], shown: list[str]) -> str:
    """Why a load loaded nothing, naming each tool it couldn't load and what to do instead."""
    reasons: list[str] = []
    if shown:
        reasons.append(
            _names_with(shown, "is shown in full, so call it directly", "are shown in full, so call them directly")
        )
    if missing:
        reasons.append(_names_with(missing, "is not a tool", "are not tools"))
    return f"Nothing loaded: {'; '.join(reasons)}. Load only tools whose parameters are not shown."


def _names_with(names: list[str], one: str, many: str) -> str:
    """The names, followed by the phrase that agrees with how many there are."""
    return f"{', '.join(names)} {one if len(names) == 1 else many}"
