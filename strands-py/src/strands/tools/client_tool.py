"""A tool that the caller executes outside the agent.

A :class:`ClientTool` has a spec but no body. When the model calls it, the agent stops with an
interrupt named :attr:`ClientTool.interrupt_name` whose ``reason`` holds the tool use.
The caller runs the tool and resumes the agent with an ``interruptResponse``; that response becomes
the tool result.
"""

import base64
import json
from typing import Any, cast

from pydantic import BaseModel, ValidationError
from pydantic_core import PydanticSerializationError
from typing_extensions import override

from ..interrupt import Interrupt, InterruptException
from ..types._events import ToolInterruptEvent, ToolResultEvent
from ..types.tools import (
    AgentTool,
    JSONSchema,
    ToolContext,
    ToolGenerator,
    ToolResult,
    ToolResultContent,
    ToolSpec,
    ToolUse,
)
from .decorator import FunctionToolMetadata

CLIENT_TOOL_INTERRUPT_NAME = "strands:client-tool"
"""Default ``Interrupt.name`` of the interrupts a client tool raises."""


class ClientTool(AgentTool):
    """A tool whose execution is handed back to the caller through an interrupt.

    The interrupt's ``reason`` is ``{"toolUseId", "name", "input"}``. Resume with the tool's output as the
    interrupt response; a ``{"status": "success" | "error", "content": [...]}`` response is used as the tool
    result as-is, which lets the caller report a failure.

    Example:
        ```python
        get_location = ClientTool(name="get_location", description="Get the user's location.")
        agent = Agent(tools=[get_location])
        result = agent("Where am I?")
        interrupt = next(i for i in result.interrupts if get_location.is_interrupt(i))
        agent([{"interruptResponse": {"interruptId": interrupt.id, "response": {"city": "Seattle"}}}])
        ```
    """

    def __init__(
        self,
        *,
        name: str,
        description: str,
        input_schema: type[BaseModel] | JSONSchema | None = None,
        interrupt_name: str = CLIENT_TOOL_INTERRUPT_NAME,
    ) -> None:
        """Create a client tool.

        Args:
            name: Tool name shown to the model.
            description: Tool description shown to the model.
            input_schema: A pydantic model, which also validates the model's input before the interrupt,
                or a JSON schema, passed through unvalidated. Defaults to an object with no properties.
            interrupt_name: ``Interrupt.name`` of the interrupts this tool raises.

        Raises:
            TypeError: If ``input_schema`` is neither a pydantic model class nor a dict.
        """
        super().__init__()
        self._input_model: type[BaseModel] | None = None
        if isinstance(input_schema, type) and issubclass(input_schema, BaseModel):
            self._input_model = input_schema
            schema = input_schema.model_json_schema()
            FunctionToolMetadata._clean_pydantic_schema(schema)
        elif isinstance(input_schema, dict):
            # Also accept the ``{"json": ...}`` wrapper that ``@tool(inputSchema=...)`` takes.
            schema = input_schema["json"] if input_schema.keys() == {"json"} else input_schema
        elif input_schema is None:
            schema = {"type": "object", "properties": {}, "additionalProperties": False}
        else:
            raise TypeError(f"input_schema must be a pydantic model class or a dict, got {type(input_schema).__name__}")

        self._tool_spec: ToolSpec = {"name": name, "description": description, "inputSchema": {"json": schema}}
        self._interrupt_name = interrupt_name

    @property
    def tool_name(self) -> str:
        """The name of the tool."""
        return self._tool_spec["name"]

    @property
    def tool_spec(self) -> ToolSpec:
        """The tool specification."""
        return self._tool_spec

    @property
    def interrupt_name(self) -> str:
        """``Interrupt.name`` of the interrupts this tool raises."""
        return self._interrupt_name

    def is_interrupt(self, interrupt: Interrupt) -> bool:
        """Whether ``interrupt`` is a call to this tool.

        Args:
            interrupt: An interrupt from ``AgentResult.interrupts``.

        Returns:
            True if this tool raised the interrupt.
        """
        reason = interrupt.reason
        return (
            interrupt.name == self._interrupt_name and isinstance(reason, dict) and reason.get("name") == self.tool_name
        )

    @property
    def tool_type(self) -> str:
        """The type of the tool."""
        return "client"

    @override
    async def stream(self, tool_use: ToolUse, invocation_state: dict[str, Any], **kwargs: Any) -> ToolGenerator:
        """Interrupt the agent with the tool call, then return the caller's response as the tool result.

        Args:
            tool_use: The tool use requested by the model.
            invocation_state: Caller-provided kwargs passed to the agent invocation.
            **kwargs: Framework-supplied arguments, including ``_tool_context``.

        Yields:
            A tool interrupt event until the caller responds, then the tool result event.
        """
        tool_use_id = tool_use["toolUseId"]
        tool_input = tool_use["input"]
        if self._input_model is not None:
            try:
                tool_input = self._input_model.model_validate(tool_input).model_dump(mode="json")
            except ValidationError as e:
                error_result: ToolResult = {
                    "toolUseId": tool_use_id,
                    "status": "error",
                    "content": [{"text": f"Error: {e}"}],
                }
                yield ToolResultEvent(error_result, exception=e)
                return

        tool_context: ToolContext = kwargs["_tool_context"]
        reason = {"toolUseId": tool_use_id, "name": self.tool_name, "input": tool_input}
        try:
            response = tool_context.interrupt(self._interrupt_name, reason=reason)
        except InterruptException as e:
            yield ToolInterruptEvent(tool_use, [e.interrupt])
            return

        yield ToolResultEvent(_to_tool_result(tool_use_id, response))


def _to_tool_result(tool_use_id: str, response: Any) -> ToolResult:
    content = _tool_result_content(response)
    if content is not None:
        return {"toolUseId": tool_use_id, "status": response["status"], "content": content}
    if isinstance(response, str):
        text = response
    elif isinstance(response, BaseModel):
        try:
            text = response.model_dump_json()
        except PydanticSerializationError:
            text = str(response)
    else:
        try:
            text = json.dumps(response, ensure_ascii=False)
        except (TypeError, ValueError):
            text = str(response)
    return {"toolUseId": tool_use_id, "status": "success", "content": [{"text": text}]}


def _tool_result_content(value: Any) -> list[ToolResultContent] | None:
    """Normalized blocks of a ``{status, content}`` response, or None for any other value."""
    if not isinstance(value, dict) or value.get("status") not in ("success", "error"):
        return None
    content = value.get("content")
    if not isinstance(content, list) or not content:
        return None
    blocks = [_content_block(item) for item in content]
    return None if any(block is None for block in blocks) else cast(list[ToolResultContent], blocks)


def _content_block(item: Any) -> ToolResultContent | None:
    if not isinstance(item, dict):
        return None
    if "text" in item:
        return {"text": item["text"]} if isinstance(item["text"], str) else None
    if "json" in item:
        return {"json": item["json"]}
    for key in ("image", "document"):
        if key not in item:
            continue
        media = item[key]
        if not isinstance(media, dict) or not isinstance(media.get("source"), dict):
            return None
        source = dict(media["source"])
        # Clients send JSON, so bytes arrive base64-encoded.
        if isinstance(source.get("bytes"), str):
            try:
                source["bytes"] = base64.b64decode(source["bytes"], validate=True)
            except ValueError:
                return None
        elif "bytes" in source and not isinstance(source["bytes"], bytes):
            return None
        return cast(ToolResultContent, {key: {**media, "source": source}})
    return None
