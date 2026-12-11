Riley can complete the support flow, but an application restart erases the conversation and forces the customer to repeat the problem. Give each browser chat a durable session so the support context survives the process.

**In this lesson**

-   Stable browser chat identifiers
-   Session managers and local storage
-   Conversation restoration across restarts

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

Keep the chat UUID in browser storage, attach the same ID to each API request, and create the agent with a file-backed session manager. The server restores the prior message history when it sees that chat again after a restart.

**Shared lesson code**

```typescript
process.env.PERSIST_SESSIONS = "1";
console.log("Restart this process, then continue the same browser chat.");
await import("./server.js");

export {};
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
npm run lesson:10
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk npm run lesson:10
```
(( /tab "Harness SDK (direct)" ))

Start the persistent server, discuss ORD-123, stop the process, and restart it without clearing the browser. Continue the conversation and verify the agent retains the earlier support context.

**Checkpoint:** After a server restart, the same browser chat loads its prior order-support history before continuing.

**Take it further:** Use a separate session directory, create two browser chats, and inspect how their snapshots remain isolated.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/10_persist_conversations.ts)
