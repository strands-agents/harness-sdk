"""Typing contract for `A2AResponse` on the installed a2a-sdk line.

`A2AStreamEvent` hands out each response as the installed line returns it: a protobuf `StreamResponse` on 1.x, read
with ``HasField``, and a ``(Task, update)`` tuple or a `Message` on 0.3, read by unpacking. Each half checks against
the line it names: mypy selects it through ``always_true`` in pyproject.toml, pyright through ``defineConstant``
(``A2A_V1 = true`` on 1.x, ``false`` on 0.3).

Each ``type: ignore`` below asserts an error: with ``warn_unused_ignores`` (mypy) or
``reportUnnecessaryTypeIgnoreComment`` (pyright) an ignore that no longer fires fails the check.
"""

from typing_extensions import assert_type

from strands.multiagent.a2a._compat import A2A_V1
from strands.types.a2a import A2AResponse, A2AStreamEvent

if A2A_V1:
    from a2a.types import Part, StreamResponse, TaskArtifactUpdateEvent

    def artifact_parts(update: A2AResponse) -> list[Part]:
        """The documented 1.x reading: ``HasField`` on the oneof, then the member."""
        assert_type(update, StreamResponse)
        if update.HasField("artifact_update"):
            assert_type(update.artifact_update, TaskArtifactUpdateEvent)
            return list(update.artifact_update.artifact.parts)
        return []

    def no_tuple_on_v1(update: A2AResponse) -> None:
        """A 1.x response is a protobuf message, so the 0.3 unpacking and fields are absent."""
        task, event = update  # type: ignore[misc]
        _ = update.artifact  # type: ignore[attr-defined]

    A2AStreamEvent(StreamResponse())

else:
    from a2a.types import Message, Role, Task, TaskArtifactUpdateEvent, TaskStatusUpdateEvent

    def message_or_task(update: A2AResponse) -> str:
        """The documented 0.3 reading: a `Message`, or a ``(Task, update)`` pair to unpack."""
        if isinstance(update, Message):
            return update.message_id
        task, event = update
        assert_type(task, Task)
        assert_type(event, TaskStatusUpdateEvent | TaskArtifactUpdateEvent | None)
        return task.id if event is None else event.task_id

    def no_protobuf_on_v03(update: A2AResponse) -> None:
        """A 0.3 response has no ``HasField``, and its tuple has exactly two items."""
        _ = update.HasField("artifact_update")  # type: ignore[union-attr]
        if not isinstance(update, Message):
            task, event, extra = update  # type: ignore[misc]

    A2AStreamEvent(Message(message_id="m", role=Role.agent, parts=[]))
