Session management restores one conversation, but Riley’s communication preference should survive across separate support cases. Store only the durable fact instead of treating the entire transcript as memory.

**In this lesson**

-   Long-term memory versus sessions
-   Scoped memory records
-   Explicit memory writes and reads

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Store Riley’s approved communication preference in a durable memory store, then search for it independently of the active conversation. Keep transient order status and support-case details out of long-term memory. Use Stash instead when a workflow needs larger working files or multi-step artifacts.

```typescript
import { MemoryManager } from "@strands-agents/sdk";
import { FileMemoryStore } from "@strands-agents/sdk/vended-memory-stores/file-memory-store";

const store = new FileMemoryStore({
  name: "support-preferences",
  description: "Durable customer support preferences",
});
const memory = new MemoryManager({
  stores: [store],
  injection: false,
  searchToolConfig: false,
  addToolConfig: false,
});

await memory.add(
  "Riley prefers delivery updates by email and concise status summaries.",
  {
    metadata: {
      customer: "Riley",
      source: "support-workshop",
    },
  },
);

const matches = await memory.search("How should Riley receive updates?");
console.log(
  JSON.stringify(
    matches.map((entry) => ({
      content: entry.content,
      metadata: entry.metadata,
    })),
    null,
    2,
  ),
);
```

## Run and verify

```bash
npm run lesson:22
```

Save the preference, restart the lesson, and search for it again. Confirm the full transcript was not stored.

**Checkpoint:** A durable preference survives beyond one conversation without retaining the full transcript.

**Take it further:** Add customer scoping, expiry, and deletion controls.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/22_long_term_memory.ts)
