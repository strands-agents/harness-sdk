(( tab "Python" ))
The context management strategy API is stable and exported from `strands.context_manager`.
(( /tab "Python" ))

(( tab "TypeScript" ))
The `ContextManager` strategy API is stable.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Context management types are available from `strands::context_manager` as part of the Rust SDK developer preview.
(( /tab "Rust" ))

When the [built-in modes](/docs/user-guide/sdk/context-management/built-in-modes/index.md) don’t fit, build a custom strategy pipeline. Define which content to reduce, how to reduce it, and when each strategy fires.

## Strategy pipeline

Strategies run as an ordered pipeline. Each strategy sees the output of the previous one, so order determines priority. If two strategies target the same content, the first one to shrink it below the next strategy’s threshold wins.

The SDK always appends an emergency truncation strategy as the final step. It only fires when the context window is still overflowing after all user strategies have run.

(( tab "Python" ))
```python
from strands import Agent
from strands.context_manager import Offload

agent = Agent(
    context_manager={
        "strategies": [
            Offload.truncate("tool_results").when(
                block_threshold=2000,
            ),
            Offload.summarize("*").when(
                context_utilization=0.8,
                preserve_recent=4,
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
      Offload.truncate('toolResults').when({
        blockThreshold: 2000,
      }),
      Offload.summarize('*').when({
        contextUtilization: '80%',
        preserveRecent: 4,
      }),
    ],
  },
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::context_manager::{
    ContextManagerConfig,
    ContextManagerStrategy,
    Offload,
    OffloadConditions,
    OffloadTarget,
    SummarizeConfig,
    TruncateConfig,
};
use strands::Agent;

fn main() -> strands::Result<()> {
    let truncate = Offload::truncate(
        OffloadTarget::ToolResults,
        TruncateConfig::default(),
    )?
    .when(OffloadConditions {
        block_threshold: Some(2000.into()),
        ..OffloadConditions::default()
    })?;
    let summarize = Offload::summarize(
        OffloadTarget::All,
        SummarizeConfig::default(),
    )?
    .when(OffloadConditions {
        context_utilization: Some("80%".into()),
        preserve_recent: Some(4.into()),
        ..OffloadConditions::default()
    })?;
    let config = ContextManagerConfig {
        strategies: Some(vec![truncate.into(), summarize.into()]),
        ..ContextManagerConfig::default()
    };
    let agent = Agent::builder()
        .context_manager(ContextManagerStrategy::Config(config))
        .build()?;
    let _ = agent;
    Ok(())
}
```
(( /tab "Rust" ))

Note

Each SDK accepts a config object with a `strategies``strategies``strategies` key. The SDK constructs the `ContextManager` internally.

## Offload builder

The `Offload` namespace exposes three methods. Each returns a strategy builder that can be chained with `.when()``.when()``.when()` to add conditions.

### Truncate

Replaces oversized content with a head/tail preview. The original content is stored in the archive for later retrieval.

(( tab "Python" ))
```python
from strands.context_manager import Offload

Offload.truncate(
    "tool_results",
    {"preview_tokens": 750},
).when(block_threshold=1500)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Offload } from '@strands-agents/sdk/context-manager'

Offload.truncate('toolResults', {
  previewTokens: 750,
}).when({ blockThreshold: 1500 })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::context_manager::{
    Offload,
    OffloadConditions,
    OffloadTarget,
    TruncateConfig,
};

fn main() -> strands::Result<()> {
    let strategy = Offload::truncate(
        OffloadTarget::ToolResults,
        TruncateConfig {
            preview_tokens: Some(750.0),
            ..TruncateConfig::default()
        },
    )?
    .when(OffloadConditions {
        block_threshold: Some(1500.into()),
        ..OffloadConditions::default()
    })?;
    let _ = strategy;
    Ok(())
}
```
(( /tab "Rust" ))

**Truncate configuration:**

(( tab "Python" ))
| Parameter | Key | Default |
| --- | --- | --- |
| Preview size | `preview_tokens` | 1,000 |
| Preview mode | `preview` | `"head_tail"` |
(( /tab "Python" ))

(( tab "TypeScript" ))
| Parameter | Key | Default |
| --- | --- | --- |
| Preview size | `previewTokens` | 1,000 |
| Preview mode | `preview` | `"headTail"` |
(( /tab "TypeScript" ))

(( tab "Rust" ))
| Parameter | Key | Default |
| --- | --- | --- |
| Preview size | `preview_tokens` | 1,000 |
| Preview mode | `preview` | `PreviewMode::HeadTail` |
(( /tab "Rust" ))

Preview modes: `"head"``"head"``PreviewMode::Head`, `"tail"``"tail"``PreviewMode::Tail`, and `"head_tail"``"headTail"``PreviewMode::HeadTail`.

### Summarize

Replaces content with an LLM-generated summary. Uses the agent’s own model by default.

Note

On models that preserve thinking, some summaries drop thinking blocks. See [Models that preserve thinking](#models-that-preserve-thinking) for which ones keep them, including [server-side summarization](/docs/user-guide/sdk/model-providers/anthropic/index.md#server-side-summarization).

(( tab "Python" ))
```python
from strands.context_manager import Offload

Offload.summarize("*").when(
    context_utilization=0.85,
    preserve_recent=4,
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Offload } from '@strands-agents/sdk/context-manager'

Offload.summarize('*').when({
  contextUtilization: '85%',
  preserveRecent: 4,
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::context_manager::{
    Offload,
    OffloadConditions,
    OffloadTarget,
    SummarizeConfig,
};

fn main() -> strands::Result<()> {
    let strategy = Offload::summarize(
        OffloadTarget::All,
        SummarizeConfig::default(),
    )?
    .when(OffloadConditions {
        context_utilization: Some("85%".into()),
        preserve_recent: Some(4.into()),
        ..OffloadConditions::default()
    })?;
    let _ = strategy;
    Ok(())
}
```
(( /tab "Rust" ))

**Summarize configuration:**

(( tab "Python" ))
| Parameter | Key | Default |
| --- | --- | --- |
| Model | `model` | `agent.model` |
| Summarization instructions | `system_prompt` | Built-in |

A batched summary keeps the user message that opened the current turn, even when the messages it replaces surround that message. How it builds the summary request depends on which messages it replaces:

-   **One unbroken stretch** that starts right after the first message, or right after the message that opened the current turn: the request is the conversation as the agent sent it, up to the last message replaced, with the agent’s system prompt and tools, followed by the summarization instructions. When the summary runs on the agent’s model, it can reuse the agent’s prompt cache.
-   **Anything else**, such as a stretch broken by a pinned message or by one under the `threshold`: the request holds only the first message and the messages it replaces.

Custom instructions replace the default guidance, but the client-side request always tells the model not to act on the conversation or call tools.
(( /tab "Python" ))

(( tab "TypeScript" ))
| Parameter | Key | Default |
| --- | --- | --- |
| Model | `model` | `agent.model` |
| Summarization instructions | `systemPrompt` | Built-in |

A batched summary keeps the user message that opened the current turn, even when the messages it replaces surround that message. How it builds the summary request depends on which messages it replaces:

-   **One unbroken stretch** that starts right after the first message, or right after the message that opened the current turn: the request is the conversation as the agent sent it, up to the last message replaced, with the agent’s system prompt and tools, followed by the summarization instructions. When the summary runs on the agent’s model, it can reuse the agent’s prompt cache.
-   **Anything else**, such as a stretch broken by a pinned message or by one under the `threshold`: the request holds only the first message and the messages it replaces.

Custom instructions replace the default guidance, but the client-side request always tells the model not to act on the conversation or call tools.
(( /tab "TypeScript" ))

(( tab "Rust" ))
| Parameter | Key | Default |
| --- | --- | --- |
| Model | `model` | `agent.model()` |
| Summarization instructions | `system_prompt` | Built-in |

A batched summary keeps the user message that opened the current turn, even when the messages it replaces surround that message. How it builds the summary request depends on which messages it replaces:

-   **One unbroken stretch** that starts right after the first message, or right after the message that opened the current turn: the request is the conversation as the agent sent it, up to the last message replaced, with the agent’s system prompt and tools, followed by the summarization instructions. When the summary runs on the agent’s model, it can reuse the agent’s prompt cache.
-   **Anything else**, such as a stretch broken by a pinned message or by one under the `threshold`: the request holds only the first message and the messages it replaces.

Custom instructions replace the default guidance, but the client-side request always tells the model not to act on the conversation or call tools.
(( /tab "Rust" ))

### Drop

Removes matching content entirely. No preview, no archive entry.

(( tab "Python" ))
```python
from strands.context_manager import Offload

Offload.drop("tool_results").when(preserve_recent=5)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Offload } from '@strands-agents/sdk/context-manager'

Offload.drop('toolResults').when({
  preserveRecent: 5,
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::context_manager::{
    Offload,
    OffloadConditions,
    OffloadTarget,
};

fn main() -> strands::Result<()> {
    let strategy = Offload::drop(OffloadTarget::ToolResults)?
        .when(OffloadConditions {
            preserve_recent: Some(5.into()),
            ..OffloadConditions::default()
        })?;
    let _ = strategy;
    Ok(())
}
```
(( /tab "Rust" ))

## Conditions

Chain `.when()``.when()``.when()` to control when a strategy fires.

| Condition | Behavior |
| --- | --- |
| Threshold | Minimum size to act on |
| Utilization | Context usage that triggers it |
| Preserve recent | Newest matches to skip |

The condition keys are `threshold``blockThreshold``block_threshold`, `utilization``contextUtilization``context_utilization`, and `preserve_recent``preserveRecent``preserve_recent`.

The selected implementation determines whether a strategy acts on whole messages or individual blocks.

(( tab "Python" ))
Conditions decide granularity. `threshold` alone acts on each block above that size as messages arrive. `utilization` alone removes or summarizes the oldest messages once usage is exceeded. Both together target messages holding blocks over the threshold, firing at the utilization level.

`preserve_recent` accepts an integer (absolute count) or a float between 0 and 1 (ratio of matching messages, e.g., `0.7` keeps 70%).
(( /tab "Python" ))

(( tab "TypeScript" ))
The target decides granularity, not the conditions. `'*'` always means whole messages; every other target means individual blocks. `contextUtilization` only controls when a strategy fires, and `preserveRecent` only controls what is protected.

Each value is a whole number in the condition’s own unit (tokens, or messages for `preserveRecent`), or an `'N%'` share: of the context window for `blockThreshold` and `contextUtilization`, of the matching messages for `preserveRecent`. Decimals throw, so write `'85%'` rather than `0.85`.
(( /tab "TypeScript" ))

(( tab "Rust" ))
The target decides granularity. `OffloadTarget::All` acts on whole messages; every other target acts on individual blocks. `context_utilization` controls when a strategy fires, and `preserve_recent` controls what is protected.

Each value is a whole number in the condition’s unit, or an `"N%"` share of the context window or matching messages.
(( /tab "Rust" ))

### Per-block example

Fire eagerly on individual blocks over 2,000 tokens:

(( tab "Python" ))
```python
from strands.context_manager import Offload

Offload.truncate("tool_results").when(block_threshold=2000)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Offload } from '@strands-agents/sdk/context-manager'

Offload.truncate('toolResults').when({
  blockThreshold: 2000,
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::context_manager::{
    Offload,
    OffloadConditions,
    OffloadTarget,
    TruncateConfig,
};

fn main() -> strands::Result<()> {
    let strategy = Offload::truncate(
        OffloadTarget::ToolResults,
        TruncateConfig::default(),
    )?
    .when(OffloadConditions {
        block_threshold: Some(2000.into()),
        ..OffloadConditions::default()
    })?;
    let _ = strategy;
    Ok(())
}
```
(( /tab "Rust" ))

### Message-level example

Summarize oldest messages when the window reaches 85%:

(( tab "Python" ))
```python
from strands.context_manager import Offload

Offload.summarize("*").when(
    context_utilization=0.85,
    preserve_recent=4,
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Offload } from '@strands-agents/sdk/context-manager'

Offload.summarize('*').when({
  contextUtilization: '85%',
  preserveRecent: 4,
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::context_manager::{
    Offload,
    OffloadConditions,
    OffloadTarget,
    SummarizeConfig,
};

fn main() -> strands::Result<()> {
    let strategy = Offload::summarize(
        OffloadTarget::All,
        SummarizeConfig::default(),
    )?
    .when(OffloadConditions {
        context_utilization: Some("85%".into()),
        preserve_recent: Some(4.into()),
        ..OffloadConditions::default()
    })?;
    let _ = strategy;
    Ok(())
}
```
(( /tab "Rust" ))

### Combined example

Target tool results over 1,500 tokens, but only fire when the window reaches 90%:

(( tab "Python" ))
```python
from strands.context_manager import Offload

Offload.truncate("tool_results").when(
    block_threshold=1500,
    context_utilization=0.9,
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Offload } from '@strands-agents/sdk/context-manager'

Offload.truncate('toolResults').when({
  blockThreshold: 1500,
  contextUtilization: '90%',
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::context_manager::{
    Offload,
    OffloadConditions,
    OffloadTarget,
    TruncateConfig,
};

fn main() -> strands::Result<()> {
    let strategy = Offload::truncate(
        OffloadTarget::ToolResults,
        TruncateConfig::default(),
    )?
    .when(OffloadConditions {
        block_threshold: Some(1500.into()),
        context_utilization: Some("90%".into()),
        ..OffloadConditions::default()
    })?;
    let _ = strategy;
    Ok(())
}
```
(( /tab "Rust" ))

## Targets

Targets specify which content a strategy applies to.

(( tab "Python" ))
| Target | Value |
| --- | --- |
| All content | `"*"` |
| Tool results | `"tool_results"` |
| Failed tool results | `"tool_result_errors"` |
| Assistant text | `"assistant_text"` |
| User text | `"user_text"` |
| Specific tools | `["tool::bash", "tool::read_file"]` |
| Exclude tools | `["!tool::bash"]` |
(( /tab "Python" ))

(( tab "TypeScript" ))
| Target | Value |
| --- | --- |
| All content | `"*"` |
| Tool results | `"toolResults"` |
| Failed tool results | `"toolResultErrors"` |
| Assistant text | `"assistantText"` |
| User text | `"userText"` |
| Specific tools | `["tool::bash", "tool::readFile"]` |
| Exclude tools | `["!tool::bash"]` |
(( /tab "TypeScript" ))

(( tab "Rust" ))
| Target | Value |
| --- | --- |
| All content | `OffloadTarget::All` |
| Tool results | `OffloadTarget::ToolResults` |
| Failed tool results | `OffloadTarget::ToolResultErrors` |
| Assistant text | `OffloadTarget::AssistantText` |
| User text | `OffloadTarget::UserText` |
| Specific tools | `OffloadTarget::tools(["bash", "read_file"])` |
| Exclude tools | `OffloadTarget::tools(["!bash"])` |
(( /tab "Rust" ))

Tool name lists use the `tool::` prefix. Prefix a name with `!` to exclude it (apply to all tools *except* the listed ones).

## Storing originals

The archive stores all message content on arrival as JSON, before any strategy runs. Truncated or summarized content can be retrieved on demand through the `retrieve_context` tool, which the SDK registers by default.

Note

Configure the archive through the key below, but treat the object itself as internal. The `Offload` builders read and write it for you, and its methods are not a stable contract for code outside the SDK.

The archive uses in-memory storage by default. Configure it through the `archive` key:

-   Omit or pass `true` for defaults (in-memory storage)
-   Pass a config with a custom storage backend
-   Pass `false` to disable the archive entirely

(( tab "Python" ))
```python
from strands import Agent

# Disable the archive and retrieval tool
agent = Agent(
    context_manager={
        "archive": False,
    },
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'

const agent = new Agent({
  contextManager: {
    archive: false,
  },
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::context_manager::{
    ContextManagerConfig,
    ContextManagerStrategy,
};
use strands::Agent;

fn main() -> strands::Result<()> {
    let config = ContextManagerConfig {
        archive: Some(false.into()),
        ..ContextManagerConfig::default()
    };
    let agent = Agent::builder()
        .context_manager(ContextManagerStrategy::Config(config))
        .build()?;
    let _ = agent;
    Ok(())
}
```
(( /tab "Rust" ))

## Emergency truncation

Every strategy pipeline ends with an emergency truncation strategy, appended automatically. It fires only when the context window is still overflowing after all user strategies have run. When it fires, it drops the oldest 20% of non-head messages.

Emergency truncation intentionally ignores pinned messages so an all-pinned overflow is still recoverable. Regular strategies respect pins.

## Models that preserve thinking

Claude models that preserve thinking bind each thinking block to the prefix that produced it: the system prompt, the tools, and the past messages the model saw when it generated the thinking block. A strategy that rewrites content before a thinking block leaves that block stale. Content after a thinking block, including the text in the same message, is not part of its prefix. When the model provider replays a stale block, it retries the request with `drop_block`, Claude skips the stale blocks, and the prompt cache restarts at the edited message. See [Thinking block is bound to a different conversation](/docs/user-guide/sdk/model-providers/anthropic/index.md#thinking-block-is-bound-to-a-different-conversation) for how the provider handles this.

Whether a strategy keeps thinking valid depends on its granularity:

-   **Message-level summaries keep thinking when they run server-side.** When the summarizing model (the agent’s own model by default) and the agent’s model both support `server_side_summary``serverSideSummary``server_side_summary`, a message-level summary goes through the model provider’s summarization API instead of a client-side summarization request. The provider returns the summary as a single block that stands in for the start of the conversation, so the thinking after it stays valid. The [Anthropic model provider](/docs/user-guide/sdk/model-providers/anthropic/index.md#server-side-summarization) supports server-side summarization. The [Amazon Bedrock model provider](/docs/user-guide/sdk/model-providers/amazon-bedrock/index.md) (`BedrockModel`) does not, so its message-level summaries are always client-side.
-   **Eager per-block strategies keep thinking.** A per-block strategy with only a `threshold``blockThreshold``block_threshold` acts on each message as it is added, for any per-block [target](#targets). It rewrites a tool result or user message before the model sees it, and an assistant message before any later thinking exists, so no thinking block’s prefix changes.
-   **Other strategies drop thinking.** A per-block strategy with `preserve_recent``preserveRecent``preserve_recent`, or a message-level truncate or drop strategy, rewrites older content that later thinking blocks are bound to. Claude skips those thinking blocks, and the prompt cache restarts at the rewrite.
-   **Emergency truncation drops thinking.** It removes the oldest messages when the context still overflows, so the thinking after them goes stale.

To keep thinking blocks on these models, summarize or truncate tool results eagerly and leave message-level summaries to models that support server-side summary. See [Server-side summarization](/docs/user-guide/sdk/model-providers/anthropic/index.md#server-side-summarization) for an example.

A message-level summary runs client-side, which drops thinking, when either model lacks server-side support or a [pinned message](/docs/user-guide/sdk/context-management/built-in-modes/index.md#agentic-context-management) falls inside the summarized range. A pin logs `server-side summary does not support pinned messages | falling back to client-side summary`. If the server-side request fails or returns no summary, the strategy falls back to a client-side summary and logs a warning ending in `the client-side summary rewrites history, so thinking blocks kept after it will be dropped`.

## Related pages

- [Built-in Modes](/docs/user-guide/sdk/context-management/built-in-modes/index.md) (2 shared tags)
- [Context Estimation](/docs/user-guide/sdk/context-management/context-estimation/index.md) (2 shared tags)
- [Context management](/docs/user-guide/sdk/context-management/index.md) (2 shared tags)
- [Strategy Presets](/docs/user-guide/sdk/context-management/presets/index.md) (2 shared tags)
- [Context Offloader](/docs/user-guide/sdk/plugins/context-offloader/index.md) (2 shared tags)
- [Conversation Management](/docs/user-guide/sdk/agents/conversation-management/index.md) (2 shared tags)
- [Context Injector](/docs/user-guide/sdk/plugins/context-injector/index.md) (1 shared tag)
- [GenAI Prices Estimator](/docs/user-guide/sdk/plugins/genai-prices-estimator/index.md) (1 shared tag)
- [Objectives, constraints, and budget](/docs/user-guide/evals-sdk/optimization/objectives/index.md) (1 shared tag)
- [Todos](/docs/user-guide/sdk/plugins/todos/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/_context_manager/strategies/offload/base.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/strategies/offload/base.py)
- [harness-sdk/strands-py/src/strands/_context_manager/strategies/offload/truncate.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/strategies/offload/truncate.py)
- [harness-sdk/strands-py/src/strands/_context_manager/strategies/offload/summarize.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/_context_manager/strategies/offload/summarize.py)
- [harness-sdk/strands-py/src/strands/models/_summarize.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/_summarize.py)

### TypeScript

- [harness-sdk/strands-ts/src/context-manager/strategies/offload/base.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/context-manager/strategies/offload/base.ts)
- [harness-sdk/strands-ts/src/context-manager/strategies/offload/index.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/context-manager/strategies/offload/index.ts)
- [harness-sdk/strands-ts/src/context-manager/strategies/offload/conditions.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/context-manager/strategies/offload/conditions.ts)
- [harness-sdk/strands-ts/src/context-manager/strategies/offload/target.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/context-manager/strategies/offload/target.ts)
- [harness-sdk/strands-ts/src/context-manager/strategies/offload/summarize.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/context-manager/strategies/offload/summarize.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/context_manager/strategies/offload/mod.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/context_manager/strategies/offload/mod.rs)
- [harness-sdk/strands-rs/strands/src/context_manager/strategies/offload/conditions.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/context_manager/strategies/offload/conditions.rs)
- [harness-sdk/strands-rs/strands/src/context_manager/strategies/offload/target.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/context_manager/strategies/offload/target.rs)
- [harness-sdk/strands-rs/strands/src/context_manager/types.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/context_manager/types.rs)
