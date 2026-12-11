The assistant can talk to Riley, but conversation alone cannot answer the question that matters: where is ORD-123? Connect the model to a trusted lookup so facts come from application code rather than model memory.

**In this lesson**

-   Typed tool definitions
-   Tool calling and tool selection
-   Deterministic business data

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

Register the order-status tool with the agent and instruct it to use trusted data before discussing an order. The model decides when to call the tool, while the application normalizes the order ID and returns the stable status, expected delivery, and next action.

**Shared lesson code**

```python
"""Lesson 2: give the agent a deterministic order-status tool."""

from agent_factory import build_agent
from agent_tools import get_order_status


def main() -> None:
    agent = build_agent(
        instructions=(
            "You are a concise support-triage assistant. Always use "
            "get_order_status before discussing an order."
        ),
        tools=[get_order_status],
    )
    result = agent("Riley asks: where is order ORD-123, and what should I do next?")
    print(result)


if __name__ == "__main__":
    main()
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
python 02_add_a_tool.py
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk python 02_add_a_tool.py
```
(( /tab "Harness SDK (direct)" ))

Ask for ORD-123 and inspect the tool trace and response. In a typical run, the agent uses the order-status tool and reports the in-transit fixture with Friday delivery. Then try an unknown order and inspect the tool’s stable not-found result.

**Checkpoint:** In a typical run, the trace includes the order-status tool and the response reflects the known ORD-123 fixture.

**Take it further:** Add a second deterministic order fixture and verify the agent selects the correct record for each customer request.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/02_add_a_tool.py)
