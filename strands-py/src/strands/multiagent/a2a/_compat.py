"""Compatibility layer over the `a2a-sdk` 0.3 and 1.x lines.

`a2a-sdk` 1.0 moved the A2A types from Pydantic models to protobuf messages, renamed the task states and the part
constructors, and stopped wrapping server errors. Build and read A2A objects through this module so the rest of the
package stays version-agnostic. Branch on `A2A_V1` only where behavior differs between the two lines; the helpers below
resolve the shape differences once.

mypy note: mypy runs against the installed line only. `A2A_V1` is listed under `always_true` in pyproject.toml, so mypy
checks the 1.x branches and skips the 0.3 ones, which run in the a2a-sdk 0.3 CI jobs.
"""

import base64
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal, TypeAlias

import a2a.types
from a2a.types import Message, Part, Role, Task, TaskStatus

if TYPE_CHECKING:
    from a2a.server.tasks import TaskUpdater

__all__ = [
    "A2A_V1",
    "AUTH_REQUIRED",
    "A2AResponse",
    "CANCELED",
    "COMPLETED",
    "FAILED",
    "INPUT_REQUIRED",
    "REJECTED",
    "WORKING",
    "FileData",
    "ProtocolError",
    "StreamItem",
    "agent_text_message",
    "card_to_dict",
    "client_card",
    "client_session",
    "data_part",
    "file_part",
    "internal_error",
    "invalid_params",
    "new_task",
    "part_data",
    "part_file",
    "part_text",
    "requires_input",
    "send_message",
    "status_message_parts",
    "task_has_status",
    "stream_item",
    "task_state_name",
    "text_part",
    "unsupported_operation",
    "user_message",
]

# Feature-probed rather than version-parsed so pre-releases resolve by capability: 1.x streams one protobuf
# `StreamResponse` type, where 0.3 yields `(Task, update)` tuples and bare messages.
A2A_V1: bool = hasattr(a2a.types, "StreamResponse")


@dataclass(frozen=True)
class FileData:
    """The file a part carries: raw bytes or a URL, with its media type and file name when the peer set them."""

    data: bytes | None
    url: str | None
    media_type: str | None
    filename: str | None


StreamItemKind = Literal["task", "message", "status", "artifact"]


@dataclass(frozen=True)
class StreamItem:
    """One response of a client stream, classified the same way on both lines.

    ``payload`` is the `Task` for ``task``, the `Message` for ``message``, the `TaskStatus` for ``status`` and the
    `TaskArtifactUpdateEvent` for ``artifact``. ``task`` is the task snapshot that a 0.3 client sends along with each
    update; 1.x sends none.
    """

    kind: StreamItemKind
    payload: Any
    task: Task | None = None


# One response of a client stream on the installed line. A checker that cannot tell which line is installed reads both
# branches: mypy keeps the first declaration and pyright the explicit `TypeAlias` one, so both see 1.x, the line the
# `a2a-sdk` range resolves to. Setting `A2A_V1` false (mypy `always_false`, pyright `defineConstant`) leaves only the
# implicit 0.3 alias.
if A2A_V1:
    from a2a.types import StreamResponse

    A2AResponse: TypeAlias = StreamResponse
else:
    from a2a.types import TaskArtifactUpdateEvent as _ArtifactUpdate
    from a2a.types import TaskStatusUpdateEvent

    A2AResponse = tuple[Task, TaskStatusUpdateEvent | _ArtifactUpdate | None] | Message


if A2A_V1:
    from a2a.helpers import new_data_part, new_task_from_user_message, new_text_message, new_text_part
    from a2a.utils.constants import PROTOCOL_VERSION_0_3
    from a2a.utils.errors import A2AError, InternalError, InvalidParamsError, UnsupportedOperationError
    from google.protobuf.json_format import MessageToDict

    # Errors this server raises for the request it received. A2A client errors are subclasses too.
    ProtocolError: TypeAlias = A2AError

    # Every whole number up to this magnitude is exactly one double, so it survives a protobuf ``Value``.
    _MAX_EXACT_INT = 2**53

    def _restore_ints(value: Any) -> Any:
        """Rebuild a decoded protobuf ``Value`` with whole-number floats as ints and sorted keys, at any depth.

        A ``Value`` holds every number as a double, so the ``3`` a peer sent decodes as ``3.0`` and breaks code that
        indexes or counts with it. JSON does not tell ``3`` from ``3.0`` either, so the int is the faithful reading.

        A ``Struct`` is a protobuf map, which keeps no key order: the same part decodes in a different order in each
        process. Its keys are always strings, so sorting them by code point is one total order, the one
        ``json.dumps(sort_keys=True)`` uses. Keys are kept as sent, and list order is the peer's, so only map order
        changes.
        """
        if isinstance(value, float) and value.is_integer() and abs(value) <= _MAX_EXACT_INT:
            return int(value)
        if isinstance(value, dict):
            return {key: _restore_ints(value[key]) for key in sorted(value)}
        if isinstance(value, list):
            return [_restore_ints(item) for item in value]
        return value

    def text_part(text: str) -> Part:
        """Build a text part."""
        return new_text_part(text)

    def data_part(data: dict[str, Any]) -> Part:
        """Build a data part."""
        return new_data_part(data)

    def file_part(data: bytes, media_type: str | None, filename: str | None) -> Part:
        """Build a file part that carries raw bytes."""
        return Part(raw=data, media_type=media_type or "", filename=filename or "")

    def task_has_status(task: Task) -> bool:
        """Return whether a task carries a status."""
        has_status: bool = task.HasField("status")
        return has_status

    def status_message_parts(status: TaskStatus) -> Sequence[Part] | None:
        """Return the parts of a status message, or None when the status carries no message."""
        return status.message.parts if status.HasField("message") else None

    def part_text(part: Part) -> str | None:
        """Return the text of a text part, else None."""
        return part.text if part.HasField("text") else None

    def part_data(part: Part) -> Any:
        """Return the structured data of a data part as plain Python values, else None."""
        return _restore_ints(MessageToDict(part.data)) if part.HasField("data") else None

    def part_file(part: Part) -> FileData | None:
        """Return the file of a file part, else None."""
        if not (part.HasField("raw") or part.HasField("url")):
            return None
        return FileData(
            data=part.raw if part.HasField("raw") else None,
            url=part.url if part.HasField("url") else None,
            media_type=part.media_type or None,
            filename=part.filename or None,
        )

    def user_message(parts: Sequence[Part], message_id: str) -> Message:
        """Build a user message."""
        return Message(role=Role.ROLE_USER, parts=parts, message_id=message_id)

    def agent_text_message(text: str, context_id: str, task_id: str) -> Message:
        """Build an agent message with one text part."""
        return new_text_message(text, context_id=context_id, task_id=task_id)

    def new_task(message: Message) -> Task:
        """Build the task a new request starts."""
        return new_task_from_user_message(message)

    def invalid_params(message: str) -> Exception:
        """Build the error for malformed or unresolvable request parameters."""
        return InvalidParamsError(message=message)

    def internal_error(message: str) -> Exception:
        """Build the error for a request this server cannot process."""
        return InternalError(message=message)

    def unsupported_operation() -> Exception:
        """Build the error for an operation the task does not allow in its state."""
        return UnsupportedOperationError()

    async def requires_input(updater: "TaskUpdater", message: Message) -> None:
        """Park the task in ``input-required``; the request's event stream ends with this update."""
        await updater.requires_input(message=message)

    def task_state_name(state: Any) -> str:
        """Render a task state in kebab case, for example ``"input-required"``."""
        if state == a2a.types.TaskState.TASK_STATE_UNSPECIFIED:
            return "unknown"
        name: str = a2a.types.TaskState.Name(state)  # type: ignore[attr-defined]
        return name.removeprefix("TASK_STATE_").lower().replace("_", "-")

    def stream_item(response: A2AResponse) -> StreamItem | None:
        """Classify one response of a client stream."""
        if response.HasField("artifact_update"):
            return StreamItem("artifact", response.artifact_update)
        if response.HasField("status_update"):
            return StreamItem("status", response.status_update.status)
        if response.HasField("task"):
            return StreamItem("task", response.task)
        if response.HasField("message"):
            return StreamItem("message", response.message)
        return None

    def card_to_dict(card: a2a.types.AgentCard) -> dict[str, Any]:
        """Render an agent card as the JSON object its peers read."""
        result: dict[str, Any] = MessageToDict(card)
        return result

    def _below_0_3(version: str) -> bool:
        """Return whether a protocol version such as ``"0.2.5"`` is older than 0.3; an unparsable one is not."""
        try:
            major, minor = (int(number) for number in version.split(".")[:2])
        except ValueError:
            return False
        return (major, minor) < (0, 3)

    def client_card(card: a2a.types.AgentCard) -> a2a.types.AgentCard:
        """Return the card to build a client from: a copy that reads each interface older than 0.3 as 0.3.

        The resolver maps a pre-1.0 card's top-level ``url`` to an interface that keeps the card's
        ``protocolVersion`` and defaults ``preferredTransport`` to JSONRPC. `ClientFactory` only picks its 0.3
        transport from 0.3 up and finds no transport for a 0.2.x card, so a 0.2.x interface is relabeled 0.3. The
        caller's card is left as it is.
        """
        if not any(_below_0_3(interface.protocol_version) for interface in card.supported_interfaces):
            return card
        result = a2a.types.AgentCard()
        result.CopyFrom(card)
        for interface in result.supported_interfaces:
            if _below_0_3(interface.protocol_version):
                interface.protocol_version = PROTOCOL_VERSION_0_3
        return result

    async def send_message(client: Any, message: Message) -> AsyncIterator[A2AResponse]:
        """Send a message through an A2A client and yield its responses."""
        async for response in client.send_message(a2a.types.SendMessageRequest(message=message)):
            yield response

    @asynccontextmanager
    async def client_session(client: Any, *, owns_transport: bool) -> AsyncIterator[Any]:
        """Close the client once the caller is done with it.

        A 1.x client leaves an ``httpx_client`` that came in through its ``ClientConfig`` open, so it is always safe
        to close.
        """
        async with client:
            yield client

else:
    from a2a.types import DataPart, FilePart, FileWithBytes, TextPart
    from a2a.types import TaskState as _TaskState
    from a2a.utils import new_agent_text_message
    from a2a.utils import new_task as _new_task
    from a2a.utils.errors import ServerError

    # 0.3 wraps every error this server raises in `ServerError`; its client errors are plain exceptions.
    ProtocolError: TypeAlias = ServerError

    def text_part(text: str) -> Part:
        """Build a text part."""
        return Part(root=TextPart(text=text))

    def data_part(data: dict[str, Any]) -> Part:
        """Build a data part."""
        return Part(root=DataPart(data=data))

    def file_part(data: bytes, media_type: str | None, filename: str | None) -> Part:
        """Build a file part that carries base64-encoded bytes."""
        file = FileWithBytes(bytes=base64.b64encode(data).decode("ascii"), mime_type=media_type, name=filename)
        return Part(root=FilePart(file=file))

    def task_has_status(task: Task) -> bool:
        """Return whether a task carries a status; a 0.3 task always does."""
        return True

    def status_message_parts(status: TaskStatus) -> Sequence[Part] | None:
        """Return the parts of a status message, or None when the status carries no message."""
        return status.message.parts if status.message is not None else None

    def part_text(part: Part) -> str | None:
        """Return the text of a text part, else None."""
        text = getattr(part.root, "text", None)
        return text if isinstance(text, str) else None

    def part_data(part: Part) -> Any:
        """Return the structured data of a data part, else None."""
        return part.root.data if isinstance(part.root, DataPart) else None

    def part_file(part: Part) -> FileData | None:
        """Return the file of a file part, else None.

        Raises:
            ValueError: If the part's bytes are not valid base64.
        """
        if not isinstance(part.root, FilePart):
            return None
        # `file` is a FileWithBytes or a FileWithUri, and a peer may leave `mime_type` and `name` out.
        file = part.root.file
        filename = getattr(file, "name", None)
        encoded = getattr(file, "bytes", None)
        data: bytes | None = None
        if encoded:
            try:
                data = base64.b64decode(encoded)
            except ValueError as error:
                raise ValueError(f"Failed to decode base64 data for file '{filename}': {error}") from error
        return FileData(
            data=data,
            url=getattr(file, "uri", None),
            media_type=getattr(file, "mime_type", None),
            filename=filename,
        )

    def user_message(parts: Sequence[Part], message_id: str) -> Message:
        """Build a user message."""
        return Message(role=Role.user, parts=list(parts), message_id=message_id)

    def agent_text_message(text: str, context_id: str, task_id: str) -> Message:
        """Build an agent message with one text part."""
        return new_agent_text_message(text, context_id, task_id)

    def new_task(message: Message) -> Task:
        """Build the task a new request starts."""
        return _new_task(message)

    def invalid_params(message: str) -> Exception:
        """Build the error for malformed or unresolvable request parameters."""
        return ServerError(error=a2a.types.InvalidParamsError(message=message))

    def internal_error(message: str) -> Exception:
        """Build the error for a request this server cannot process."""
        return ServerError(error=a2a.types.InternalError(message=message))

    def unsupported_operation() -> Exception:
        """Build the error for an operation the task does not allow in its state."""
        return ServerError(error=a2a.types.UnsupportedOperationError())

    async def requires_input(updater: "TaskUpdater", message: Message) -> None:
        """Park the task in ``input-required``; the request's event stream ends with this update.

        A2A 0.3 marks the last event of a stream ``final``, and input-required ends it. The flag is also what
        lets the SDK's event consumer close the queue itself: without it the consumer waits for the request
        handler to close the queue after ``execute`` returns, and on Python 3.13+ a2a-sdk 0.3.0 and 0.3.1
        fail that request with ``Queue is closed.`` when the close lands while the consumer is not waiting
        on the queue.
        """
        await updater.requires_input(message=message, final=True)

    def task_state_name(state: Any) -> str:
        """Render a task state in kebab case, for example ``"input-required"``."""
        return str(state.value)

    def stream_item(response: A2AResponse) -> StreamItem | None:
        """Classify one response of a client stream."""
        if isinstance(response, Message):
            return StreamItem("message", response)
        task, update = response
        if isinstance(update, _ArtifactUpdate):
            return StreamItem("artifact", update, task) if update.artifact is not None else StreamItem("task", task)
        if isinstance(update, TaskStatusUpdateEvent):
            return StreamItem("status", update.status, task) if update.status is not None else StreamItem("task", task)
        return StreamItem("task", task)

    def card_to_dict(card: a2a.types.AgentCard) -> dict[str, Any]:
        """Render an agent card as the JSON object its peers read."""
        result: dict[str, Any] = card.model_dump(mode="json", exclude_none=True)
        return result

    def client_card(card: a2a.types.AgentCard) -> a2a.types.AgentCard:
        """Return the card to build a client from; a 0.3 client reads a 0.2.x card as it is."""
        return card

    async def send_message(client: Any, message: Message) -> AsyncIterator[A2AResponse]:
        """Send a message through an A2A client and yield its responses."""
        async for response in client.send_message(message):
            yield response

    @asynccontextmanager
    async def client_session(client: Any, *, owns_transport: bool) -> AsyncIterator[Any]:
        """Close the client once the caller is done with it, when this call owns its transport.

        A 0.3 client closes its ``httpx_client`` even when the caller supplied it, so a client built on the caller's
        ``httpx_client`` is left open.
        """
        try:
            yield client
        finally:
            if owns_transport:
                await client.close()


if A2A_V1:
    WORKING = a2a.types.TaskState.TASK_STATE_WORKING
    COMPLETED = a2a.types.TaskState.TASK_STATE_COMPLETED
    FAILED = a2a.types.TaskState.TASK_STATE_FAILED
    CANCELED = a2a.types.TaskState.TASK_STATE_CANCELED
    REJECTED = a2a.types.TaskState.TASK_STATE_REJECTED
    INPUT_REQUIRED = a2a.types.TaskState.TASK_STATE_INPUT_REQUIRED
    AUTH_REQUIRED = a2a.types.TaskState.TASK_STATE_AUTH_REQUIRED
else:
    WORKING = _TaskState.working
    COMPLETED = _TaskState.completed
    FAILED = _TaskState.failed
    CANCELED = _TaskState.canceled
    REJECTED = _TaskState.rejected
    INPUT_REQUIRED = _TaskState.input_required
    AUTH_REQUIRED = _TaskState.auth_required
