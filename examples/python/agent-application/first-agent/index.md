Riley opens the support chat because order ORD-123 has not arrived. Before the application can inspect an order, it needs an assistant with a clear role, a safe boundary, and a useful first response.

**In this lesson**

-   Harness-first agent assembly and direct SDK construction
-   Portable model provider configuration
-   System prompts as behavioral boundaries
-   One-turn invocation and result handling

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

Build the smallest complete support agent with Strands Harness. The shared factory selects a provider from MODEL\_PROVIDER, MODEL\_ID, and MODEL\_BASE\_URL and disables unrelated built-in tools. Set STRANDS\_IMPLEMENTATION=sdk to assemble the same inputs directly with the Strands Harness SDK. Both paths forbid invented order status and keep presentation under application control.

**Shared lesson code**

```python
"""Lesson 1: configure and invoke a minimal Strands agent."""

from agent_factory import build_agent


def main() -> None:
    agent = build_agent(
        instructions=(
            "You are a concise support-triage assistant. Be clear about what "
            "you know, and never invent an order status."
        ),
    )
    result = agent("Riley needs help with order ORD-123. Greet Riley and explain how you can help.")
    print(result)


if __name__ == "__main__":
    main()
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
python 01_first_agent.py
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk python 01_first_agent.py
```
(( /tab "Harness SDK (direct)" ))

Run both paths for ORD-123. Compare assembly code rather than model wording, and confirm neither claims a status before a trusted data source exists.

**Checkpoint:** Inspect a response shaped by the configured support role without a claimed order status.

**Take it further:** Switch to another configured provider without changing the prompt or support contract, then tighten the system prompt so the assistant asks for an order ID when one is missing.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/01_first_agent.py)
