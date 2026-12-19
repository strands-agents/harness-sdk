"""Additional A2A types."""

from typing import TypeAlias

from ..multiagent.a2a._compat import A2AResponse as _A2AResponse
from ._events import TypedEvent

# One response of an A2A client stream: a ``StreamResponse`` on a2a-sdk 1.x, a ``(Task, update)`` tuple or a
# ``Message`` on a2a-sdk 0.3.
A2AResponse: TypeAlias = _A2AResponse


class A2AStreamEvent(TypedEvent):
    """Event emitted for every update received from the remote A2A server.

    This event wraps every response received during streaming, as the installed a2a-sdk returns it
    (see ``A2AResponse``): the initial task, artifact updates, status updates and complete messages.

    The event is emitted for EVERY update from the server, regardless of whether
    it represents a complete or partial response. When streaming completes, an
    AgentResultEvent containing the final AgentResult is also emitted after all
    A2AStreamEvents.
    """

    def __init__(self, a2a_event: A2AResponse) -> None:
        """Initialize with A2A event.

        Args:
            a2a_event: The original A2A response.
        """
        super().__init__(
            {
                "type": "a2a_stream",
                "event": a2a_event,  # Nest A2A event to avoid field conflicts
            }
        )
