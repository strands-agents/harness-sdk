The `environment` integration is a plugin rather than a tool. It shapes how the agent works without being something the model calls like `shell` or `read`, and it is on by default. Task tracking comes from the SDK’s `Todos` plugin.

## todos

(( tab "Python" ))
The harness `todos` built-in is deprecated and will be removed in a later harness minor. Construct the SDK plugin and pass it in `plugins`. It is the same plugin, so moving changes how you attach it, not how the agent behaves. Naming `todos` in the harness built-ins still works during the deprecation window and emits a warning.
(( /tab "Python" ))

(( tab "TypeScript" ))
The harness `todos` built-in is deprecated and will be removed in a later harness minor. Construct the SDK plugin and pass it in `plugins`. It is the same plugin, so moving changes how you attach it, not how the agent behaves. Naming `todos` in the harness built-ins still works during the deprecation window and emits a warning.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Task tracking is available through the SDK plugin. Pass it in `plugins`.
(( /tab "Rust" ))

[Todos](/docs/user-guide/sdk/plugins/todos/index.md) documents what the plugin does and how to configure it. [Issue #5279](https://github.com/strands-agents/harness-sdk/issues/5279) tracks the move from the harness.

(( tab "Python" ))
```python
from strands import Agent
from strands.vended_plugins.todos import Todos

agent = Agent(plugins=[Todos()])
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'
import { Todos } from '@strands-agents/sdk/vended-plugins/todos'

const agent = new Agent({ plugins: [new Todos()] })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::Agent;
use strands::vended_plugins::todos::Todos;

let _agent = Agent::builder().plugins([Todos::default()]).build()?;
```
(( /tab "Rust" ))

(( tab "Python" ))
Drop `todos` from the harness built-ins when you add the SDK plugin. Keeping both registers `todo_write` twice and creates a name conflict.
(( /tab "Python" ))

(( tab "TypeScript" ))
Drop `todos` from the harness built-ins when you add the SDK plugin. Keeping both registers `todo_write` twice and creates a name conflict.
(( /tab "TypeScript" ))

(( tab "Rust" ))
The harness has no `todos` built-in, so the SDK plugin has no duplicate to remove.
(( /tab "Rust" ))

## environment

The `environment` plugin injects a small block of working-environment context before each user turn:

-   The platform and the current date.
-   The working directory.
-   The project’s `AGENTS.md`, included in full up to a cap (about 16 KB); a longer file is truncated with a marker, and the agent can read the rest on demand.
-   Links (not contents) to other `AGENTS.md` and `README.md` files found a couple of levels down, so the block stays small and the agent reads them only as needed.

Everything is read through the agent’s [sandbox](/docs/user-guide/sdk/sandbox/index.md), so the platform, directory, and files describe where the agent actually runs. The date is injected each turn (rather than baked into the system prompt) precisely so it does not change the cached prompt prefix; the rest is discovered once and reused.

## Disable environment context

The built-in-plugins option defaults to `environment`. Pass an empty list to turn it off:

(( tab "Python" ))
```python
from strands_harness import create_harness

agent = create_harness(builtin_plugins=[])
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { createHarness } from '@strands-agents/harness'

const agent = await createHarness({ builtinPlugins: [] })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands_harness::{HarnessAgentOptions, create_harness};

let _agent = create_harness(
    HarnessAgentOptions::builder()
        .builtin_plugins([])
        .build(),
)
.await?;
```
(( /tab "Rust" ))

For the plugin system these build on, see the Strands Harness SDK’s [plugins](/docs/user-guide/sdk/plugins/index.md) documentation.

## Implementation

### Python

- [harness-sdk/harness-py/src/strands_harness/plugins/todos.py](https://github.com/strands-agents/harness-sdk/blob/main/harness-py/src/strands_harness/plugins/todos.py)
- [harness-sdk/harness-py/src/strands_harness/plugins/environment.py](https://github.com/strands-agents/harness-sdk/blob/main/harness-py/src/strands_harness/plugins/environment.py)

### TypeScript

- [harness-sdk/harness-ts/src/plugins/todos.ts](https://github.com/strands-agents/harness-sdk/blob/main/harness-ts/src/plugins/todos.ts)

### Rust

- [harness-sdk/harness-rs/strands-harness/src/plugins/environment.rs](https://github.com/strands-agents/harness-sdk/blob/main/harness-rs/strands-harness/src/plugins/environment.rs)
