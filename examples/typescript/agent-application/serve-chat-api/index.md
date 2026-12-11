Riley’s status card exists only in terminal JSON. Put a small HTTP boundary around the agent and connect the shared browser client so the support journey becomes an application someone can actually use.

**In this lesson**

-   Chat API request and response contracts
-   Per-chat in-memory state
-   Browser rendering for typed components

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

Serve the static client and accept `POST /api/chat` requests containing a chat ID and message. Route each request to its conversation, return the validated text-and-UI payload, and let the browser render only the known component types.

**Shared lesson code**

```typescript
import { fileURLToPath } from "node:url";

import express from "express";
import { z } from "zod";

import { loadRuntimeConfig } from "./12_configure_runtime.js";
import {
  ReadinessGate,
  registerHealthRoutes,
} from "./13_health_and_readiness.js";
import { parseAgentCoreInvocation } from "./agentcore-http.js";
import { SupportChat } from "./support-chat.js";

const app = express();
const chats = new Map<string, Promise<SupportChat>>();
const runtime = loadRuntimeConfig();
const readiness = new ReadinessGate();
const requestSchema = z.object({
  chat: z.string().regex(/^[a-z0-9-]{1,64}$/),
  message: z.string().min(1).max(4_000),
});

app.use(express.json());
registerHealthRoutes(app, readiness);
app.get("/ping", (_request, response) => {
  response.json(readiness.agentCoreHealth());
});

app.use("/api", (request, response, next) => {
  if (
    runtime.apiToken !== undefined &&
    request.headers.authorization !== `Bearer ${runtime.apiToken}`
  ) {
    response.status(401).json({ error: "A valid bearer token is required." });
    return;
  }
  next();
});

function supportChat(chat: string): Promise<SupportChat> {
  if (!chats.has(chat)) {
    chats.set(
      chat,
      SupportChat.create(
        runtime.persistSessions
          ? { sessionId: chat, storageDir: runtime.sessionDir }
          : {},
      ),
    );
  }
  return chats.get(chat)!;
}

app.post("/api/chat", async (request, response) => {
  const parsed = requestSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "Expected a valid { chat, message } request." });
    return;
  }

  const { chat, message } = parsed.data;

  try {
    const chatSession = await supportChat(chat);
    response.json(await chatSession.send(message));
  } catch (error) {
    chats.delete(chat);
    console.error("Support request failed; details intentionally omitted.");
    response.status(500).json({ error: "The agent hit an error. Please try that turn again." });
  }
});

app.post("/invocations", async (request, response) => {
  const invocation = parseAgentCoreInvocation(
    request.body,
    request.header("x-amzn-bedrock-agentcore-runtime-session-id"),
  );
  if (invocation === undefined) {
    response.status(400).json({
      error: "Expected prompt or message text and an optional sessionId.",
    });
    return;
  }

  try {
    const chatSession = await supportChat(invocation.chat);
    response.json(await chatSession.send(invocation.message));
  } catch {
    chats.delete(invocation.chat);
    response.status(500).json({ error: "The agent invocation failed." });
  }
});

app.use(express.static(fileURLToPath(new URL("../web", import.meta.url))));

const server = app.listen(runtime.port, runtime.host, () => {
  readiness.markReady();
  console.log("Support server is ready.");
  if (runtime.persistSessions) {
    console.log("Conversation snapshot persistence is enabled.");
  }
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    readiness.beginDrain();
    server.close(() => process.exit(0));
  });
}
```

## Run and verify

(( tab "Harness (recommended)" ))
```bash
npm run lesson:8
```
(( /tab "Harness (recommended)" ))

(( tab "Harness SDK (direct)" ))
```bash
STRANDS_IMPLEMENTATION=sdk npm run lesson:8
```
(( /tab "Harness SDK (direct)" ))

Start the server, open the loopback URL, and ask where ORD-123 is. Trace the request from the browser to the agent and back to the rendered status card.

**Checkpoint:** The local browser client can send a message and, in a typical model turn, render the returned support status.

**Take it further:** Open a second browser profile or private window and confirm its chat ID receives independent in-memory conversation state.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/server.ts)
