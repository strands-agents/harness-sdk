Named strategy presets are shorthand for preconfigured `Offload` strategies.

(( tab "Python" ))
The context management strategy API is stable and exported from `strands.context_manager`.

Pass preset names as strings in the `strategies` array.
(( /tab "Python" ))

(( tab "TypeScript" ))
The strategy API is stable. Pass preset names as strings in the `strategies` array.
(( /tab "TypeScript" ))

(( tab "Rust" ))
As part of the Rust SDK developer preview, pass `StrategyPresetName` variants in the `strategies` array.
(( /tab "Rust" ))

Preset expansions are internal defaults and may change between releases as tuning improves. The preset *name* is the stable contract. Use raw `Offload.*` strategies when you need a pinned configuration.

## Available presets

(( tab "Python" ))
| Preset | Name | Description |
| --- | --- | --- |
| Proactive summarization | `"proactive_summarization"` | Summarizes the oldest 30% of messages when the context window reaches 70% capacity. |
| Large tool offloading | `"large_tool_offloading"` | Truncates individual tool results over 2,500 tokens to a 1,000-token preview, eagerly on message arrival. |
| Overflow protection | `"overflow_protection"` | Truncates the oldest messages when the context window is full, keeping the 4 most recent. |
| Stale tool cleanup | `"stale_tool_cleanup"` | Drops tool results more than 5 messages old. |
(( /tab "Python" ))

(( tab "TypeScript" ))
| Preset | Name | Description |
| --- | --- | --- |
| Proactive summarization | `"proactiveSummarization"` | Summarizes the oldest 30% of messages when the context window reaches 70% capacity. |
| Large tool offloading | `"largeToolOffloading"` | Truncates individual tool results over 2,500 tokens to a 1,000-token preview, eagerly on message arrival. |
| Overflow protection | `"overflowProtection"` | Drops the oldest messages when the context window is full, keeping the 4 most recent. |
| Stale tool cleanup | `"staleToolCleanup"` | Drops tool results more than 5 messages old. |
| Deferred tool loading | `"deferredToolLoading"` | Defers tool schemas. |
(( /tab "TypeScript" ))

(( tab "Rust" ))
-   **Proactive summarization**: `StrategyPresetName::ProactiveSummarization` summarizes the oldest 30% of messages at 70% utilization.
-   **Large tool offloading**: `StrategyPresetName::LargeToolOffloading` truncates tool results over 2,500 tokens.
-   **Overflow protection**: `StrategyPresetName::OverflowProtection` drops the oldest messages at full utilization.
-   **Stale tool cleanup**: `StrategyPresetName::StaleToolCleanup` drops tool results outside the newest five.
-   **Deferred tool loading**: `StrategyPresetName::DeferredToolLoading` defers tool schemas until the model loads them.
(( /tab "Rust" ))

On Claude models that preserve thinking, large tool offloading keeps thinking blocks valid, and so does proactive summarization when it runs server-side. Overflow protection and stale tool cleanup drop them. See [Models that preserve thinking](/docs/user-guide/sdk/context-management/custom-strategies/index.md#models-that-preserve-thinking).

## Using presets

Pass preset names in the `strategies``strategies``ContextManagerConfig::strategies` array:

(( tab "Python" ))
```python
from strands import Agent

agent = Agent(
    context_manager={
        "strategies": [
            "proactive_summarization",
            "large_tool_offloading",
        ],
    },
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'

const agent = new Agent({
  contextManager: {
    strategies: ['proactiveSummarization', 'largeToolOffloading'],
  },
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::Agent;
use strands::context_manager::{
    ContextManagerConfig, ContextManagerStrategy, StrategyPresetName,
};

fn agent() -> strands::Result<Agent> {
    let config = ContextManagerConfig {
        strategies: Some(vec![
            StrategyPresetName::ProactiveSummarization.into(),
            StrategyPresetName::LargeToolOffloading.into(),
        ]),
        ..ContextManagerConfig::default()
    };
    Agent::builder()
        .context_manager(ContextManagerStrategy::Config(config))
        .build()
}
```
(( /tab "Rust" ))

## Mixing presets and custom strategies

Combine named presets with raw `Offload` strategies in the same array. Order matters: strategies run as a pipeline, and each sees the output of the previous.

(( tab "Python" ))
```python
from strands import Agent
from strands.context_manager import Offload

agent = Agent(
    context_manager={
        "strategies": [
            "large_tool_offloading",
            Offload.summarize("*").when(
                context_utilization=0.9,
                preserve_recent=2,
            ),
        ],
    },
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'
import { Offload } from '@strands-agents/sdk/context-manager'

const agent = new Agent({
  contextManager: {
    strategies: [
      'largeToolOffloading',
      Offload.summarize('*').when({
        contextUtilization: '90%',
        preserveRecent: 2,
      }),
    ],
  },
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::Agent;
use strands::context_manager::{
    ContextManagerConfig, ContextManagerStrategy, Offload, OffloadConditions,
    OffloadTarget, StrategyPresetName, SummarizeConfig,
};

fn agent() -> strands::Result<Agent> {
    let summarize = Offload::summarize(
        OffloadTarget::All,
        SummarizeConfig::default(),
    )?
    .when(OffloadConditions {
        context_utilization: Some("90%".into()),
        preserve_recent: Some(2.into()),
        ..OffloadConditions::default()
    })?;
    let config = ContextManagerConfig {
        strategies: Some(vec![
            StrategyPresetName::LargeToolOffloading.into(),
            summarize.into(),
        ]),
        ..ContextManagerConfig::default()
    };
    Agent::builder()
        .context_manager(ContextManagerStrategy::Config(config))
        .build()
}
```
(( /tab "Rust" ))

The preset handles large tool results eagerly, and the custom summarization strategy compresses remaining content at 90% utilization.

## Related pages

- [Built-in Modes](/docs/user-guide/sdk/context-management/built-in-modes/index.md) (2 shared tags)
- [Context Estimation](/docs/user-guide/sdk/context-management/context-estimation/index.md) (2 shared tags)
- [Context management](/docs/user-guide/sdk/context-management/index.md) (2 shared tags)
- [Custom Strategies](/docs/user-guide/sdk/context-management/custom-strategies/index.md) (2 shared tags)
- [Context Offloader](/docs/user-guide/sdk/plugins/context-offloader/index.md) (2 shared tags)
- [Conversation Management](/docs/user-guide/sdk/agents/conversation-management/index.md) (2 shared tags)
- [Context Injector](/docs/user-guide/sdk/plugins/context-injector/index.md) (1 shared tag)
- [GenAI Prices Estimator](/docs/user-guide/sdk/plugins/genai-prices-estimator/index.md) (1 shared tag)
- [Objectives, constraints, and budget](/docs/user-guide/evals-sdk/optimization/objectives/index.md) (1 shared tag)
- [Todos](/docs/user-guide/sdk/plugins/todos/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/_context_manager/presets.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/presets.py)

### TypeScript

- [harness-sdk/strands-ts/src/context-manager/presets.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/context-manager/presets.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/context_manager/presets.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/context_manager/presets.rs)
