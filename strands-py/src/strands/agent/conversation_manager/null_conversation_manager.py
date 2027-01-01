"""Null implementation of conversation management."""

import logging
from typing import TYPE_CHECKING, Any

from typing_extensions import deprecated

if TYPE_CHECKING:
    from ...agent.agent import Agent
    from ...types.content import Message

from .conversation_manager import ConversationManager, _deprecation_message

logger = logging.getLogger(__name__)

# Conversation managers whose saved session state the no-op manager can adopt.
# This is the migration path for existing sessions: an agent that switches to
# ``context_manager`` (or ``context_manager=False``) runs with a
# NullConversationManager internally, so restoring a session saved by one of
# these managers must not fail just because the class name changed.
_LEGACY_CONVERSATION_MANAGERS = frozenset({"SlidingWindowConversationManager", "SummarizingConversationManager"})


@deprecated(
    _deprecation_message("NullConversationManager", "Pass context_manager=False to the Agent instead."),
    # Constructed internally whenever context management is turned off; see ConversationManager.
    category=None,
)
class NullConversationManager(ConversationManager):
    """A no-op conversation manager that does not modify the conversation history.

    Deprecated: This class will be removed in v2.0.0. Pass ``context_manager=False`` to the Agent
    instead. See the
    [migration guide](https://strandsagents.com/docs/user-guide/sdk/context-management/#migrating-to-the-strategy-api)
    for migration steps.

    Useful for:

    - Testing scenarios where conversation management should be disabled
    - Cases where conversation history is managed externally
    - Situations where the full conversation history should be preserved
    """

    def restore_from_session(self, state: dict[str, Any]) -> "list[Message] | None":
        """Restore state, adopting legacy conversation-manager state when present.

        Sessions saved by ``SlidingWindowConversationManager`` or
        ``SummarizingConversationManager`` can be continued after switching to
        ``context_manager``: the saved ``removed_message_count`` is preserved
        (repository session managers use it as the offset of already-removed
        messages, so dropping it would resurrect them), and a saved summary
        message is returned for prepending, mirroring
        ``SummarizingConversationManager.restore_from_session``. Snapshot
        restore already carries the summary inside ``messages`` and ignores
        the return value, so it is not duplicated there. Any other class-name
        mismatch still raises, as before.

        Args:
            state: Previous state of the conversation manager.

        Returns:
            The saved summary message to prepend, if the legacy state has one.

        Raises:
            ValueError: If the state was written by an unknown manager, or the
                legacy state is malformed.
        """
        name = state.get("__name__")
        if name == self.__class__.__name__:
            return super().restore_from_session(state)
        if name not in _LEGACY_CONVERSATION_MANAGERS:
            raise ValueError("Invalid conversation manager state.")

        removed_message_count = state.get("removed_message_count", 0)
        if (
            not isinstance(removed_message_count, int)
            or isinstance(removed_message_count, bool)
            or removed_message_count < 0
        ):
            raise ValueError("Invalid conversation manager state.")

        summary_message = state.get("summary_message")
        if summary_message is not None and not (
            isinstance(summary_message, dict)
            and isinstance(summary_message.get("role"), str)
            and isinstance(summary_message.get("content"), list)
        ):
            raise ValueError("Invalid conversation manager state.")

        self.removed_message_count = removed_message_count
        logger.warning(
            "legacy_conversation_manager=<%s> | continuing existing session under context_manager; "
            "removed_message_count=<%s> preserved%s",
            name,
            removed_message_count,
            ", saved summary restored" if summary_message else "",
        )
        return [summary_message] if summary_message else None

    def apply_management(self, agent: "Agent", **kwargs: Any) -> None:
        """Does nothing to the conversation history.

        Args:
            agent: The agent whose conversation history will remain unmodified.
            **kwargs: Additional keyword arguments for future extensibility.
        """
        pass

    def reduce_context(self, agent: "Agent", e: Exception | None = None, **kwargs: Any) -> None:
        """Does not reduce context.

        When called reactively (e is not None), re-raises the overflow exception since this
        manager cannot reduce context. When called proactively (e is None), returns silently.

        Args:
            agent: The agent whose conversation history will remain unmodified.
            e: The exception that triggered the context reduction, if any.
            **kwargs: Additional keyword arguments for future extensibility.

        Raises:
            e: If provided (reactive overflow).
        """
        if e:
            raise e
