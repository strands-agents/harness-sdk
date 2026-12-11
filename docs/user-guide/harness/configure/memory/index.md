Long-term memory lets the agent recall durable facts across conversations without you re-supplying them. Strands harness keeps it on by default: it distills facts into markdown files, searches them before each user turn, and folds the top matches into context. Persistence is plain files, independent of any session, so memory survives across sessions and works with sessions off.

## What memory does by default

With memory on, Strands harness runs a memory manager over a file-backed store under `./.agent/memory`. Before each user turn it searches that store and injects the most relevant entries, and the agent also gets a `search_memory` tool for on-demand recall. Extraction, distilling durable facts from the conversation, runs in the background every few turns on a small, credential-aligned model, so keeping memory costs little.

Memory injection runs when the user speaks, not on every tool-result step of a multi-step task; mid-task, the agent recalls on demand through `search_memory`.

## Move the memory files

Configure the memory directory to store the files somewhere other than `./.agent/memory`:

(( tab "Python" ))
```python
from strands_harness import create_harness

agent = create_harness(memory={"dir": "/var/lib/agent/memory"})
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { createHarness } from '@strands-agents/harness'

const agent = await createHarness({ memory: { dir: '/var/lib/agent/memory' } })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands_harness::{
    HarnessAgentOptions, MemoryConfig, create_harness,
};

let memory = MemoryConfig::builder()
    .dir("/var/lib/agent/memory")
    .build();
let _agent = create_harness(
    HarnessAgentOptions::builder().memory(memory).build(),
)
.await?;
```
(( /tab "Rust" ))

## Swap the memory backend

To customize where facts are stored, pass your own memory store (or several). Strands harness still owns the manager, so its policy holds: injection on, `search_memory` on, and no write tool. This is the seam for a non-file backend without giving up the harness defaults. Each example supplies a store through the SDK’s `MemoryStore` interface:

(( tab "Python" ))
```python
from strands_harness import create_harness
from my_stores import PostgresMemoryStore

agent = create_harness(memory={"stores": [PostgresMemoryStore(dsn="postgres://...")]})
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { createHarness } from '@strands-agents/harness'
import { PostgresMemoryStore } from './my-stores'

const agent = await createHarness({ memory: { stores: [new PostgresMemoryStore('postgres://...')] } })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use std::sync::Arc;
use strands::memory::MemoryStore;
use strands::storage::LocalFileStorage;
use strands::vended_memory_stores::file_memory_store::{
    FileMemoryStore, FileMemoryStoreConfig,
};
use strands_harness::{
    HarnessAgentOptions, MemoryConfig, create_harness,
};

let store = FileMemoryStore::new(
    FileMemoryStoreConfig::builder("team")
        .storage(Arc::new(LocalFileStorage::new("./team-memory")))
        .build(),
)?;
let memory = MemoryConfig {
    stores: vec![Arc::new(store) as Arc<dyn MemoryStore>],
    ..MemoryConfig::default()
};
let _agent = create_harness(
    HarnessAgentOptions::builder().memory(memory).build(),
)
.await?;
```
(( /tab "Rust" ))

The `generalist` delegate shares these stores read-only, so it recalls the same memory but never writes throwaway subtask noise into it. To replace the manager wholesale, pass a full SDK memory manager to the `Agent`; it owns its stores, and Strands harness steps aside.

## Turn memory off

Disable the memory option to turn memory off entirely:

(( tab "Python" ))
```python
from strands_harness import create_harness

agent = create_harness(memory=False)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { createHarness } from '@strands-agents/harness'

const agent = await createHarness({ memory: false })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands_harness::{HarnessAgentOptions, create_harness};

let _agent = create_harness(
    HarnessAgentOptions::builder().memory(false).build(),
)
.await?;
```
(( /tab "Rust" ))

## Flush before a short run exits

Extraction is background and turn-triggered, so a short run can end with its latest turns not yet written. The simplest way to persist what is pending is to scope the agent so its shutdown runs whenever the block exits, whether the code returns normally or throws an error:

(( tab "Python" ))
```python
async with create_harness() as agent:
    await agent.invoke_async(task)
# the agent's shutdown runs here as the scope exits, flushing pending memory
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
await using agent = await createHarness()
await agent.invoke(task)
// the agent's shutdown runs here as the scope exits, flushing pending memory
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Use an explicit shutdown boundary, as shown below.
(( /tab "Rust" ))

If you manage the agent’s lifetime yourself, run its shutdown at your shutdown boundary:

(( tab "Python" ))
```python
agent.shutdown()  # or `await agent.shutdown_async()` from async code
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
await agent.shutdown()
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands_harness::{HarnessAgentOptions, create_harness};

let mut agent = create_harness(HarnessAgentOptions::default()).await?;
agent.shutdown().await?;
```
(( /tab "Rust" ))

The [Strands harness CLI](/docs/user-guide/harness/quickstart/index.md#build-an-agent-with-the-cli) already flushes at the process boundary; a library consumer should do the same. For the memory manager and stores, see the Strands Harness SDK’s [long-term memory](/docs/user-guide/sdk/memory/overview/index.md) documentation. For the full option list, see the [configuration reference](/docs/user-guide/harness/reference/configuration/index.md).

## Implementation

### Python

- [harness-sdk/harness-py/src/strands_harness/memory.py](https://github.com/strands-agents/harness-sdk/blob/main/harness-py/src/strands_harness/memory.py)
- [harness-sdk/harness-py/src/strands_harness/agent.py](https://github.com/strands-agents/harness-sdk/blob/main/harness-py/src/strands_harness/agent.py)

### TypeScript

- [harness-sdk/harness-ts/src/memory.ts](https://github.com/strands-agents/harness-sdk/blob/main/harness-ts/src/memory.ts)

### Rust

- [harness-sdk/harness-rs/strands-harness/src/memory.rs](https://github.com/strands-agents/harness-sdk/blob/main/harness-rs/strands-harness/src/memory.rs)
