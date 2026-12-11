Null implementation of conversation management.

## NullConversationManager

```python
@deprecated(
    _deprecation_message("NullConversationManager", "Pass context_manager=False to the Agent instead."),
    # Constructed internally whenever context management is turned off; see ConversationManager.
    category=None,
)
class NullConversationManager(ConversationManager)
```

Defined in: [src/strands/agent/conversation\_manager/null\_conversation\_manager.py:18](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/agent/conversation_manager/null_conversation_manager.py#L18)

A no-op conversation manager that does not modify the conversation history.

Deprecated: This class will be removed in v2.0.0. Pass `context_manager=False` to the Agent instead. See the [migration guide](https://strandsagents.com/docs/user-guide/sdk/context-management/%60migrating%60-to-the-strategy-api) for migration steps.

Useful for:

-   Testing scenarios where conversation management should be disabled
-   Cases where conversation history is managed externally
-   Situations where the full conversation history should be preserved

#### apply\_management

```python
def apply_management(agent: "Agent", **kwargs: Any) -> None
```

Defined in: [src/strands/agent/conversation\_manager/null\_conversation\_manager.py:33](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/agent/conversation_manager/null_conversation_manager.py#L33)

Does nothing to the conversation history.

**Arguments**:

-   `agent` - The agent whose conversation history will remain unmodified.
-   `**kwargs` - Additional keyword arguments for future extensibility.

#### reduce\_context

```python
def reduce_context(agent: "Agent",
                   e: Exception | None = None,
                   **kwargs: Any) -> None
```

Defined in: [src/strands/agent/conversation\_manager/null\_conversation\_manager.py:42](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/agent/conversation_manager/null_conversation_manager.py#L42)

Does not reduce context.

When called reactively (e is not None), re-raises the overflow exception since this manager cannot reduce context. When called proactively (e is None), returns silently.

**Arguments**:

-   `agent` - The agent whose conversation history will remain unmodified.
-   `e` - The exception that triggered the context reduction, if any.
-   `**kwargs` - Additional keyword arguments for future extensibility.

**Raises**:

-   `e` - If provided (reactive overflow).