Riley now receives a grounded answer, but the rest of the support application cannot reliably route or display free-form prose. Turn the result into a contract that application code can validate and consume.

**In this lesson**

-   Schema-constrained model output
-   Typed deserialization
-   Stable application contracts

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

Define the support-triage fields the application needs, pass that schema with the request, and read the validated value from the agent result. The tool still supplies the facts; structured output makes the final handoff predictable across model wording changes.

**Shared lesson code**

```typescript
import { z } from "zod";

import { createWorkshopAgent } from "./agent-factory.js";
import { getOrderStatus } from "./tools.js";

const supportTriageSchema = z.object({
  customer: z.string().describe("Customer name"),
  orderId: z.string().describe("Normalized order id"),
  status: z.string().describe("Current order status"),
  nextAction: z.string().describe("Recommended customer action"),
});

async function main(): Promise<void> {
  const agent = await createWorkshopAgent({
    systemPrompt: "Use the order tool, then return a concise support triage record.",
    tools: [getOrderStatus],
    printer: false,
  });

  const result = await agent.invoke(
    "Create a support triage record for Riley and order ORD-123.",
    { structuredOutputSchema: supportTriageSchema },
  );
  if (!result.structuredOutput) {
    throw new Error("The model did not return structured output");
  }
  console.log(JSON.stringify(result.structuredOutput, null, 2));
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
npm run lesson:3
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk npm run lesson:3
```
(( /tab "Harness SDK (direct)" ))

Run the lesson and inspect the customer, normalized order ID, status, and next action fields. Compare the typed object with the prose from the previous lesson and identify which values a UI could render directly.

**Checkpoint:** The response validates as a typed support-triage record.

**Take it further:** Add an expected-delivery field to the output contract and update the prompt so the validated record carries the complete order status.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/03_structured_output.ts)
