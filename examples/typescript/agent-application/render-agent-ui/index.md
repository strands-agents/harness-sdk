The application now knows what it can render, but the agent still returns only text. Let it choose a status card and the next useful control while keeping every component inside the validated catalog.

**In this lesson**

-   Stateful render tools
-   Validated agent-generated UI
-   Text and component response contracts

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

Register a `render_ui` tool that accepts only the typed component list, collects components for the current turn, and returns them beside a short text reply. The prompt asks the agent to show the order status and offer the two-step support escalation flow without duplicating every field in prose.

**Shared lesson code**

```typescript
import { SupportChat } from "./support-chat.js";

const chat = await SupportChat.create();
const reply = await chat.send(
  "Show Riley the latest status for order ORD-123 and the next step.",
);
console.log(JSON.stringify(reply, null, 2));
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
npm run lesson:7
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk npm run lesson:7
```
(( /tab "Harness SDK (direct)" ))

Request the latest status for ORD-123 and inspect the `{ "text": ..., "ui": [...] }` result. Confirm that the status component contains the deterministic fixture and that the text remains brief.

**Checkpoint:** In a typical run, the order-status request returns brief reply text and validated UI components for ORD-123.

**Take it further:** Ask the agent to offer support escalation after the status card and verify every returned action is one the application recognizes.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/07_render_agent_ui.ts)
