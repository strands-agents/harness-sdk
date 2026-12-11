Strands harness has two independent ways to remember, and they answer different questions. A **session** (checkpoint) persists one conversation so you can resume that exact task after a restart. **Long-term memory** distills durable facts and recalls them across every conversation, whether or not a session is involved. They are orthogonal: you can run with neither, either, or both.

Out of the box Strands harness keeps **sessions on** and **memory on**, so a fresh agent already carries knowledge between unrelated runs, but does not resume a specific conversation until you give it a session id.

## Which do you need?

| You want to… | Use | How |
| --- | --- | --- |
| Resume a task after a restart | A **session** | Set a session id |
| Carry facts, preferences, or decisions across unrelated runs | **Long-term memory** | On by default |
| Resume a task and retain knowledge | **Both** | Set an id; leave memory on |
| A one-shot task that should leave no trace | Neither | Disable sessions and memory |

The rest of this page is the detail behind that table, and the honest operational answers (concurrency, isolation, deletion) for running either in production.

## Checkpoints: resume one conversation

A session persists a single conversation and replays it only when you resume that id. Set a session id and Strands harness writes its state to disk, then rehydrates it next time you build an agent with the same id:

(( tab "Python" ))
```python
from strands_harness import create_harness

agent = create_harness(session={"id": "refactor-parser"})
agent("Let's refactor the parser. Where should we start?")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { createHarness } from '@strands-agents/harness'

const agent = await createHarness({ session: { id: 'refactor-parser' } })
await agent.invoke("Let's refactor the parser. Where should we start?")
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands_harness::{
    HarnessAgentOptions, SessionConfig, create_harness,
};

let session = SessionConfig::builder().id("refactor-parser").build();
let mut agent = create_harness(
    HarnessAgentOptions::builder().session(session).build(),
)
.await?;
agent.invoke("Where should we start?").await?;
```
(( /tab "Rust" ))

State is written under `./.agent/sessions`. Override it with `session={"dir": ...}``session: { dir }``SessionConfig::builder().dir(...)`. Offloaded tool results from context management are kept there too, so a long task survives restarts intact. To use a different backend, pass your own session manager through to the agent. Your explicit manager wins over the one Strands harness builds from `session`.

(( tab "Python" ))
The harness uses a `SnapshotSessionManager` backed by `LocalFileStorage` and restores the latest checkpoint during construction. The SDK also ships S3 storage.
(( /tab "Python" ))

(( tab "TypeScript" ))
The harness uses a `SessionManager` over file storage and restores the latest checkpoint during construction. The SDK also ships S3 storage.
(( /tab "TypeScript" ))

(( tab "Rust" ))
The harness uses a `SessionManager` over file storage. The latest checkpoint is restored when the agent initializes on its first invocation. Supply another `Storage` implementation for a different backend.
(( /tab "Rust" ))

For the full option set see [persist sessions](/docs/user-guide/harness/configure/sessions/index.md). The Strands Harness SDK-level [session management](/docs/user-guide/sdk/agents/session-management/index.md) and [snapshots](/docs/user-guide/sdk/agents/snapshots/index.md) pages cover immutable, time-travel checkpoints and manual save/restore.

## Long-term memory: carry facts across conversations

Memory is on by default. Strands harness distills durable facts into files under `./.agent/memory`, searches them before each user turn, and folds the top matches into context, so knowledge survives across sessions and works with sessions off. The agent also gets a `search_memory` tool for on-demand recall, and extraction runs in the background every few turns on a small model, so keeping memory costs little.

Because memory persistence is plain files, independent of any session, it is the right tool for preferences, project facts, and decisions that should outlive a single task. For a stateless run, use `memory=False``memory: false``.memory(false)`.

To move the file store or replace it with custom stores:

(( tab "Python" ))
Use `memory={"dir": ...}` to move the default file store, or `memory={"stores": [...]}` to replace it.
(( /tab "Python" ))

(( tab "TypeScript" ))
Use `memory: { dir }` to move the default file store, or `memory: { stores }` to replace it.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Use `MemoryConfig::builder().dir(...).build()` to move the default file store. To replace it, construct `MemoryConfig` with the `stores` field set.
(( /tab "Rust" ))

See [give long-term memory](/docs/user-guide/harness/configure/memory/index.md) and the Strands Harness SDK’s [memory overview](/docs/user-guide/sdk/memory/overview/index.md).

They are not the same thing

A session persists *one conversation*, replayed only when you resume its id. Memory distills *durable facts* recalled across every conversation. Use a session to continue a specific task; rely on memory to carry knowledge between unrelated runs.

## Backends: what ships, and what doesn’t

Both sessions and memory sit on the Strands Harness SDK’s `Storage` abstraction. Each SDK ships:

-   `LocalFileStorage`: the default, with atomic writes (temp file + rename).
-   `InMemoryStorage`: process memory for tests and short-lived agents.

A custom backend implements `write`, `read`, `delete`, and `list`, so sessions or memory can use any store you operate.

(( tab "Python" ))
`S3Storage` supports production and multi-instance deployments. SQLite and PostgreSQL do not have first-party backends. Community integrations include [`strands-valkey-session-manager`](/docs/integrations/session-managers/strands-valkey-session-manager/index.md) and [`AgentCoreMemorySessionManager`](/docs/integrations/session-managers/agentcore-memory/index.md).
(( /tab "Python" ))

(( tab "TypeScript" ))
`S3Storage` supports production and multi-instance deployments. SQLite, PostgreSQL, Redis, and Valkey do not have first-party backends.
(( /tab "TypeScript" ))

(( tab "Rust" ))
An S3 backend is not included. Supply a custom backend for remote or shared storage.
(( /tab "Rust" ))

## Concurrency, isolation, and deletion

**Concurrency is single-writer.** Session management is designed around one live writer per conversation. The built-in managers take no distributed lock, and the in-process guard cannot see a writer running elsewhere, so overlapping invocations on the same session id overwrite each other’s turns and neither call errors. Session creation is a check followed by a write, not an atomic operation, so two simultaneous cold starts on a new id can both succeed. The later write wins, making this effectively **last-write-wins**. Run one writer per session id; if you fan out, add your own lock or route each id to a single worker.

**Isolation is by namespace and scoped stores.** Each subsystem keeps its data under its own namespace (the context manager’s archive under `context/`, for example) so data never collides, and long-term memory supports a scoped store per tenant rather than one shared store. The session directory is a trusted data store: restrict filesystem permissions to the agent process. In TypeScript, the session directory is created accessible to the owner only; with `@strands-agents/sdk` 1.29.0 or later, so are the files in it, and a session file is refused when it, or a directory between the session directory and it, is a symlink. In Python, they get the default permissions and symlinks inside it are not refused.

**Deletion.** Deleting a session removes its stored objects. Memory is plain files under the memory directory, so removing a tenant’s memory means deleting its directory or store.

(( tab "Python" ))
File-backed deletion removes the session directory. S3-backed deletion removes every object under the session prefix and requires `s3:DeleteObject`.
(( /tab "Python" ))

(( tab "TypeScript" ))
File-backed deletion removes the session directory. S3-backed deletion removes every object under the session prefix and requires `s3:DeleteObject`.
(( /tab "TypeScript" ))

(( tab "Rust" ))
File-backed deletion removes every object under the session storage prefix. A custom backend defines how that prefix is deleted.
(( /tab "Rust" ))

## Where to go next

-   [Persist sessions](/docs/user-guide/harness/configure/sessions/index.md): every session option.
-   [Give long-term memory](/docs/user-guide/harness/configure/memory/index.md): tune, scope, or disable memory.
-   [Manage context and caching](/docs/user-guide/harness/configure/context-and-caching/index.md): the third kind of state: keeping one conversation inside the model’s window.

## Implementation

### Python

- [harness-sdk/harness-py/src/strands_harness/agent.py](https://github.com/strands-agents/harness-sdk/blob/main/harness-py/src/strands_harness/agent.py)

### TypeScript

- [harness-sdk/harness-ts/src/agent.ts](https://github.com/strands-agents/harness-sdk/blob/main/harness-ts/src/agent.ts)

### Rust

- [harness-sdk/harness-rs/strands-harness/src/agent.rs](https://github.com/strands-agents/harness-sdk/blob/main/harness-rs/strands-harness/src/agent.rs)
- [harness-sdk/strands-rs/strands/src/storage/mod.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/storage/mod.rs)
