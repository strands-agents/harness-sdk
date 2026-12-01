The `ContextInjector` plugin folds real-time text into the latest user message before a model call. It stores the text as an injected block in the conversation, while model adapters limit how that block is replayed. Use it for the current time, a sandbox descriptor, environment facts, or a retrieval lookup.

## How It Works

A `ContextInjector` has two parts. The callback function decides **what** text to fold into the next model call’s input. The trigger decides **when** the callback is called. The injected block stays attached to the user message. Models with temporary-message support receive it as a system message scoped until the next user message. Other models receive injected blocks from only the latest user message as text.

This is the same injection mechanism that powers [memory context injection](/docs/user-guide/sdk/memory/managing-memory/index.md#context-injection). `ContextInjector` is the generic surface for any consumer.

## Getting Started

Pass a `ContextInjector` to your agent’s `plugins` list with a callback that renders the text to inject. By default it injects only on a fresh user turn, the common case for chat agents:

(( tab "Python" ))
```python
from datetime import datetime, timezone

from strands import Agent
from strands.vended_plugins.context_injector import ContextInjector

agent = Agent(
    plugins=[
        ContextInjector(lambda context: f"<now>{datetime.now(timezone.utc).isoformat()}</now>"),
    ],
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'
import { ContextInjector } from '@strands-agents/sdk/vended-plugins/context-injector'

const agent = new Agent({
  plugins: [
    new ContextInjector({
      renderContent: async () => `<now>${new Date().toISOString()}</now>`,
    }),
  ],
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```bash
cargo add jiff
```

```rust
use strands::vended_plugins::context_injector::{
    ContextInjector,
    ContextInjectorConfig,
};
use strands::Agent;

fn agent() -> strands::Result<Agent> {
    let injector = ContextInjector::new(ContextInjectorConfig::new(
        |_context| async {
            Ok(Some(format!("<now>{}</now>", jiff::Timestamp::now())))
        },
    ));
    Agent::builder()
        .plugins([injector])
        .printer(false)
        .build()
}
```
(( /tab "Rust" ))

## When to Inject

The trigger controls when the callback runs:

-   `'userTurn'``'userTurn'``InjectionTrigger::UserTurn` (the default) injects only when the latest message is a fresh user ask, a user message carrying no tool result. This is the common case for chat agents.
-   `'everyTurn'``'everyTurn'``InjectionTrigger::EveryTurn` injects before every model call, including mid-task tool-result turns. Use it for autonomous agents that should consult the injected context at each step.

(( tab "Python" ))
```python
from datetime import datetime, timezone

from strands.vended_plugins.context_injector import ContextInjector

clock = ContextInjector(
    lambda context: f"<now>{datetime.now(timezone.utc).isoformat()}</now>",
    name="clock",
    trigger="everyTurn",  # inject before every model call, not just fresh user asks
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { ContextInjector } from '@strands-agents/sdk/vended-plugins/context-injector'

const clock = new ContextInjector({
  name: 'clock',
  trigger: 'everyTurn', // inject before every model call, not just fresh user asks
  renderContent: async () => `<now>${new Date().toISOString()}</now>`,
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::vended_plugins::context_injector::{
    ContextInjector,
    ContextInjectorConfig,
    InjectionTrigger,
};

fn clock() -> ContextInjector {
    let config = ContextInjectorConfig::new(|_context| async {
        Ok(Some(format!("<now>{}</now>", jiff::Timestamp::now())))
    })
    .with_name("clock")
    .with_trigger(InjectionTrigger::EveryTurn);
    ContextInjector::new(config)
}
```
(( /tab "Rust" ))

For finer control, pass a predicate: a function that receives the injection context and returns whether to inject this call. The context carries the current messages, durable state shared across calls via `context.state``context.appState``context.app_state`, and the agent. A predicate that fails is ignored, so the model call proceeds:

(( tab "Python" ))
```python
from strands.vended_plugins.context_injector import ContextInjector

injector = ContextInjector(
    lambda context: f"<context>{len(context.messages)} turns so far</context>",
    # Inject only when a tool stashed a flag in agent state last turn.
    trigger=lambda context: context.state.get("recall_enabled") is True,
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { ContextInjector } from '@strands-agents/sdk/vended-plugins/context-injector'
import type { InjectionContext } from '@strands-agents/sdk/vended-plugins/context-injector'

const injector = new ContextInjector({
  // Inject only when a tool stashed a flag in app state last turn.
  trigger: ({ appState }: InjectionContext) => appState.get('recallEnabled') === true,
  renderContent: async ({ messages }) =>
    `<context>${messages.length} turns so far</context>`,
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::vended_plugins::context_injector::{
    ContextInjector,
    ContextInjectorConfig,
    InjectionTrigger,
};

fn injector() -> ContextInjector {
    let trigger = InjectionTrigger::predicate(|context| {
        Ok(context
            .app_state
            .get::<bool>("recall_enabled")?
            .unwrap_or(false))
    });
    let config = ContextInjectorConfig::new(|context| async move {
        Ok(Some(format!(
            "<context>{} turns so far</context>",
            context.messages.len()
        )))
    })
    .with_trigger(trigger);
    ContextInjector::new(config)
}
```
(( /tab "Rust" ))

## Configuration

| Field | Purpose |
| --- | --- |
| `render_content``renderContent``render_content` | Returns the text to inject for this call, or `None / empty string``undefined / empty string``None / blank string` to skip. Required, and the only positional argument. |
| `trigger` | User turn (default), every turn, or a predicate over the injection context. |
| `name` | Plugin name for logging and duplicate detection. Defaults to `'strands:context-injector'`. Set a distinct name when registering more than one. |

Injected text reaches the model verbatim

The rendered text is a prompt-injection surface. If it interpolates attacker-influenced data, escape it before returning. If the callback fails, injection is skipped and the model call proceeds.

## Related

-   [Memory](/docs/user-guide/sdk/memory/managing-memory/index.md#context-injection) builds on this engine to inject retrieved knowledge before a model call.

## Related pages

- [GenAI Prices Estimator](/docs/user-guide/sdk/plugins/genai-prices-estimator/index.md) (1 shared tag)
- [Objectives, constraints, and budget](/docs/user-guide/evals-sdk/optimization/objectives/index.md) (1 shared tag)
- [Todos](/docs/user-guide/sdk/plugins/todos/index.md) (1 shared tag)
- [Built-in Modes](/docs/user-guide/sdk/context-management/built-in-modes/index.md) (1 shared tag)
- [Context Estimation](/docs/user-guide/sdk/context-management/context-estimation/index.md) (1 shared tag)
- [Context management](/docs/user-guide/sdk/context-management/index.md) (1 shared tag)
- [Custom Strategies](/docs/user-guide/sdk/context-management/custom-strategies/index.md) (1 shared tag)
- [Strategy Presets](/docs/user-guide/sdk/context-management/presets/index.md) (1 shared tag)
- [Declaring what can change](/docs/user-guide/evals-sdk/optimization/tunables/index.md) (1 shared tag)
- [Skills](/docs/user-guide/sdk/plugins/skills/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/vended_plugins/context_injector/plugin.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/vended_plugins/context_injector/plugin.py)

### TypeScript

- [harness-sdk/strands-ts/src/vended-plugins/context-injector/plugin.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/vended-plugins/context-injector/plugin.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/vended_plugins/context_injector/mod.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/vended_plugins/context_injector/mod.rs)
