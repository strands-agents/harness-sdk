LLM steering prompt mappers for generating evaluation prompts.

## LLMPromptMapper

```python
class LLMPromptMapper(Protocol)
```

Defined in: [src/strands/vended\_plugins/steering/handlers/llm/mappers.py:108](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/vended_plugins/steering/handlers/llm/mappers.py#L108)

Protocol for mapping context and events to LLM evaluation prompts.

#### create\_steering\_prompt

```python
def create_steering_prompt(steering_context: SteeringContext,
                           tool_use: ToolUse | None = None,
                           **kwargs: Any) -> str
```

Defined in: [src/strands/vended\_plugins/steering/handlers/llm/mappers.py:111](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/vended_plugins/steering/handlers/llm/mappers.py#L111)

Create steering prompt for LLM evaluation.

**Arguments**:

-   `steering_context` - Steering context with populated data
-   `tool_use` - Tool use object for tool call events (None for other events)
-   `**kwargs` - Additional event data for other steering events

**Returns**:

Formatted prompt string for LLM evaluation

## DefaultPromptMapper

```python
class DefaultPromptMapper(LLMPromptMapper)
```

Defined in: [src/strands/vended\_plugins/steering/handlers/llm/mappers.py:127](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/vended_plugins/steering/handlers/llm/mappers.py#L127)

Default prompt mapper for steering evaluation.

#### create\_steering\_prompt

```python
def create_steering_prompt(steering_context: SteeringContext,
                           tool_use: ToolUse | None = None,
                           **kwargs: Any) -> str
```

Defined in: [src/strands/vended\_plugins/steering/handlers/llm/mappers.py:130](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/vended_plugins/steering/handlers/llm/mappers.py#L130)

Create default steering prompt using Agent SOP structure.

Uses Agent SOP format for structured, constraint-based prompts. See: [https://github.com/strands-agents/agent-sop](https://github.com/strands-agents/agent-sop)