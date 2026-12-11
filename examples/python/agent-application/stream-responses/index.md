The support result is trustworthy and typed, but Riley still sees nothing until the entire turn finishes. Stream the response so the application can acknowledge progress while tools and model output arrive.

**In this lesson**

-   Asynchronous agent streams
-   Incremental text events
-   Final-result lifecycle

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

Invoke the same grounded support turn through the streaming API and consume events as they arrive. Print text deltas immediately while allowing tool activity and the final agent result to complete through the same stream lifecycle.

**Shared lesson code**

```python
"""Lesson 4: print model text as it arrives from the agent stream."""

import asyncio

from agent_factory import build_agent
from agent_tools import get_order_status


async def main() -> None:
    agent = build_agent(
        instructions=(
            "You are a concise support-triage assistant. Use get_order_status "
            "before discussing an order."
        ),
        tools=[get_order_status],
    )

    async for event in agent.stream_async(
        "Give Riley a two-sentence update for order ORD-123 and the next action."
    ):
        text = event.get("data")
        if text:
            print(text, end="", flush=True)
    print()


if __name__ == "__main__":
    asyncio.run(main())
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
python 04_stream_responses.py
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk python 04_stream_responses.py
```
(( /tab "Harness SDK (direct)" ))

Run the lesson in a terminal and watch the response appear incrementally. Compare the time to first visible text with the non-streaming lesson, without assuming the final wording will be identical.

**Checkpoint:** Text appears incrementally before the final agent result.

**Take it further:** Track whether each event contains text, tool activity, or the final result and print a small event label without changing the customer-facing response.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/04_stream_responses.py)
