"""Support direct tool calls through agent.

Example:
    ```
    agent = Agent(tools=[my_tool])
    agent.tool.my_tool()
    await agent.tool.my_tool.invoke_async()
    async for event in agent.tool.my_tool.stream_async():
        ...
    ```
"""

import contextlib
import json
import random
import weakref
from collections.abc import AsyncGenerator, Iterator
from typing import TYPE_CHECKING, Any, cast

from .._async import run_async
from ..tools.executors._executor import ToolExecutor
from ..types._events import ToolInterruptEvent
from ..types.content import ContentBlock, Message
from ..types.events import ToolResultEvent
from ..types.exceptions import ConcurrencyException
from ..types.tools import ToolResult, ToolUse

if TYPE_CHECKING:
    from ..agent import Agent
    from ..bidi.agent import BidiAgent


def _reserve_message_history(agent: "Agent | BidiAgent") -> bool:
    """Take the agent's invocation lock for a recorded direct tool call.

    Returns:
        Whether the lock was taken; a bidirectional agent has none.

    Raises:
        ConcurrencyException: If the agent is invoking, or the bidirectional agent is running.
    """
    from ..agent import Agent  # Locally imported to avoid circular reference

    if isinstance(agent, Agent):
        if not agent._concurrency.try_acquire_lock():
            raise ConcurrencyException(
                "Direct tool call cannot be made while the agent is in the middle of an invocation. "
                "Set record_direct_tool_call=False to allow direct tool calls during agent invocation."
            )
        return True
    if agent._started:
        raise ConcurrencyException(
            "Direct tool call cannot be recorded while the bidirectional agent is running. "
            "Set record_direct_tool_call=False to allow direct tool calls during an active session."
        )
    return False


@contextlib.contextmanager
def _direct_tool_call_scope(agent: "Agent | BidiAgent", *, record: bool) -> Iterator[None]:
    """Hold the agent for one direct tool call.

    A recorded call holds the invocation lock, and the call counts as running so agent.cancel() reaches the tool
    through its cancel_signal.
    """
    from ..agent import Agent  # Locally imported to avoid circular reference

    acquired_lock = record and _reserve_message_history(agent)
    if isinstance(agent, Agent):
        agent._enter_invocation(direct_tool_call=True)
    try:
        # The name is resolved by the caller and looked up again by the executor; both must see one tool list.
        agent.tool_registry._hold_provider_refreshes()
        yield
    finally:
        agent.tool_registry._release_provider_refreshes()
        if isinstance(agent, Agent):
            agent._exit_invocation(direct_tool_call=True)
            if acquired_lock:
                agent._concurrency.release_lock()


class ToolHandle:
    """One tool on ``agent.tool``, called by the application instead of the model.

    Returned by ``agent.tool.<name>``; not constructed directly.

    Call it to block for the result, await ``invoke_async``, or iterate ``stream_async`` for the tool's events. Each
    form records the call in the message history unless ``record_direct_tool_call`` is false. ``user_message_override``
    and ``record_direct_tool_call`` are reserved, so a tool input with either name can't be passed.
    """

    def __init__(self, caller: "_ToolCaller", name: str) -> None:
        """Initialize instance.

        Args:
            caller: The tool caller the tool was looked up on.
            name: The attribute name used for the tool, which may use underscores in place of hyphens.
        """
        self._caller = caller
        self._name = name

    # Returns Any, not ToolResult, so existing annotations of the result keep type-checking.
    def __call__(
        self,
        /,
        user_message_override: str | None = None,
        record_direct_tool_call: bool | None = None,
        **kwargs: Any,
    ) -> Any:
        """Call the tool and block until it returns.

        Args:
            user_message_override: Optional custom message to record instead of default
            record_direct_tool_call: Whether to record the call in message history. Defaults to the agent's
                ``record_direct_tool_call``.
            **kwargs: Keyword arguments to pass to the tool.

        Returns:
            The result returned by the tool.

        Raises:
            AttributeError: If the tool doesn't exist.
            ConcurrencyException: If the call is recorded while the agent is invoking.
            RuntimeError: If the agent is interrupted or the tool raises an interrupt.
        """
        return run_async(
            lambda: self.invoke_async(
                user_message_override=user_message_override,
                record_direct_tool_call=record_direct_tool_call,
                **kwargs,
            )
        )

    async def invoke_async(
        self,
        /,
        *,
        user_message_override: str | None = None,
        record_direct_tool_call: bool | None = None,
        **kwargs: Any,
    ) -> ToolResult:
        """Call the tool and return its result without blocking the event loop.

        Args:
            user_message_override: Optional custom message to record instead of default
            record_direct_tool_call: Whether to record the call in message history. Defaults to the agent's
                ``record_direct_tool_call``.
            **kwargs: Keyword arguments to pass to the tool.

        Returns:
            The result returned by the tool.

        Raises:
            AttributeError: If the tool doesn't exist.
            ConcurrencyException: If the call is recorded while the agent is invoking.
            RuntimeError: If the agent is interrupted or the tool raises an interrupt.
        """
        last_event: dict[str, Any] = {}
        async for event in self.stream_async(
            user_message_override=user_message_override, record_direct_tool_call=record_direct_tool_call, **kwargs
        ):
            last_event = event
        return cast(ToolResult, last_event["tool_result"])

    async def stream_async(
        self,
        /,
        *,
        user_message_override: str | None = None,
        record_direct_tool_call: bool | None = None,
        **kwargs: Any,
    ) -> AsyncGenerator[dict[str, Any], None]:
        """Call the tool and yield its events as it runs.

        Tool events have the same shape as in ``Agent.stream_async``: ``{"type": "tool_stream", "tool_stream_event":
        ...}`` for each value the tool yields, or ``{"tool_cancel_event": ...}`` if a hook cancels the call. The last
        event is ``{"type": "tool_result", "tool_result": ToolResult}``, yielded once the call is recorded.

        A recorded call holds the agent's invocation lock until the stream ends. A stream left early records nothing;
        close it, for example with ``contextlib.aclosing``, so the lock is released right away.

        Args:
            user_message_override: Optional custom message to record instead of default
            record_direct_tool_call: Whether to record the call in message history. Defaults to the agent's
                ``record_direct_tool_call``.
            **kwargs: Keyword arguments to pass to the tool.

        Yields:
            Tool events, then the tool result event.

        Raises:
            AttributeError: If the tool doesn't exist.
            ConcurrencyException: If the call is recorded while the agent is invoking.
            RuntimeError: If the agent is interrupted or the tool raises an interrupt.
        """
        from ..agent import Agent  # Locally imported to avoid circular reference

        agent = self._caller._agent
        if agent._interrupt_state.activated:
            raise RuntimeError("cannot directly call tool during interrupt")

        should_record = agent.record_direct_tool_call if record_direct_tool_call is None else record_direct_tool_call

        with _direct_tool_call_scope(agent, record=should_record):
            # Create unique tool ID and set up the tool request
            tool_use: ToolUse = {
                "toolUseId": f"tooluse_{self._name}_{random.randint(100000000, 999999999)}",
                "name": self._caller._find_normalized_tool_name(self._name),
                "input": kwargs.copy(),
            }
            tool_results: list[ToolResult] = []

            async for event in ToolExecutor._stream(agent, tool_use, tool_results, kwargs):
                if isinstance(event, ToolInterruptEvent):
                    agent._interrupt_state.deactivate()
                    raise RuntimeError("cannot raise interrupt in direct tool call")
                if event.is_callback_event:
                    yield event.as_dict()

            tool_result = tool_results[0]
            if should_record:
                await self._caller._record_tool_execution(tool_use, tool_result, user_message_override)

            # TODO: https://github.com/strands-agents/harness-sdk/issues/1311
            if isinstance(agent, Agent):
                agent.conversation_manager.apply_management(agent)

        yield ToolResultEvent(tool_result).as_dict()


class _ToolCaller:
    """Call tool as a function."""

    def __init__(self, agent: "Agent | BidiAgent") -> None:
        """Initialize instance.

        Args:
            agent: Agent reference that will accept tool results.
        """
        # WARNING: Do not add any other member variables or methods as this could result in a name conflict with
        #          agent tools and thus break their execution.
        self._agent_ref = weakref.ref(agent)

    @property
    def _agent(self) -> "Agent | BidiAgent":
        """Return the agent, raising ReferenceError if it has been garbage collected."""
        agent = self._agent_ref()
        if agent is None:
            raise ReferenceError("Agent has been garbage collected")
        return agent

    def __getattr__(self, name: str) -> ToolHandle:
        """Look up a tool for a direct call.

        This method enables the method-style interface (e.g., `agent.tool.tool_name(param="value")`).
        It matches underscore-separated names to hyphenated tool names (e.g., 'some_thing' matches 'some-thing').
        The name resolves when the tool is called, so a missing tool raises then.

        Args:
            name: The name of the attribute (tool) being accessed.

        Returns:
            A handle that calls the named tool, blocking or through ``invoke_async`` and ``stream_async``.
        """
        return ToolHandle(self, name)

    def _find_normalized_tool_name(self, name: str) -> str:
        """Lookup the tool represented by name, replacing characters with underscores as necessary."""
        tool_registry = self._agent.tool_registry.registry

        if tool_registry.get(name):
            return name

        # If the desired name contains underscores, it might be a placeholder for characters that can't be
        # represented as python identifiers but are valid as tool names, such as dashes. In that case, find
        # all tools that can be represented with the normalized name
        if "_" in name:
            filtered_tools = [
                tool_name for (tool_name, tool) in tool_registry.items() if tool_name.replace("-", "_") == name
            ]

            # The registry itself defends against similar names, so we can just take the first match
            if filtered_tools:
                return filtered_tools[0]

        raise AttributeError(f"Tool '{name}' not found")

    async def _record_tool_execution(
        self,
        tool: ToolUse,
        tool_result: ToolResult,
        user_message_override: str | None,
    ) -> None:
        """Record a tool execution in the message history.

        Creates a sequence of messages that represent the tool execution:

        1. A user message describing the tool call
        2. An assistant message with the tool use
        3. A user message with the tool result
        4. An assistant message acknowledging the tool call

        Args:
            tool: The tool call information.
            tool_result: The result returned by the tool.
            user_message_override: Optional custom message to include.
        """
        # Filter tool input parameters to only include those defined in tool spec
        filtered_input = self._filter_tool_parameters_for_recording(tool["name"], tool["input"])

        # Create user message describing the tool call
        input_parameters = json.dumps(filtered_input, default=lambda o: f"<<non-serializable: {type(o).__qualname__}>>")

        user_msg_content: list[ContentBlock] = [
            {"text": (f"agent.tool.{tool['name']} direct tool call.\nInput parameters: {input_parameters}\n")}
        ]

        # Add override message if provided
        if user_message_override:
            user_msg_content.insert(0, {"text": f"{user_message_override}\n"})

        # Create filtered tool use for message history
        filtered_tool: ToolUse = {
            "toolUseId": tool["toolUseId"],
            "name": tool["name"],
            "input": filtered_input,
        }

        # Create the message sequence
        user_msg: Message = {
            "role": "user",
            "content": user_msg_content,
        }
        tool_use_msg: Message = {
            "role": "assistant",
            "content": [{"toolUse": filtered_tool}],
        }
        tool_result_msg: Message = {
            "role": "user",
            "content": [{"toolResult": tool_result}],
        }
        assistant_msg: Message = {
            "role": "assistant",
            "content": [{"text": f"agent.tool.{tool['name']} was called."}],
        }

        # Add to message history
        await self._agent._append_messages(user_msg, tool_use_msg, tool_result_msg, assistant_msg)

    def _filter_tool_parameters_for_recording(self, tool_name: str, input_params: dict[str, Any]) -> dict[str, Any]:
        """Filter input parameters to only include those defined in the tool specification.

        Args:
            tool_name: Name of the tool to get specification for
            input_params: Original input parameters

        Returns:
            Filtered parameters containing only those defined in tool spec
        """
        all_tools_config = self._agent.tool_registry.get_all_tools_config()
        tool_spec = all_tools_config.get(tool_name)

        if not tool_spec or "inputSchema" not in tool_spec:
            return input_params.copy()

        properties = tool_spec["inputSchema"]["json"]["properties"]
        return {k: v for k, v in input_params.items() if k in properties}
