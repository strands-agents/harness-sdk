"""Context management for structured output in the event loop."""

import json
import logging
from typing import TYPE_CHECKING, Any

from pydantic import BaseModel, ValidationError

from ...types.content import Message
from ...types.exceptions import StructuredOutputException
from ...types.tools import ToolChoice, ToolSpec, ToolUse
from ._structured_output_tool import StructuredOutputTool

if TYPE_CHECKING:
    from ..registry import ToolRegistry

logger = logging.getLogger(__name__)

DEFAULT_STRUCTURED_OUTPUT_PROMPT = "You must format the previous response as structured output."


def json_object_from_message(message: Message) -> dict[str, Any] | None:
    """Parse a message's text as one JSON object, the form native structured output returns.

    Args:
        message: The assistant message to parse.

    Returns:
        The parsed object, or None if the text is not exactly one JSON object.
    """
    text = "".join(block.get("text", "") for block in message.get("content", []))
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        return None
    return data if isinstance(data, dict) else None


_NO_STRUCTURED_OUTPUT_MESSAGE = (
    "The model did not produce structured output: it neither called the structured output tool nor returned a JSON "
    "object."
)


class StructuredOutputContext:
    """Per-invocation context for structured output execution."""

    def __init__(
        self,
        structured_output_model: type[BaseModel] | None = None,
        structured_output_prompt: str | None = None,
    ):
        """Initialize a new structured output context.

        Args:
            structured_output_model: Optional Pydantic model type for structured output.
            structured_output_prompt: Optional custom prompt message to use when forcing structured output.
                Defaults to "You must format the previous response as structured output."
        """
        self.results: dict[str, BaseModel] = {}
        self.structured_output_model: type[BaseModel] | None = structured_output_model
        self.structured_output_tool: StructuredOutputTool | None = None
        self.structured_output_registered: bool = False
        self.forced_mode: bool = False
        self.force_attempted: bool = False
        # Whether the current cycle's model call asks for native structured output; decided once per cycle, so the
        # request and the acceptance of its JSON text reply agree.
        self.native_output_requested: bool = False
        self.tool_choice: ToolChoice | None = None
        self.stop_loop: bool = False
        self.expected_tool_name: str | None = None
        self.structured_output_prompt: str = structured_output_prompt or DEFAULT_STRUCTURED_OUTPUT_PROMPT

        if structured_output_model:
            self.structured_output_tool = StructuredOutputTool(structured_output_model)
            self.expected_tool_name = self.structured_output_tool.tool_name

    @property
    def is_enabled(self) -> bool:
        """Check if structured output is enabled for this context.

        Returns:
            True if a structured output model is configured, False otherwise.
        """
        return self.structured_output_model is not None

    def store_result(self, tool_use_id: str, result: BaseModel) -> None:
        """Store a validated structured output result.

        Args:
            tool_use_id: Unique identifier for the tool use.
            result: Validated Pydantic model instance.
        """
        self.results[tool_use_id] = result

    def get_result(self, tool_use_id: str) -> BaseModel | None:
        """Retrieve a stored structured output result.

        Args:
            tool_use_id: Unique identifier for the tool use.

        Returns:
            The validated Pydantic model instance, or None if not found.
        """
        return self.results.get(tool_use_id)

    def set_forced_mode(self, tool_choice: dict | None = None) -> None:
        """Mark this context as being in forced structured output mode.

        Args:
            tool_choice: Optional tool choice configuration.
        """
        if not self.is_enabled:
            return
        self.forced_mode = True
        self.force_attempted = True
        self.tool_choice = tool_choice or {"any": {}}

    def has_structured_output_tool(self, tool_uses: list[ToolUse]) -> bool:
        """Check if any tool uses are for the structured output tool.

        Args:
            tool_uses: List of tool use dictionaries to check.

        Returns:
            True if any tool use matches the expected structured output tool name,
            False if no structured output tool is present or expected.
        """
        if not self.expected_tool_name:
            return False
        return any(tool_use.get("name") == self.expected_tool_name for tool_use in tool_uses)

    def get_tool_spec(self) -> ToolSpec | None:
        """Get the tool specification for structured output.

        Returns:
            Tool specification, or None if no structured output model.
        """
        if self.structured_output_tool:
            return self.structured_output_tool.tool_spec
        return None

    def extract_result(self, tool_uses: list[ToolUse]) -> BaseModel | None:
        """Extract and remove structured output result from stored results.

        Args:
            tool_uses: List of tool use dictionaries from the current execution cycle.

        Returns:
            The structured output result if found, or None if no result available.
        """
        if not self.has_structured_output_tool(tool_uses):
            return None

        for tool_use in tool_uses:
            if tool_use.get("name") == self.expected_tool_name:
                tool_use_id = str(tool_use.get("toolUseId", ""))
                result = self.results.pop(tool_use_id, None)
                if result is not None:
                    logger.debug("Extracted structured output for %s", tool_use.get("name"))
                    return result
        return None

    def result_from_text(self, message: Message) -> BaseModel:
        """Validate the final text of the forced retry as structured output.

        A provider that cannot force the structured output tool may return the result as JSON text instead. The text
        must be exactly one JSON object.

        Args:
            message: The assistant message that ended the forced retry with end_turn.

        Returns:
            The validated structured output.

        Raises:
            StructuredOutputException: If the text is not a JSON object or does not validate against the output model.
        """
        data = json_object_from_message(message)
        if self.structured_output_model is None or data is None:
            raise StructuredOutputException(_NO_STRUCTURED_OUTPUT_MESSAGE)

        try:
            return self.structured_output_model(**data)
        except ValidationError as error:
            raise StructuredOutputException(
                f"Structured output failed validation for {self.structured_output_model.__name__}: {error}"
            ) from error

    def register_tool(self, registry: "ToolRegistry") -> None:
        """Register the structured output tool with the registry.

        Args:
            registry: The tool registry to register the tool with.

        Raises:
            ValueError: If the registry already has a tool with the structured output tool's name.
        """
        if self.structured_output_tool and not self.structured_output_registered:
            try:
                registry.register_dynamic_tool(self.structured_output_tool)
            except ValueError as error:
                raise ValueError(
                    f"Structured output requires adding a tool named '{self.structured_output_tool.tool_name}', "
                    "but the agent already has one."
                ) from error
            self.structured_output_registered = True
            logger.debug("Registered structured output tool: %s", self.structured_output_tool.tool_name)

    def cleanup(self, registry: "ToolRegistry") -> None:
        """Clean up the registered structured output tool from the registry.

        Args:
            registry: The tool registry to clean up the tool from.
        """
        if self.structured_output_tool and self.structured_output_registered:
            registry.remove(self.structured_output_tool.tool_name)
            self.structured_output_registered = False
            logger.debug("Cleaned up structured output tool: %s", self.structured_output_tool.tool_name)
