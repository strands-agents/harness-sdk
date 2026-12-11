Sliding window conversation history management.

## SlidingWindowConversationManager

```python
@deprecated(
    _deprecation_message(
        "SlidingWindowConversationManager",
        'Pass context_manager=\{"strategies": ["overflow_protection"]} to the Agent, or a ContextManager '
        "built from Offload.drop strategies.",
    ),
    # Still the Agent's default when neither context_manager nor conversation_manager is set; see
    # ConversationManager.
    category=None,
)
class SlidingWindowConversationManager(ConversationManager)
```

Defined in: [src/strands/agent/conversation\_manager/sliding\_window\_conversation\_manager.py:34](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/agent/conversation_manager/sliding_window_conversation_manager.py#L34)

Implements a sliding window strategy for managing conversation history.

Deprecated: This class will be removed in v2.0.0. Pass `context_manager=\{"strategies": ["overflow_protection"]}` to the Agent, or build a `ContextManager` from `Offload.drop` strategies. See the [migration guide](https://strandsagents.com/docs/user-guide/sdk/context-management/%60migrating%60-to-the-strategy-api) for migration steps.

This class handles the logic of maintaining a conversation window that preserves tool usage pairs and avoids invalid window states.

When truncation is enabled (the default), large tool results are partially truncated, preserving the first and last 200 characters, and image blocks inside tool results are replaced with descriptive text placeholders. Truncation targets the oldest tool results first so the most relevant recent context is preserved as long as possible.

Supports proactive management during agent loop execution via the per\_turn parameter.

#### \_\_init\_\_

```python
def __init__(window_size: int = 40,
             should_truncate_results: bool = True,
             *,
             per_turn: bool | int = False,
             pin_first: int | None = None,
             proactive_compression: bool | ProactiveCompressionConfig
             | None = None)
```

Defined in: [src/strands/agent/conversation\_manager/sliding\_window\_conversation\_manager.py:54](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/agent/conversation_manager/sliding_window_conversation_manager.py#L54)

Initialize the sliding window conversation manager.

**Arguments**:

-   `window_size` - Maximum number of messages to keep in the agent’s history. Use 0 to clear all messages on every reduction. Defaults to 40 messages.
    
-   `should_truncate_results` - Truncate tool results when a message is too large for the model’s context window
    
-   `per_turn` - Controls when to apply message management during agent execution.
    
    -   False (default): Only apply management at the end (default behavior)
    -   True: Apply management before every model call
    -   int (e.g., 3): Apply management before every N model calls
    
    When to use per\_turn: If your agent performs many tool operations in loops (e.g., web browsing with frequent screenshots), enable per\_turn to proactively manage message history and prevent the agent loop from slowing down. Start with per\_turn=True and adjust to a specific frequency (e.g., per\_turn=5) if needed for performance tuning.
    
-   `pin_first` - Number of messages at the start of the conversation to permanently pin. Pinned messages are protected from eviction during context reduction.
    
-   `proactive_compression` - Enable proactive context compression before the model call.
    
    -   `True`: compress when 70% of the context window is used (default threshold).
    -   `\{"compression_threshold": float}`: compress at the specified ratio (0, 1\].
    -   `False` or `None`: disabled, only reactive overflow recovery is used.

**Raises**:

-   `ValueError` - If window\_size is negative, or if per\_turn is 0 or a negative integer.

#### register\_hooks

```python
def register_hooks(registry: "HookRegistry", **kwargs: Any) -> None
```

Defined in: [src/strands/agent/conversation\_manager/sliding\_window\_conversation\_manager.py:103](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/agent/conversation_manager/sliding_window_conversation_manager.py#L103)

Register hook callbacks for per-turn conversation management.

**Arguments**:

-   `registry` - The hook registry to register callbacks with.
-   `**kwargs` - Additional keyword arguments for future extensibility.

#### get\_state

```python
def get_state() -> dict[str, Any]
```

Defined in: [src/strands/agent/conversation\_manager/sliding\_window\_conversation\_manager.py:145](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/agent/conversation_manager/sliding_window_conversation_manager.py#L145)

Get the current state of the conversation manager.

**Returns**:

Dictionary containing the manager’s state, including model call count for per-turn tracking.

#### restore\_from\_session

```python
def restore_from_session(state: dict[str, Any]) -> list | None
```

Defined in: [src/strands/agent/conversation\_manager/sliding\_window\_conversation\_manager.py:155](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/agent/conversation_manager/sliding_window_conversation_manager.py#L155)

Restore the conversation manager’s state from a session.

**Arguments**:

-   `state` - Previous state of the conversation manager

**Returns**:

Optional list of messages to prepend to the agent’s messages.

#### apply\_management

```python
def apply_management(agent: "Agent", **kwargs: Any) -> None
```

Defined in: [src/strands/agent/conversation\_manager/sliding\_window\_conversation\_manager.py:168](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/agent/conversation_manager/sliding_window_conversation_manager.py#L168)

Apply the sliding window to the agent’s messages array to maintain a manageable history size.

This method is called after every event loop cycle to apply a sliding window if the message count exceeds the window size.

**Arguments**:

-   `agent` - The agent whose messages will be managed. This list is modified in-place.
-   `**kwargs` - Additional keyword arguments for future extensibility.

#### reduce\_context

```python
def reduce_context(agent: "Agent",
                   e: Exception | None = None,
                   **kwargs: Any) -> None
```

Defined in: [src/strands/agent/conversation\_manager/sliding\_window\_conversation\_manager.py:188](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/agent/conversation_manager/sliding_window_conversation_manager.py#L188)

Trim the oldest messages to reduce the conversation context size.

When `e` is set (reactive overflow recovery), attempts to truncate large tool results first before falling back to message trimming.

When `e` is None (proactive compression or routine management), only trims messages without attempting tool result truncation.

The method handles special cases where trimming the messages leads to:

-   toolResult with no corresponding toolUse
-   toolUse with no corresponding toolResult

**Arguments**:

-   `agent` - The agent whose messages will be reduce. This list is modified in-place.
-   `e` - The exception that triggered the context reduction, if any. When set, this is a reactive overflow recovery call. When None, this is a proactive or routine management call.
-   `**kwargs` - Additional keyword arguments for future extensibility.

**Raises**:

-   `ContextWindowOverflowException` - If the context cannot be reduced further and a context overflow error was provided (e is not None). When called during routine window management or proactive compression (e is None), logs a warning and returns without modification.