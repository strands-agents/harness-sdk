Riley opens the support chat because order ORD-123 has not arrived. Before the application can inspect an order, it needs an assistant with a clear role, a safe boundary, and a useful first response.

**In this lesson**

-   Harness-first agent assembly and direct SDK construction
-   Portable model provider configuration
-   System prompts as behavioral boundaries
-   One-turn invocation and result handling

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

Build the smallest complete support agent with Strands Harness. The shared factory selects a provider from MODEL\_PROVIDER, MODEL\_ID, and MODEL\_BASE\_URL and disables unrelated built-in tools. Set STRANDS\_IMPLEMENTATION=sdk to assemble the same inputs directly with the Strands Harness SDK. Both paths forbid invented order status and keep presentation under application control.

**Shared lesson code**

```typescript
import { createWorkshopAgent } from "./agent-factory.js";

async function main(): Promise<void> {
  const agent = await createWorkshopAgent({
    systemPrompt:
      "You are a concise support-triage assistant. Be clear about what you know, and never invent an order status.",
    printer: false,
  });

  const result = await agent.invoke(
    "Riley needs help with order ORD-123. Greet Riley and explain how you can help.",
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
npm run lesson:1
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk npm run lesson:1
```
(( /tab "Harness SDK (direct)" ))

Run both paths for ORD-123. Compare assembly code rather than model wording, and confirm neither claims a status before a trusted data source exists.

**Checkpoint:** Inspect a response shaped by the configured support role without a claimed order status.

**Take it further:** Switch to another configured provider without changing the prompt or support contract, then tighten the system prompt so the assistant asks for an order ID when one is missing.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/01_first_agent.ts)
