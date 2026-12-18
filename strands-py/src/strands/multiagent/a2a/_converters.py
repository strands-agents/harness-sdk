"""Conversion functions between Strands and A2A types."""

from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import cast
from uuid import uuid4

from a2a.types import Message as A2AMessage
from a2a.types import Part, Task, TaskArtifactUpdateEvent, TaskState, TaskStatus

from ...agent.agent_result import AgentResult
from ...telemetry.metrics import EventLoopMetrics
from ...types._mime import _MEDIA_MIME_TYPES
from ...types.agent import AgentInput
from ...types.content import ContentBlock, Message
from ...types.event_loop import StopReason
from ...types.media import AudioSource, DocumentSource, ImageSource, VideoSource
from . import _compat
from ._compat import A2AResponse

# Mapping from A2A TaskState to Strands stop_reason
_STATE_TO_STOP_REASON: dict[TaskState, StopReason] = {
    _compat.COMPLETED: "end_turn",
    _compat.FAILED: "end_turn",
    _compat.CANCELED: "end_turn",
    _compat.REJECTED: "end_turn",
    _compat.INPUT_REQUIRED: "interrupt",
    _compat.AUTH_REQUIRED: "interrupt",
}


def _task_state_to_str(task_state: TaskState) -> str:
    """Render a TaskState as the kebab-case string stored in ``AgentResult.state["a2a_task_state"]``."""
    return _compat.task_state_name(task_state)


def convert_input_to_message(prompt: AgentInput) -> A2AMessage:
    """Convert AgentInput to A2A Message.

    Args:
        prompt: Input in various formats (string, message list, or content blocks).

    Returns:
        A2AMessage ready to send to the remote agent.

    Raises:
        ValueError: If prompt format is unsupported.
    """
    message_id = uuid4().hex

    if isinstance(prompt, str):
        return _compat.user_message([_compat.text_part(prompt)], message_id)

    if isinstance(prompt, list) and prompt and (isinstance(prompt[0], dict)):
        # Check for interrupt responses - not supported in A2A
        if "interruptResponse" in prompt[0]:
            raise ValueError("InterruptResponseContent is not supported for A2AAgent")

        if "role" in prompt[0]:
            for msg in reversed(prompt):
                if msg.get("role") == "user":
                    content = cast(list[ContentBlock], msg.get("content", []))
                    parts = convert_content_blocks_to_parts(content)
                    return _compat.user_message(parts, message_id)
        else:
            parts = convert_content_blocks_to_parts(prompt)
            return _compat.user_message(parts, message_id)

    raise ValueError(f"Unsupported input type: {type(prompt)}")


def convert_content_blocks_to_parts(content_blocks: list[ContentBlock]) -> list[Part]:
    """Convert Strands ContentBlocks to A2A Parts.

    Image, video, audio and document blocks with a byte source become file parts. Blocks of other types, and
    media blocks with any other source, are skipped.

    Args:
        content_blocks: List of Strands content blocks.

    Returns:
        List of A2A Part objects.
    """
    parts = []
    for block in content_blocks:
        if "text" in block:
            parts.append(_compat.text_part(block["text"]))
        elif "image" in block:
            file_part = _media_to_file_part("image", block["image"]["format"], block["image"]["source"])
            if file_part:
                parts.append(file_part)
        elif "video" in block:
            file_part = _media_to_file_part("video", block["video"]["format"], block["video"]["source"])
            if file_part:
                parts.append(file_part)
        elif "audio" in block:
            file_part = _media_to_file_part("audio", block["audio"]["format"], block["audio"]["source"])
            if file_part:
                parts.append(file_part)
        elif "document" in block:
            document = block["document"]
            file_part = _media_to_file_part("document", document["format"], document["source"], document.get("name"))
            if file_part:
                parts.append(file_part)
    return parts


def _media_to_file_part(
    kind: str,
    media_format: str,
    source: ImageSource | VideoSource | AudioSource | DocumentSource,
    name: str | None = None,
) -> Part | None:
    """Convert a media format and source to an A2A file part.

    Args:
        kind: Block kind ("image", "video", "audio" or "document").
        media_format: Strands media format (e.g. "png", "pdf").
        source: The block's source.
        name: File name, set for documents.

    Returns:
        A2A part carrying the bytes, or None if the source has no bytes.
    """
    if "bytes" not in source:
        return None

    return _compat.file_part(source["bytes"], _MEDIA_MIME_TYPES[kind].get(media_format.lower()), name)


def _extract_task_state(response: A2AResponse) -> TaskState | None:
    """Extract the task state carried by one response of the stream, if any.

    Args:
        response: One response of the A2A client stream.

    Returns:
        The TaskState if this response carries one (a task or a status update), else None.
    """
    item = _compat.stream_item(response)
    return _item_task_state(item) if item is not None else None


def _item_task_state(item: _compat.StreamItem) -> TaskState | None:
    """Extract the task state a stream item carries, if any (a ``task`` or a ``status`` item)."""
    if item.kind == "status":
        state: TaskState = item.payload.state
        return state
    if item.kind == "task" and _compat.task_has_status(item.payload):
        task_state: TaskState = item.payload.status.state
        return task_state
    return None


def _parts_to_content(parts: Sequence[Part] | None) -> list[ContentBlock]:
    """Convert a sequence of A2A text Parts into Strands ContentBlocks.

    Drops non-text parts and empty-text parts (the latter appear as a content-less
    ``last_chunk`` marker on compliant-streaming artifact updates).
    """
    return [{"text": text} for part in parts or () if (text := _compat.part_text(part))]


def _task_snapshot_content(task: Task) -> list[ContentBlock]:
    """Extract the content of a ``task`` snapshot, the whole reply of a peer that does not stream.

    The artifacts are the answer. The status message follows them when the task stopped in any
    state other than ``completed`` (an approval prompt, a failure reason), as it does for a
    streamed reply. The status message of a ``completed`` task only matters when there is no
    artifact.
    """
    artifact_content = [content for artifact in task.artifacts or () for content in _parts_to_content(artifact.parts)]
    status_content = _parts_to_content(_compat.status_message_parts(task.status))
    if not artifact_content:
        return status_content
    if task.status.state in _STATE_TO_STOP_REASON and task.status.state != _compat.COMPLETED:
        return artifact_content + status_content
    return artifact_content


@dataclass
class _ResponseAccumulator:
    """Accumulates content and task state across a full A2A StreamResponse sequence.

    See ``convert_responses_to_agent_result`` for the content precedence this implements.
    """

    artifact_parts: dict[str, list[ContentBlock]] = field(default_factory=dict)
    artifact_order: list[str] = field(default_factory=list)
    terminal_message_content: list[ContentBlock] = field(default_factory=list)
    narration_content: list[ContentBlock] = field(default_factory=list)
    task_content: list[ContentBlock] = field(default_factory=list)
    message_content: list[ContentBlock] = field(default_factory=list)
    task_state: TaskState | None = None

    def ingest(self, response: A2AResponse) -> None:
        """Fold one response of the stream into the accumulated content and task state."""
        item = _compat.stream_item(response)
        if item is None:
            return
        state = _item_task_state(item)
        if state is not None:
            self.task_state = state
        if item.task is not None:
            # A 0.3 client sends the task as accumulated so far with every update; it is the fallback content.
            self.task_content = _task_snapshot_content(item.task)

        if item.kind == "artifact":
            self._ingest_artifact_update(item.payload)
        elif item.kind == "status":
            self._ingest_status_update(item.payload)
        elif item.kind == "task":
            self.task_content = _task_snapshot_content(item.payload)
        else:
            self.message_content = _parts_to_content(item.payload.parts)

    def _ingest_artifact_update(self, update: TaskArtifactUpdateEvent) -> None:
        """Fold one artifact_update event, honoring ``append`` (A2A: false/unset replaces)."""
        artifact_id = update.artifact.artifact_id
        parts_content = _parts_to_content(update.artifact.parts)
        if artifact_id not in self.artifact_parts:
            self.artifact_parts[artifact_id] = []
            self.artifact_order.append(artifact_id)
        if update.append:
            self.artifact_parts[artifact_id].extend(parts_content)
        else:
            self.artifact_parts[artifact_id] = parts_content

    def _ingest_status_update(self, status: TaskStatus) -> None:
        """Route a status_update's message: a terminal state carries actionable text, else narration."""
        message_parts = _compat.status_message_parts(status)
        if message_parts is None:
            return
        parts_content = _parts_to_content(message_parts)
        if status.state in _STATE_TO_STOP_REASON:
            self.terminal_message_content = parts_content
        else:
            self.narration_content = parts_content

    @property
    def artifact_content(self) -> list[ContentBlock]:
        """Accumulated artifact content across all artifact ids, in first-seen order."""
        return [content for artifact_id in self.artifact_order for content in self.artifact_parts[artifact_id]]

    @property
    def content(self) -> list[ContentBlock]:
        """The final content for the AgentResult, per the precedence documented on the caller."""
        artifact_content = self.artifact_content
        if artifact_content or self.terminal_message_content:
            return artifact_content + self.terminal_message_content
        return self.task_content or self.message_content or self.narration_content

    def to_agent_result(self) -> AgentResult:
        """Build the AgentResult from everything ingested so far."""
        task_state = self.task_state
        stop_reason: StopReason = (
            _STATE_TO_STOP_REASON.get(task_state, "end_turn") if task_state is not None else "end_turn"
        )
        message: Message = {"role": "assistant", "content": self.content}
        state_dict: dict[str, str] = {}
        if task_state is not None:
            state_dict["a2a_task_state"] = _task_state_to_str(task_state)
        return AgentResult(
            stop_reason=stop_reason,
            message=message,
            metrics=EventLoopMetrics(),
            state=state_dict,
        )


def convert_responses_to_agent_result(responses: Sequence[A2AResponse]) -> AgentResult:
    """Convert the full sequence of A2A StreamResponse events from one call into an AgentResult.

    Each StreamResponse carries at most one of ``task`` | ``message`` | ``status_update`` |
    ``artifact_update``, and no single event is guaranteed to carry the final content by itself, so
    content is reconstructed across the whole stream:
    - ``artifact_update`` parts accumulate per ``artifact_id``, honoring the event's ``append``
      flag (A2A schema: unset/false replaces that artifact's accumulated parts, true appends to
      them), so a peer that re-sends a cumulative artifact each turn doesn't duplicate content.
    - a terminal ``status_update`` message (one whose state is in ``_STATE_TO_STOP_REASON``,
      e.g. input_required or failed) is appended after any artifact content, since it carries
      the actionable text (an approval prompt, a failure reason) rather than duplicating it.
    - a ``task`` or ``message`` response supplies content directly when no artifact or
      terminal-status content was found. A ``task`` snapshot follows the same order: its
      artifacts, then its status message when the task stopped in a state other than completed.
    - a non-terminal ``status_update`` message is progress narration and is only used as a
      fallback when nothing else carried content.

    Maps A2A task lifecycle states to appropriate Strands stop_reasons:
    - completed → end_turn
    - failed → end_turn (with error content)
    - canceled → end_turn (with cancellation info)
    - rejected → end_turn (with rejection info)
    - input_required → interrupt (agent needs user input)
    - auth_required → interrupt (agent needs authentication)

    Args:
        responses: All StreamResponse events observed for one ``send_message`` call, in order.

    Returns:
        AgentResult with extracted content and metadata.
    """
    accumulator = _ResponseAccumulator()
    for response in responses:
        accumulator.ingest(response)
    return accumulator.to_agent_result()
