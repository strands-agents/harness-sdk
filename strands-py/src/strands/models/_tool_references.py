"""How a tool result's tool references reach a model that can't keep them as references.

Mirrors ``tool-references.ts`` in TypeScript.
"""

import json
from collections.abc import Callable, Collection

from ..types.content import ContentBlock, Message, Messages, ServerToolBlock
from ..types.tools import ToolResult, ToolResultContent, ToolSpec
from ._model_info import ModelInfo


def with_tool_reference_text(
    messages: Messages, tool_specs: list[ToolSpec], kept_references: Collection[str] = frozenset()
) -> Messages:
    """Send the tool references in each tool result as text, unless the result can keep them all.

    A result keeps its references when every block of it is a reference to a tool the request lists and keeps as a
    reference (``kept_references``): the Claude API rejects a tool result that mixes tool references with other
    content, and a reference to a tool its request doesn't list. The text gives the parameters of the request's tool
    with the reference's name.

    Args:
        messages: The messages of a model call; never changed.
        tool_specs: The tool specs of the call.
        kept_references: The tools whose references stay as they are: those the call defers, when its model defers
            tools natively.

    Returns:
        The messages to send.
    """
    return _replace_references(
        messages, tool_specs, kept_references, lambda name, spec: {"text": reference_text(name, spec)}
    )


def with_tool_reference_schemas(messages: Messages, tool_specs: list[ToolSpec]) -> Messages:
    """Put the input schema each tool reference brings into the model's context in its place, as JSON.

    A count of the request then measures a loaded schema the way it measures a tool spec.

    Args:
        messages: The messages of a model call; never changed.
        tool_specs: The tool specs of the call.

    Returns:
        The messages to count.
    """
    return _replace_references(
        messages,
        tool_specs,
        frozenset(),
        lambda name, spec: {"json": _input_schema(spec)} if spec else {"text": reference_text(name, spec)},
    )


def has_tool_references(messages: Messages) -> bool:
    """Whether any tool result in the messages holds a tool reference."""
    return any(_has_tool_reference(block) for message in messages for block in message["content"])


def holds_tool_reference(tool_result: ToolResult) -> bool:
    """Whether a tool result holds a tool reference, as a loader's result does.

    Such a result is what keeps a loaded tool's schema in the model's context.
    """
    return any("toolReference" in content for content in tool_result.get("content") or [])


def stub(spec: ToolSpec, loader: str) -> ToolSpec:
    """A deferred tool's spec as a model that takes stubs receives it.

    Its name and description with a pointer to the loader, and an open schema.
    """
    description = f"{spec['description']}\nCall {loader} with this name for its parameters first."
    return {"name": spec["name"], "description": description, "inputSchema": {"json": {"type": "object"}}}


def reference_text(name: str, spec: ToolSpec | None) -> str:
    """The text a tool reference becomes where it can't stay a reference."""
    if spec is None:
        return f"Loaded tool {name}, which this request doesn't include."
    return f"{name} parameters: {json.dumps(_input_schema(spec), separators=(',', ':'), ensure_ascii=False)}"


def owns_server_tool(block: ServerToolBlock, model_info: ModelInfo) -> bool:
    """Whether a model takes a server tool block back as it is.

    A model that defers tools natively and takes the format of the provider that wrote it does, as with its reasoning.
    Every other model gets the block's loads as text.
    """
    capabilities = model_info.capabilities
    return (
        capabilities.deferred_tool_loading == "native"
        and block["providerData"]["provider"] == capabilities.reasoning_provider
    )


def without_server_tools(messages: Messages) -> Messages:
    """The messages without their server tool blocks, for a count whose tool specs already hold what they loaded."""
    if not any("serverTool" in block for message in messages for block in message["content"]):
        return messages

    def without(message: Message) -> Message:
        content = [block for block in message["content"] if "serverTool" not in block]
        # A turn that held only such blocks gets the placeholder an empty assistant turn gets.
        return {**message, "content": content or [{"text": "[blank text]"}]}

    return [without(message) for message in messages]


def with_foreign_server_tool_loads(
    messages: Messages, tool_specs: list[ToolSpec], model_info: ModelInfo | None
) -> Messages:
    """Put the tools each server tool block a model doesn't own loaded in its place, as tool reference text.

    The model then gets those loads whichever provider made them. A block that loaded none is left out.

    Args:
        messages: The messages of a model call; never changed.
        tool_specs: The tool specs of the call.
        model_info: The call's model info; None replaces every server tool block.

    Returns:
        The messages to send.
    """

    def foreign(block: ContentBlock) -> bool:
        return "serverTool" in block and (model_info is None or not owns_server_tool(block["serverTool"], model_info))

    if not any(foreign(block) for message in messages for block in message["content"]):
        return messages
    specs = {spec["name"]: spec for spec in tool_specs}

    def replaced(message: Message) -> Message:
        content: list[ContentBlock] = []
        for block in message["content"]:
            if not foreign(block):
                content.append(block)
            elif loaded := block["serverTool"]["loadedTools"]:
                content.append({"text": "\n".join(reference_text(name, specs.get(name)) for name in loaded)})
        # A turn that held only such blocks gets the placeholder an empty assistant turn gets.
        return {**message, "content": content or [{"text": "[blank text]"}]}

    return [
        replaced(message) if any(foreign(block) for block in message["content"]) else message for message in messages
    ]


def _input_schema(spec: ToolSpec) -> object:
    schema = spec.get("inputSchema") or {}
    return schema["json"] if "json" in schema else schema


def _replace_references(
    messages: Messages,
    tool_specs: list[ToolSpec],
    kept_references: Collection[str],
    render: Callable[[str, ToolSpec | None], ToolResultContent],
) -> Messages:
    """The messages with ``render``'s content in place of each tool reference in a result that can't keep them."""
    if not has_tool_references(messages):
        return messages
    specs = {spec["name"]: spec for spec in tool_specs}

    def keeps(content: ToolResultContent) -> bool:
        reference = content.get("toolReference")
        return reference is not None and reference["name"] in kept_references and reference["name"] in specs

    def replaces(block: ContentBlock) -> bool:
        return _has_tool_reference(block) and not all(keeps(content) for content in block["toolResult"]["content"])

    def replace(content: ToolResultContent) -> ToolResultContent:
        reference = content.get("toolReference")
        return content if reference is None else render(reference["name"], specs.get(reference["name"]))

    def with_replaced(block: ContentBlock) -> ContentBlock:
        if not replaces(block):
            return block
        tool_result = block["toolResult"]
        return {"toolResult": {**tool_result, "content": [replace(content) for content in tool_result["content"]]}}

    return [
        {**message, "content": [with_replaced(block) for block in message["content"]]}
        if any(replaces(block) for block in message["content"])
        else message
        for message in messages
    ]


def _has_tool_reference(block: ContentBlock) -> bool:
    return "toolResult" in block and holds_tool_reference(block["toolResult"])
