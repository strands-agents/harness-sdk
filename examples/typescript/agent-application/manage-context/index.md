A long-running support conversation can outgrow the model’s useful context window. Keep recent turns and the support facts Riley still needs without sending the entire transcript on every request.

**In this lesson**

-   Current automatic context management
-   Explicit context strategies
-   Preserved support facts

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

Configure the current automatic context-management strategy, add enough history to trigger it, and inspect the context measurements. Harness configures the default strategy; the direct SDK path passes the same strategy to the agent. Keep durable order facts in tools, memory, or Stash instead of assuming every old turn will remain.

**Shared lesson code**

```typescript
import { tool } from "@strands-agents/sdk";
import { z } from "zod";

import { createWorkshopAgent } from "./agent-factory.js";

const loadSupportHistory = tool({
  name: "load_support_history",
  description: "Load the complete support history for an order.",
  inputSchema: z.object({ orderId: z.string() }),
  callback: ({ orderId }) => ({
    orderId,
    events: Array.from(
      { length: 120 },
      (_, index) =>
        `Event ${index + 1}: carrier scan recorded for ${orderId} at checkpoint ${index + 1}.`,
    ),
  }),
});

const agent = await createWorkshopAgent({
  systemPrompt:
    "Always call load_support_history before summarizing an order. Keep the final reply to one sentence.",
  tools: [loadSupportHistory],
  contextManager: "auto",
  printer: false,
});

const result = await agent.invoke(
  "Load the full history for ORD-123 and summarize the latest state.",
);
const serializedMessages = JSON.stringify(
  agent.messages.map((message) => message.toJSON()),
);
const offloaded = serializedMessages.includes('"offloaded":');

console.log(result.toString());
console.log(`Messages retained: ${agent.messages.length}`);
console.log("Large tool result offloaded:", offloaded);
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
npm run lesson:23
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk npm run lesson:23
```
(( /tab "Harness SDK (direct)" ))

Run the context lesson in each language and compare total conversation activity with the managed context. Rust uses a deterministic model; Python and TypeScript seed the same oversized valid tool result before invoking the configured model. Verify both Harness and SDK paths preserve a valid user-assistant-tool sequence.

**Checkpoint:** The active context uses a bounded management strategy while durable support facts remain outside transient history.

**Take it further:** Replace automatic management with an explicit strategy and preserve the current order and unresolved escalation outside transient history.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/23_manage_context.ts)
