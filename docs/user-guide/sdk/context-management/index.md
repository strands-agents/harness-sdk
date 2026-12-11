(( tab "Python" ))
The context management strategy API is stable and exported from `strands.context_manager`.
(( /tab "Python" ))

(( tab "TypeScript" ))
The context management strategy API is stable.
(( /tab "TypeScript" ))

(( tab "Rust" ))
The context management strategy API is part of the SDK’s developer preview.
(( /tab "Rust" ))

As conversations grow, your agent’s context window fills with messages, tool results, and system prompts. Without management, this leads to token limit errors, degraded performance, and loss of relevant information.

The SDK ships context management that works out of the box. Pick a mode and the SDK wires up an ordered strategy pipeline with tuned defaults.

The older context-management options still work, but their status differs by SDK:

(( tab "Python" ))
[Conversation managers](/docs/user-guide/sdk/agents/conversation-management/index.md) and [ContextOffloader](/docs/user-guide/sdk/plugins/context-offloader/index.md) are deprecated and are removed in v2.0.0.
(( /tab "Python" ))

(( tab "TypeScript" ))
[Conversation managers](/docs/user-guide/sdk/agents/conversation-management/index.md) and [ContextOffloader](/docs/user-guide/sdk/plugins/context-offloader/index.md) are deprecated and are removed in v2.0.0.
(( /tab "TypeScript" ))

(( tab "Rust" ))
You can continue using [conversation managers](/docs/user-guide/sdk/agents/conversation-management/index.md).
(( /tab "Rust" ))

See [Migrating to the strategy API](#migrating-to-the-strategy-api) for the mapping from each existing option.

## Quickstart

Pass `context_manager="auto"``contextManager: "auto"``.context_manager(ContextManagerStrategy::Auto)` and the SDK manages context in the background:

(( tab "Python" ))
```python
from strands import Agent

agent = Agent(context_manager="auto")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'

const agent = new Agent({
  contextManager: 'auto',
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::Agent;
use strands::context_manager::ContextManagerStrategy;

fn agent() -> strands::Result<Agent> {
    Agent::builder()
        .context_manager(ContextManagerStrategy::Auto)
        .build()
}
```
(( /tab "Rust" ))

## How it works

The `context_manager``contextManager``context_manager` parameter is a first-class agent parameter, not a plugin. It creates a `ContextManager` that owns all context reduction for the agent.

The ContextManager runs strategies as an ordered pipeline. Each strategy sees the output of the previous one. The SDK always appends an emergency truncation strategy as the final step, which only fires when the window is still overflowing after all other strategies have run.

An archive stores all message content on arrival as JSON, before any strategy acts. Truncated or summarized content is preserved and retrievable on demand through the `retrieve_context` tool, registered by default.

When `context_manager``contextManager``context_manager` is set, any co-provided `conversation_manager``conversationManager``conversation_manager` is ignored. The ContextManager owns overflow recovery and proactive compression internally.

## Choosing a mode

| Mode | Behavior |
| --- | --- |
| Automatic | Background compression with tuned defaults. No model involvement. |
| Agentic | Model-driven context management. Experimental. |
| Custom config | Full control over the strategy pipeline, targets, and conditions. |
| Disabled | No context management. Overflow errors propagate directly. |

See [Built-in Modes](/docs/user-guide/sdk/context-management/built-in-modes/index.md) for automatic, agentic, and disabled configuration in each language. See [Custom Strategies](/docs/user-guide/sdk/context-management/custom-strategies/index.md) to build your own pipeline. See [Strategy Presets](/docs/user-guide/sdk/context-management/presets/index.md) for named shorthand configurations.

## Storage backends

The `ContextManager` uses in-memory archive storage by default. Content does not persist across process restarts. Provide a durable storage backend when the archive needs to survive restarts:

(( tab "Python" ))
```python
from strands.storage import LocalFileStorage, S3Storage

# Local filesystem
archive_local = {"storage": LocalFileStorage("./artifacts/")}

# S3, using ambient AWS credentials
archive_s3 = {"storage": S3Storage("my-bucket", prefix="agent-archive/")}
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { LocalFileStorage, S3Storage } from '@strands-agents/sdk/storage'

// Local filesystem
const archiveLocal = { storage: new LocalFileStorage('./artifacts/') }

// S3, using ambient AWS credentials
const archiveS3 = { storage: new S3Storage('my-bucket', { prefix: 'agent-archive/' }) }
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use std::sync::Arc;

use strands::Agent;
use strands::context_manager::{
    ArchiveConfig,
    ContextManagerConfig,
    ContextManagerStrategy,
};
use strands::storage::LocalFileStorage;

fn agent() -> strands::Result<Agent> {
    let archive = ArchiveConfig::builder()
        .storage(Arc::new(LocalFileStorage::new("./artifacts")))
        .build();
    let context_manager = ContextManagerConfig::builder()
        .archive(archive)
        .build();
    Agent::builder()
        .context_manager(ContextManagerStrategy::Config(
            context_manager,
        ))
        .build()
}
```

The SDK currently provides in-memory and local-file storage.
(( /tab "Rust" ))

Pass one of these `archive``archive``storage` values in your context manager configuration. See [Storage](/docs/user-guide/sdk/storage/index.md) for the full storage backend reference.

## Limitations

**Stateful models.** Stateful models manage conversation state server-side. Setting `context_manager``contextManager``context_manager` with a stateful model raises an error.

## Migrating to the strategy API

(( tab "Python" ))
Conversation managers, the `conversation_manager` parameter, and `ContextOffloader` are deprecated and are removed in v2.0.0. Migrate to `context_manager` before then. Constructing a conversation manager raises no warning, but passing one to `conversation_manager` raises a `DeprecationWarning`.
(( /tab "Python" ))

(( tab "TypeScript" ))
Conversation managers, the `conversationManager` parameter, and `ContextOffloader` are deprecated and are removed in v2.0.0. Migrate to `contextManager` before then. Passing a conversation manager to `conversationManager`, or constructing a `ContextOffloader`, logs a warning once per process.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Conversation managers remain supported. Migrating to `context_manager` is optional.
(( /tab "Rust" ))

Use the matching migration path as a starting point:

(( tab "Python" ))
| Before | After |
| --- | --- |
| `SummarizingConversationManager(...)` | `Offload.summarize("*").when(context_utilization=0.85, preserve_recent=4)` |
| `ContextOffloader(max_result_tokens=2500, preview_tokens=500)` | `Offload.truncate("tool_results", {"preview_tokens": 500}).when(block_threshold=2500)` |
| `SlidingWindowConversationManager(...)` | No exact equivalent. Use `Offload.drop` or `Offload.truncate` with utilization and preservation conditions. |
| `NullConversationManager()` | `context_manager=False` |
| `context_manager="auto"` | Unchanged |
(( /tab "Python" ))

(( tab "TypeScript" ))
| Before | After |
| --- | --- |
| `new SummarizingConversationManager(...)` | `Offload.summarize("*").when({ contextUtilization: "85%", preserveRecent: 4 })` |
| `new ContextOffloader({ maxResultTokens: 2500, previewTokens: 500 })` | `Offload.truncate("toolResults", { previewTokens: 500 }).when({ blockThreshold: 2500 })` |
| `new SlidingWindowConversationManager(...)` | No exact equivalent. Use `Offload.drop` or `Offload.truncate` with utilization and preservation conditions. |
| `new NullConversationManager()` | `contextManager: false` |
| `contextManager: "auto"` | Unchanged |
(( /tab "TypeScript" ))

(( tab "Rust" ))
| Before | After |
| --- | --- |
| `SummarizingConversationManager::new(...)` | `Offload::summarize(OffloadTarget::All, ...)` |
| `SlidingWindowConversationManager::new(...)` | No exact equivalent. Use `Offload::drop` or `Offload::truncate`. |
| `ContextManagerStrategy::Auto` | Unchanged |
(( /tab "Rust" ))

Review the strategy conditions and preservation settings for your workload because the strategy API does not map one-to-one to every existing option.

### Migrating a session that already has data

Switching context management on does not rewrite anything already on disk, and sessions you have not switched over keep working. Cut over at a session boundary, because some saved state does not carry across the switch.

**Offloaded content.** `ContextOffloader` scopes its storage under `offloader`, while the context manager reads its archive from a per-session namespace with different keys. A session resumed after the switch keeps previews whose references the archive cannot resolve, so the agent can no longer retrieve the original content. Start a new session rather than resuming one that holds offloaded results.

**Saved conversation-manager state.**

(( tab "Python" ))
Setting `context_manager` replaces the conversation manager with a no-op one. A saved session records which class wrote its conversation-manager state, so resuming a session saved under a sliding-window or summarizing manager raises:

```text
ValueError: Invalid conversation manager state.
```

Session snapshots always capture that field, so there is no supported way to strip it from a saved session. Let those sessions finish under their current configuration and use a new session ID once you switch.
(( /tab "Python" ))

(( tab "TypeScript" ))
Conversation managers hold no state in the session, so switching to `contextManager` does not invalidate a saved session.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Conversation managers hold no state in the session, so switching to `context_manager` does not invalidate a saved session.
(( /tab "Rust" ))

### Migrating from the experimental module

(( tab "Python" ))
The Python API moved out of `strands.experimental`, and the stash was renamed to the archive.

| Before | After |
| --- | --- |
| `from strands.experimental.context_manager import …` | `from strands.context_manager import …` |
| `StashConfig` | `ArchiveConfig` |
| `{"stash": …}` | `{"archive": …}` |
| `ContextManager(stash=…)` | `ContextManager(archive=…)` |
| `context_manager.stash` | `context_manager.archive` |
| `context_manager.stash_is_durable` | `context_manager.archive_is_durable` |
| `ContextState.stash` | `ContextState.archive` |

The old names still work this release, deprecated, and are removed in the next minor. `context_manager="auto"` and `context_manager="agentic"` are unchanged.

A custom strategy whose `init` takes `**kwargs` is the exception: it now receives the archive under `archive` only, so rename `kwargs["stash"]` there first. Declaring `init(self, agent, archive=None)` keeps it explicit.

Sessions saved before the rename still resume, and keep resuming after the deprecated names are gone.
(( /tab "Python" ))

(( tab "TypeScript" ))
The API moved out of `@strands-agents/sdk/experimental`, and the stash was renamed to the archive.

| Before | After |
| --- | --- |
| `from '@strands-agents/sdk/experimental'` | `from '@strands-agents/sdk/context-manager'` |
| `from '@strands-agents/sdk'` (`Offload`, `OffloadTarget`, …) | `from '@strands-agents/sdk/context-manager'` |
| `StashConfig` | `ArchiveConfig` |
| `{ stash: … }` | `{ archive: … }` |
| `contextManager.stash` | `contextManager.archive` |
| `contextManager.stashIsDurable` | `contextManager.archiveIsDurable` |
| `ContextState.stash` | `ContextState.archive` |

The old names still work this release, deprecated, and are removed in the next minor. Root-package imports are the exception — they are gone now, so move those first. `contextManager: "auto"` and `contextManager: "agentic"` are unchanged.

Sessions saved before the rename still resume, and keep resuming after the deprecated names are gone.
(( /tab "TypeScript" ))

(( tab "Rust" ))
No import migration is required. The strategy API is exported from `strands::context_manager`.
(( /tab "Rust" ))

## Related pages

- [Built-in Modes](/docs/user-guide/sdk/context-management/built-in-modes/index.md) (2 shared tags)
- [Context Estimation](/docs/user-guide/sdk/context-management/context-estimation/index.md) (2 shared tags)
- [Custom Strategies](/docs/user-guide/sdk/context-management/custom-strategies/index.md) (2 shared tags)
- [Strategy Presets](/docs/user-guide/sdk/context-management/presets/index.md) (2 shared tags)
- [Context Offloader](/docs/user-guide/sdk/plugins/context-offloader/index.md) (2 shared tags)
- [Conversation Management](/docs/user-guide/sdk/agents/conversation-management/index.md) (2 shared tags)
- [Context Injector](/docs/user-guide/sdk/plugins/context-injector/index.md) (1 shared tag)
- [GenAI Prices Estimator](/docs/user-guide/sdk/plugins/genai-prices-estimator/index.md) (1 shared tag)
- [Objectives, constraints, and budget](/docs/user-guide/evals-sdk/optimization/objectives/index.md) (1 shared tag)
- [Todos](/docs/user-guide/sdk/plugins/todos/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/_context_manager/context_manager.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/context_manager.py)

### TypeScript

- [harness-sdk/strands-ts/src/context-manager/context-manager.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/context-manager/context-manager.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/context_manager/context_manager.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/context_manager/context_manager.rs)
