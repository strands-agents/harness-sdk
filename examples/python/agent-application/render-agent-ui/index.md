The application now knows what it can render, but the agent still returns only text. Let it choose a status card and the next useful control while keeping every component inside the validated catalog.

**In this lesson**

-   Stateful render tools
-   Validated agent-generated UI
-   Text and component response contracts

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

Register a `render_ui` tool that accepts only the typed component list, collects components for the current turn, and returns them beside a short text reply. The prompt asks the agent to show the order status and offer the two-step support escalation flow without duplicating every field in prose.

**Shared lesson code**

```python
"""Lesson 7: let the support agent choose validated UI components."""

import json

from support_app import Chat


if __name__ == "__main__":
    reply = Chat().send("Show Riley the latest status for order ORD-123 and the next step.")
    print(json.dumps(reply, indent=2))
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
python 07_render_agent_ui.py
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk python 07_render_agent_ui.py
```
(( /tab "Harness SDK (direct)" ))

Request the latest status for ORD-123 and inspect the `{ "text": ..., "ui": [...] }` result. Confirm that the status component contains the deterministic fixture and that the text remains brief.

**Checkpoint:** In a typical run, the order-status request returns brief reply text and validated UI components for ORD-123.

**Take it further:** Ask the agent to offer support escalation after the status card and verify every returned action is one the application recognizes.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/07_render_agent_ui.py)
