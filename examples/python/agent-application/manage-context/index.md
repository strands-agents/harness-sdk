A long-running support conversation can outgrow the model’s useful context window. Keep recent turns and the support facts Riley still needs without sending the entire transcript on every request.

**In this lesson**

-   Current automatic context management
-   Explicit context strategies
-   Preserved support facts

## Choose your agent assembly

Harness is the recommended default. The lesson inputs stay the same; switch tabs to compare only the assembly layer.

(( tab "Harness (recommended)" ))
[View agent\_factory.py on GitHub](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/agent_factory.py#L227-L252)

```python
if implementation == "harness":
    if model is None:
        assert settings is not None
        # Custom endpoints and native Ollama need an explicit client so
        # endpoint configuration stays independent from Harness internals.
        resolved_model = (
            build_sdk_model(settings)
            if settings.base_url is not None or settings.provider == "ollama"
            else settings.harness_reference
        )
    else:
        resolved_model = model

    return _create_harness(
        model=resolved_model,
        instructions=instructions,
        tools=selected_tools,
        builtin_tools=[],
        background_tasks=False,
        context_manager=context_manager,
        session=False,
        skills=False,
        memory=False,
        builtin_plugins=[],
        **agent_kwargs,
    )
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
[View agent\_factory.py on GitHub](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/agent_factory.py#L256-L263)

```python
resolved_model = model if model is not None else build_sdk_model(settings)
return Agent(
    model=resolved_model,
    system_prompt=instructions,
    tools=selected_tools,
    context_manager=context_manager,
    **agent_kwargs,
)
```
(( /tab "Harness SDK (direct)" ))

## Build it

Configure the current automatic context-management strategy, add enough history to trigger it, and inspect the context measurements. Harness configures the default strategy; the direct SDK path passes the same strategy to the agent. Keep durable order facts in tools, memory, or Stash instead of assuming every old turn will remain.

**Shared lesson code**

```python
"""Lesson 23: offload a large tool result with automatic context management."""

from agent_factory import build_agent
from agent_tools import get_order_status


def count_offloaded(value: object) -> int:
    """Count context-manager placeholders in a nested message value."""

    if isinstance(value, dict):
        return int("offloaded" in value) + sum(count_offloaded(item) for item in value.values())
    if isinstance(value, list):
        return sum(count_offloaded(item) for item in value)
    return 0


agent = build_agent(
    instructions="Keep support answers concise and use trusted order data.",
    tools=[get_order_status],
    context_manager="auto",
)

# Seed a valid prior tool exchange with a deliberately oversized result. The
# next invocation always crosses auto mode's tool-result threshold, independent
# of the live model's wording or tool choice.
agent.messages.extend(
    [
        {
            "role": "user",
            "content": [{"text": "Load the carrier event history for ORD-123."}],
        },
        {
            "role": "assistant",
            "content": [
                {
                    "toolUse": {
                        "toolUseId": "history-1",
                        "name": "get_order_status",
                        "input": {"order_id": "ORD-123"},
                    }
                }
            ],
        },
        {
            "role": "user",
            "content": [
                {
                    "toolResult": {
                        "toolUseId": "history-1",
                        "status": "success",
                        "content": [{"text": "carrier scan event " * 4_000}],
                    }
                }
            ],
        },
    ]
)

print(agent("Summarize the current order and next action in one sentence."))
print(f"context placeholders created: {count_offloaded(agent.messages)}")
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
python 23_manage_context.py
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk python 23_manage_context.py
```
(( /tab "Harness SDK (direct)" ))

Run the context lesson in each language and compare total conversation activity with the managed context. Rust uses a deterministic model; Python and TypeScript seed the same oversized valid tool result before invoking the configured model. Verify both Harness and SDK paths preserve a valid user-assistant-tool sequence.

**Checkpoint:** The active context uses a bounded management strategy while durable support facts remain outside transient history.

**Take it further:** Replace automatic management with an explicit strategy and preserve the current order and unresolved escalation outside transient history.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/23_manage_context.py)
