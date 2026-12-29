"""This package provides classes for managing conversation history during agent execution.

Deprecated: Every manager in this package will be removed in v2.0.0, along with the Agent's
``conversation_manager`` parameter. Use the Agent's ``context_manager`` parameter and
:mod:`strands.context_manager` instead. See the
[migration guide](https://strandsagents.com/docs/user-guide/sdk/context-management/#migrating-to-the-strategy-api)
for migration steps.

It includes:

- ConversationManager: Abstract base class defining the conversation management interface
- ProactiveCompressionConfig: Configuration type for proactive compression settings
- NullConversationManager: A no-op implementation that does not modify conversation history
- SlidingWindowConversationManager: An implementation that maintains a sliding window of messages to control context
  size while preserving conversation coherence
- SummarizingConversationManager: An implementation that summarizes older context instead
  of simply trimming it

Conversation managers help control memory usage and context length while maintaining relevant conversation state, which
is critical for effective agent interactions.
"""

from .conversation_manager import ConversationManager, ProactiveCompressionConfig
from .null_conversation_manager import NullConversationManager
from .sliding_window_conversation_manager import SlidingWindowConversationManager
from .summarizing_conversation_manager import SummarizingConversationManager

__all__ = [
    "ConversationManager",
    "NullConversationManager",
    "ProactiveCompressionConfig",
    "SlidingWindowConversationManager",
    "SummarizingConversationManager",
]
