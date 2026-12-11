The assistant can talk to Riley, but conversation alone cannot answer the question that matters: where is ORD-123? Connect the model to a trusted lookup so facts come from application code rather than model memory.

**In this lesson**

-   Typed tool definitions
-   Tool calling and tool selection
-   Deterministic business data

## Choose your agent assembly

Harness is the recommended default. The lesson inputs stay the same; switch tabs to compare only the assembly layer.

(( tab "Harness (recommended)" ))
[View src/agent-factory.ts on GitHub](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/agent-factory.ts#L181-L195)

```typescript
if (workshopImplementation() === "harness") {
  return createHarness({
    ...agentOptions,
    model: model ?? harnessModel(settings, maxTokens),
    // This support application grants only the tools taught in each lesson.
    // Shell, file, web, delegation, and background execution remain opt-in.
    builtinTools: [],
    builtinPlugins: [],
    skills: false,
    memory: false,
    session: false,
    contextManager,
    backgroundTasks,
  });
}
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
[View src/agent-factory.ts on GitHub](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/agent-factory.ts#L199-L206)

```typescript
return new Agent({
  ...agentOptions,
  model: model ?? createWorkshopModel(settings, maxTokens),
  // Keep the direct SDK path on the current strategy API instead of
  // inheriting the deprecated sliding-window compatibility default.
  contextManager,
  backgroundTasks,
});
```
(( /tab "Harness SDK (direct)" ))

## Build it

Register the order-status tool with the agent and instruct it to use trusted data before discussing an order. The model decides when to call the tool, while the application normalizes the order ID and returns the stable status, expected delivery, and next action.

**Shared lesson code**

```typescript
import { createWorkshopAgent } from "./agent-factory.js";
import { getOrderStatus } from "./tools.js";

async function main(): Promise<void> {
  const agent = await createWorkshopAgent({
    systemPrompt:
      "You are a concise support-triage assistant. Always use get_order_status before discussing an order.",
    tools: [getOrderStatus],
    printer: false,
  });

  const result = await agent.invoke(
    "Riley asks: where is order ORD-123, and what should I do next?",
  );
  console.log(result.toString());
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
npm run lesson:2
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk npm run lesson:2
```
(( /tab "Harness SDK (direct)" ))

Ask for ORD-123 and inspect the tool trace and response. In a typical run, the agent uses the order-status tool and reports the in-transit fixture with Friday delivery. Then try an unknown order and inspect the tool’s stable not-found result.

**Checkpoint:** In a typical run, the trace includes the order-status tool and the response reflects the known ORD-123 fixture.

**Take it further:** Add a second deterministic order fixture and verify the agent selects the correct record for each customer request.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/02_add_a_tool.ts)
