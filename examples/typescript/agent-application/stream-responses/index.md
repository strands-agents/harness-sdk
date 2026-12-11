The support result is trustworthy and typed, but Riley still sees nothing until the entire turn finishes. Stream the response so the application can acknowledge progress while tools and model output arrive.

**In this lesson**

-   Asynchronous agent streams
-   Incremental text events
-   Final-result lifecycle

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

Invoke the same grounded support turn through the streaming API and consume events as they arrive. Print text deltas immediately while allowing tool activity and the final agent result to complete through the same stream lifecycle.

**Shared lesson code**

```typescript
import { createWorkshopAgent } from "./agent-factory.js";
import { getOrderStatus } from "./tools.js";

async function main(): Promise<void> {
  const agent = await createWorkshopAgent({
    systemPrompt:
      "You are a concise support-triage assistant. Use get_order_status before discussing an order.",
    tools: [getOrderStatus],
    printer: false,
  });

  for await (const event of agent.stream(
    "Give Riley a two-sentence update for order ORD-123 and the next action.",
  )) {
    if (
      event.type === "modelStreamUpdateEvent" &&
      event.event.type === "modelContentBlockDeltaEvent" &&
      event.event.delta.type === "textDelta"
    ) {
      process.stdout.write(event.event.delta.text);
    }
  }
  process.stdout.write("\n");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
npm run lesson:4
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk npm run lesson:4
```
(( /tab "Harness SDK (direct)" ))

Run the lesson in a terminal and watch the response appear incrementally. Compare the time to first visible text with the non-streaming lesson, without assuming the final wording will be identical.

**Checkpoint:** Text appears incrementally before the final agent result.

**Take it further:** Track whether each event contains text, tool activity, or the final result and print a small event label without changing the customer-facing response.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/04_stream_responses.ts)
