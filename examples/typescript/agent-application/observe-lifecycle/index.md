The deployed application can serve Riley, but an operator cannot yet explain what happened inside a slow or failed turn. Capture the agent lifecycle without adding logging code to every tool.

**In this lesson**

-   Hooks and lifecycle events
-   Event ordering
-   Safe operational logging

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Register hooks around invocation and tool events, then record the event names and outcomes produced by one support turn. Keep prompts, credentials, and customer-provided values out of the operational log. This focused lesson does not modify the HTTP server; register the selected hooks in the shared agent factory when you operationalize the pattern.

```typescript
import {
  AfterInvocationEvent,
  AfterToolCallEvent,
  BeforeInvocationEvent,
  BeforeToolCallEvent,
  InitializedEvent,
} from "@strands-agents/sdk";

import { createWorkshopAgent } from "./agent-factory.js";
import { getOrderStatus } from "./tools.js";

const events: string[] = [];
const agent = await createWorkshopAgent({
  tools: [getOrderStatus],
  printer: false,
});

agent.addHook(InitializedEvent, () => {
  events.push("agent initialized");
});
agent.addHook(BeforeInvocationEvent, () => {
  events.push("invocation started");
});
agent.addHook(BeforeToolCallEvent, (event) => {
  events.push(`tool started: ${event.toolUse.name}`);
});
agent.addHook(AfterToolCallEvent, (event) => {
  events.push(`tool finished: ${event.toolUse.name}`);
});
agent.addHook(AfterInvocationEvent, () => {
  events.push("invocation finished");
});

const result = await agent.invoke("Use trusted data to check ORD-123.");
console.log(result.toString());
console.log(events.join("\n"));
```

## Run and verify

```bash
npm run lesson:16
```

Run one known-order request and inspect the event sequence. Model and tool choices can vary, but the trace should preserve the order of the lifecycle events that occurred.

**Checkpoint:** One support turn produces an ordered lifecycle trace without logging sensitive content.

**Take it further:** Carry a request correlation identifier into each event without placing it in the model prompt.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/16_observe_lifecycle.ts)
