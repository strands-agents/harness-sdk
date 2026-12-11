The deployed application can serve Riley, but an operator cannot yet explain what happened inside a slow or failed turn. Capture the agent lifecycle without adding logging code to every tool.

**In this lesson**

-   Hooks and lifecycle events
-   Event ordering
-   Safe operational logging

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Register hooks around invocation and tool events, then record the event names and outcomes produced by one support turn. Keep prompts, credentials, and customer-provided values out of the operational log. This focused lesson does not modify the HTTP server; register the selected hooks in the shared agent factory when you operationalize the pattern.

```python
"""Lesson 16: observe the agent loop with typed lifecycle hooks."""

from strands.hooks import (
    AfterInvocationEvent,
    AfterToolCallEvent,
    BeforeInvocationEvent,
    BeforeToolCallEvent,
    HookProvider,
    HookRegistry,
)

from agent_factory import build_agent
from agent_tools import get_order_status


class LifecycleLog(HookProvider):
    def register_hooks(self, registry: HookRegistry) -> None:
        registry.add_callback(BeforeInvocationEvent, self.before_invocation)
        registry.add_callback(BeforeToolCallEvent, self.before_tool)
        registry.add_callback(AfterToolCallEvent, self.after_tool)
        registry.add_callback(AfterInvocationEvent, self.after_invocation)

    def before_invocation(self, event: BeforeInvocationEvent) -> None:
        print(f"invocation started: {event.agent.name}")

    def before_tool(self, event: BeforeToolCallEvent) -> None:
        print(f"tool selected: {event.tool_use['name']}")

    def after_tool(self, event: AfterToolCallEvent) -> None:
        print(f"tool completed: {event.tool_use['name']}")

    def after_invocation(self, event: AfterInvocationEvent) -> None:
        print(f"invocation completed: {event.agent.name}")


agent = build_agent(
    instructions="Use the order-status tool before discussing an order.",
    tools=[get_order_status],
    hooks=[LifecycleLog()],
)

result = agent("Where is ORD-123?")
print(result)
```

## Run and verify

```bash
python 16_observe_lifecycle.py
```

Run one known-order request and inspect the event sequence. Model and tool choices can vary, but the trace should preserve the order of the lifecycle events that occurred.

**Checkpoint:** One support turn produces an ordered lifecycle trace without logging sensitive content.

**Take it further:** Carry a request correlation identifier into each event without placing it in the model prompt.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/16_observe_lifecycle.py)
