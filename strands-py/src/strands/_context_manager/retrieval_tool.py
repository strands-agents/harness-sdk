"""Retrieval tool for accessing archived (L1) content.

Registered automatically when the ContextManager has storage configured.
"""

from __future__ import annotations

import base64
import json
import logging
from collections.abc import Mapping, Sequence
from typing import TYPE_CHECKING, Any, Union, cast

from ..tools.tools import PythonAgentTool
from ..types.tools import ToolResult, ToolResultContent, ToolSpec
from ..vended_plugins.context_offloader.search import _search_content
from .content_rendering import _OMITTED_KINDS, flatten_messages_to_content
from .methods.truncate import CHARS_PER_TOKEN
from .placeholder import is_offloaded

if TYPE_CHECKING:
    from ..types.content import ContentBlock, Messages
    from .archive import Archive

logger = logging.getLogger(__name__)

RETRIEVAL_TOOL_NAME = "retrieve_context"


def retrieval_tool_for(agent: object) -> str | None:
    """The retrieval tool name when ``agent`` has it registered, or None."""
    tool_names = getattr(agent, "tool_names", None)
    if (
        isinstance(tool_names, Sequence)
        and not isinstance(tool_names, (str, bytes))
        and RETRIEVAL_TOOL_NAME in tool_names
    ):
        return RETRIEVAL_TOOL_NAME
    return None


_DEFAULT_MAX_RESULT_TOKENS = 10_000

_ArchiveEntry = Union["ContentBlock", ToolResultContent, "Messages"]
"""What an archive entry holds: one stored block, or the messages removed together."""

_MEDIA_KEYS = ("image", "document")
"""Media a tool result can carry back, whose bytes the archive holds base64-encoded."""

_DEFAULT_CONTEXT_LINES = 5


def _create_retrieval_tool(archive: Archive, max_result_tokens: int | None = None) -> PythonAgentTool:
    """Create the ``retrieve_context`` tool backed by the given archive."""
    max_chars = (max_result_tokens or _DEFAULT_MAX_RESULT_TOKENS) * CHARS_PER_TOKEN

    async def _invoke(tool_use: dict[str, Any], **kwargs: Any) -> ToolResult:
        tool_use_id = tool_use["toolUseId"]
        inputs = tool_use.get("input", {})
        reference = str(inputs["reference"]).strip()

        entries = await _resolve_reference(archive, reference)
        if not entries:
            return _error(
                tool_use_id,
                f'reference not found: {reference}. Pass only the <id> from the placeholder\'s "[ref: <id>]". '
                "If that is what you passed, the content is unavailable — do not retry.",
            )
        # A placeholder stands where the original content no longer is.
        if any(not isinstance(entry, list) and is_offloaded(entry) for entry in entries):
            return _error(
                tool_use_id, f"original content for reference {reference} is no longer available — do not retry."
            )
        uncarried = _uncarried_media(entries)
        if uncarried is not None:
            return _error(
                tool_use_id, f"content for reference {reference} is {uncarried}, which a tool result cannot carry"
            )

        if inputs.get("pattern") is None and inputs.get("line_range") is None:
            return ToolResult(toolUseId=tool_use_id, status="success", content=_full_content(entries, max_chars))
        return _search_entries(tool_use_id, entries, inputs, max_chars)

    _invoke.__name__ = RETRIEVAL_TOOL_NAME

    tool_spec = ToolSpec(
        name=RETRIEVAL_TOOL_NAME,
        description=(
            "Retrieve content that was offloaded from context.\n\n"
            "When content is offloaded (truncated, dropped, or summarized), the original is "
            'persisted and the placeholder left in its place ends in "[ref: <id>]". Pass that '
            "<id> as the reference to access the original content.\n\n"
            "Options:\n"
            "  - pattern: regex/keyword to find matching lines with context\n"
            "  - line_range: { start, end } to read a specific span\n"
            "  - Without pattern/line_range: returns the full original content\n\n"
            "Examples:\n"
            '  { reference: "toolu_abc", pattern: "error" }\n'
            '  { reference: "toolu_abc", line_range: { start: 10, end: 25 } }\n'
            '  { reference: "toolu_abc" }'
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "reference": {
                    "type": "string",
                    "description": 'The <id> from the "[ref: <id>]" at the end of the offload placeholder.',
                },
                "pattern": {
                    "type": "string",
                    "description": "Regex or keyword to grep for. Returns matching lines with context.",
                },
                "line_range": {
                    "type": "object",
                    "description": "Return only this span of lines.",
                    "properties": {
                        "start": {"type": "integer", "minimum": 1, "description": "First line to return (1-indexed)."},
                        "end": {"type": "integer", "minimum": 1, "description": "Last line to return (1-indexed)."},
                    },
                    "required": ["start", "end"],
                },
                "context_lines": {
                    "type": "integer",
                    "minimum": 0,
                    "description": "Lines of context around each match (default: 5).",
                },
            },
            "required": ["reference"],
        },
    )

    return PythonAgentTool(
        tool_name=RETRIEVAL_TOOL_NAME,
        tool_spec=tool_spec,
        tool_func=_invoke,
    )


async def _resolve_reference(archive: Archive, reference: str) -> list[_ArchiveEntry]:
    """Resolve a reference to its stored entries.

    An id (a tool result's ``toolUseId``, or a ``removed-`` reference) resolves to every entry keyed under it, in
    index order; otherwise the reference is an exact key and resolves to that entry. Ids take precedence because a
    placeholder references a tool result by id, and an id may itself end like a key (``tool_1``).
    """
    keys = await archive.keys_of(reference)
    if keys:
        stored = [await archive.retrieve(key) for key in keys]
        return [cast("_ArchiveEntry", entry) for entry in stored if entry is not None]
    exact = await archive.retrieve(reference)
    return [cast("_ArchiveEntry", exact)] if exact is not None else []


def _uncarried_media(entries: list[_ArchiveEntry]) -> str | None:
    """The kind of the first stored block that is media a tool result cannot carry, or None.

    Only single blocks are checked: removed messages name such media with a placeholder when they are rendered.
    """
    return next(
        (kind for entry in entries if not isinstance(entry, list) for kind in _OMITTED_KINDS if kind in entry), None
    )


def _full_content(entries: list[_ArchiveEntry], max_chars: int) -> list[ToolResultContent]:
    """The stored content itself.

    Tool result items, and removed messages rendered as role markers and their content, are returned as blocks, so
    media reaches the model as media and only their text is cut to ``max_chars``; anything else is returned as JSON.
    """
    blocks = [
        block
        for entry in entries
        for block in (flatten_messages_to_content(entry) if isinstance(entry, list) else [entry])
    ]
    items = [item for item in (_as_result_item(block) for block in blocks) if item is not None]
    if len(items) == len(blocks):
        return _clip_text(items, max_chars)

    serialized = json.dumps(entries[0] if len(entries) == 1 else entries, ensure_ascii=False)
    text = serialized if len(serialized) <= max_chars else f"{serialized[:max_chars]}\n\n[truncated]"
    return [ToolResultContent(text=text)]


def _search_entries(
    tool_use_id: str, entries: list[_ArchiveEntry], inputs: Mapping[str, Any], max_chars: int
) -> ToolResult:
    """The lines of the entries' text that match ``pattern`` or fall in ``line_range``."""
    text = _join_text(
        _join_text(_block_text(block) for message in entry for block in message["content"])
        if isinstance(entry, list)
        else _block_text(entry)
        for entry in entries
    )
    if text is None:
        return _error(tool_use_id, "cannot search non-text content. Omit pattern/line_range to retrieve full content.")

    line_range: Mapping[str, Any] | None = inputs.get("line_range")
    try:
        span = (int(line_range["start"]), int(line_range["end"])) if line_range is not None else None
    except (KeyError, TypeError, ValueError) as error:
        return _error(tool_use_id, f"invalid line_range: {error}")

    context_lines: int | None = inputs.get("context_lines")
    try:
        found = _search_content(
            text,
            pattern=inputs.get("pattern"),
            line_range=span,
            context_lines=_DEFAULT_CONTEXT_LINES if context_lines is None else context_lines,
            max_chars=max_chars,
            # A removed span joins many messages, so its last line says nothing about the whole reference.
            detect_window_notice=not any(isinstance(entry, list) for entry in entries),
        )
    except ValueError as error:
        return ToolResult(toolUseId=tool_use_id, status="error", content=[ToolResultContent(text=str(error))])
    return ToolResult(toolUseId=tool_use_id, status="success", content=[ToolResultContent(text=found)])


def _as_result_item(block: ContentBlock | ToolResultContent) -> ToolResultContent | None:
    """A block as a tool result item, media bytes decoded, or None when a tool result can't carry it."""
    # The two content shapes share their keys but not their types, so the keys are read off the mapping itself.
    data: Mapping[str, Any] = block
    media = _restore_media(data)
    if media is not None:
        return media
    for key in ("text", "json"):
        if key in data:
            return cast("ToolResultContent", {key: data[key]})
    return None


def _restore_media(data: Mapping[str, Any]) -> ToolResultContent | None:
    """A media tool result item from archive data, bytes decoded from the base64 the archive holds, or None."""
    for key in _MEDIA_KEYS:
        if key not in data:
            continue
        media = data[key]
        source = media.get("source", {})
        if isinstance(source.get("bytes"), str):
            media = {**media, "source": {**source, "bytes": base64.b64decode(source["bytes"])}}
        return cast("ToolResultContent", {key: media})
    return None


def _clip_text(items: list[ToolResultContent], max_chars: int) -> list[ToolResultContent]:
    """Cut the items' text to ``max_chars`` in total, in order.

    The item that exhausts the budget is cut and marked, later textual items are left out, and media passes through
    untouched.
    """
    budget = max_chars
    kept: list[ToolResultContent] = []
    for item in items:
        text = _block_text(item)
        if text is None or len(text) <= budget:
            budget -= len(text) if text else 0
            kept.append(item)
        elif budget > 0:
            kept.append(ToolResultContent(text=f"{text[:budget]}\n\n[truncated]"))
            budget = 0
    return kept


def _block_text(block: ContentBlock | ToolResultContent) -> str | None:
    """The searchable text of a block, or None when it holds none."""
    data: Mapping[str, Any] = block
    if "text" in data:
        return cast("str", data["text"])
    if "json" in data:
        return json.dumps(data["json"], indent=2, ensure_ascii=False)
    if "toolResult" in data:
        return _join_text(_block_text(item) for item in data["toolResult"]["content"])
    if "citationsContent" in data:
        return _join_text(cited.get("text") for cited in data["citationsContent"].get("content", []))
    return None


def _join_text(parts: Any) -> str | None:
    """The present parts joined by newlines, or None when none of them held text."""
    present = [part for part in parts if part is not None]
    return "\n".join(present) if present else None


def _error(tool_use_id: str, message: str) -> ToolResult:
    return ToolResult(toolUseId=tool_use_id, status="error", content=[ToolResultContent(text=f"Error: {message}")])


def _retrieval_calls_before(messages: Messages, index: int | None) -> frozenset[str]:
    """The retrieval tool calls the message at ``index`` answers, or, with None, the ones the last message makes.

    Their results are copies of archived content, so the archive leaves them out. A tool result follows the message
    that called it, so only that message is read.
    """
    position = len(messages) if index is None else index
    if not 0 < position <= len(messages):
        return frozenset()
    return frozenset(
        block["toolUse"]["toolUseId"]
        for block in messages[position - 1]["content"]
        if "toolUse" in block and block["toolUse"].get("name") == RETRIEVAL_TOOL_NAME
    )
