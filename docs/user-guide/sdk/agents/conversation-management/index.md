A conversation manager keeps your agent’s context window within the model’s token limit as the conversation grows, trimming or summarizing older messages while preserving the ones that still matter. It runs inside the agent loop, so context management happens automatically as messages accumulate.

This page covers the built-in conversation managers and how to write your own. If you want sensible defaults wired up for you rather than configuring a manager by hand, start with [Manage the context window](/docs/user-guide/sdk/context-management/index.md); the managers documented here are the mechanism underneath it.

(( tab "Python" ))
Deprecated

Conversation managers and the `conversation_manager` parameter are deprecated and are removed in v2.0.0. Use the `context_manager` parameter instead. See [Migrating to the strategy API](/docs/user-guide/sdk/context-management/index.md#migrating-to-the-strategy-api).
(( /tab "Python" ))

(( tab "TypeScript" ))
Deprecated

Conversation managers and the `conversationManager` parameter are deprecated and are removed in v2.0.0. Use the `contextManager` parameter instead. See [Migrating to the strategy API](/docs/user-guide/sdk/context-management/index.md#migrating-to-the-strategy-api).
(( /tab "TypeScript" ))

(( tab "Rust" ))
Conversation managers remain supported. Migrating to `context_manager` is optional.
(( /tab "Rust" ))

## Built-in Conversation Managers

Pick a conversation manager based on how you want history trimmed. Each one implements the `ConversationManager` interface with a different strategy. Use one of the three built in:

-   [**NullConversationManager**](#nullconversationmanager): does not modify conversation history
-   [**SlidingWindowConversationManager**](#slidingwindowconversationmanager): keeps a fixed number of recent messages (the default manager)
-   [**SummarizingConversationManager**](#summarizingconversationmanager): summarizes older messages to preserve context

Or [build your own manager](#creating-a-conversationmanager) that matches your requirements.

### NullConversationManager

The [`NullConversationManager`](/docs/api/python/strands.agent.conversation_manager.null_conversation_manager#NullConversationManager) is a simple implementation that does not modify the conversation history. Pass it explicitly to turn off the default [`SlidingWindowConversationManager`](#slidingwindowconversationmanager) and keep the full conversation history. It’s useful for:

-   Short conversations that won’t exceed context limits
-   Debugging purposes
-   Cases where you want to manage context manually

Note

Using `conversation_manager=None``conversationManager: undefined``conversation_manager left unset` selects the default sliding window. It does **not** disable trimming. To keep the full history, pass a `NullConversationManager` instance explicitly.

(( tab "Python" ))
```python
from strands import Agent
from strands.agent.conversation_manager import NullConversationManager

agent = Agent(
    conversation_manager=NullConversationManager()
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, NullConversationManager } from '@strands-agents/sdk'

const agent = new Agent({
  conversationManager: new NullConversationManager(),
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
`NullConversationManager` implements the [`ConversationManager`](/docs/api/rust/reference/strands/conversation_manager/trait.ConversationManager.html) trait without changing history.

```rust
use strands::conversation_manager::NullConversationManager;
use strands::Agent;

fn main() -> strands::Result<()> {
    let agent = Agent::builder()
        .conversation_manager(NullConversationManager::new())
        .printer(false)
        .build()?;
    let _ = agent;
    Ok(())
}
```
(( /tab "Rust" ))

### SlidingWindowConversationManager

The [`SlidingWindowConversationManager`](/docs/api/python/strands.agent.conversation_manager.sliding_window_conversation_manager#SlidingWindowConversationManager) maintains a fixed number of recent messages. It is the default when no `conversation_manager``conversationManager``conversation_manager` is specified. To keep the full history, pass `NullConversationManager`.

(( tab "Python" ))
```python
from strands import Agent
from strands.agent.conversation_manager import SlidingWindowConversationManager

# Create a conversation manager with custom window size
conversation_manager = SlidingWindowConversationManager(
    window_size=20,  # Maximum number of messages to keep
    should_truncate_results=True, # Enable truncating the tool result when a message is too large for the model's context window
)

agent = Agent(
    conversation_manager=conversation_manager
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, SlidingWindowConversationManager } from '@strands-agents/sdk'

// Create a conversation manager with custom window size
const conversationManager = new SlidingWindowConversationManager({
  windowSize: 40, // Maximum number of messages to keep
  shouldTruncateResults: true, // Enable truncating the tool result when a message is too large for the model's context window
})

const agent = new Agent({
  conversationManager,
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Configure [`SlidingWindowConversationManager`](/docs/api/rust/reference/strands/conversation_manager/struct.SlidingWindowConversationManager.html) to set the retained window and tool-result truncation behavior.

```rust
use strands::conversation_manager::{
    SlidingWindowConversationManager,
    SlidingWindowConversationManagerConfig,
};
use strands::Agent;

fn main() -> strands::Result<()> {
    let manager =
        SlidingWindowConversationManager::new(SlidingWindowConversationManagerConfig {
            window_size: Some(20),
            should_truncate_results: Some(true),
            ..Default::default()
        })?;
    let agent = Agent::builder()
        .conversation_manager(manager)
        .printer(false)
        .build()?;
    let _ = agent;
    Ok(())
}
```
(( /tab "Rust" ))

Key features of the `SlidingWindowConversationManager`:

-   **Maintains Window Size**: Automatically removes messages from the window if the number of messages exceeds the limit.
    
-   **Dangling Message Cleanup**: Removes incomplete message sequences to maintain valid conversation state.
    
-   **Overflow Trimming**: In the case of a context window overflow, it will trim the oldest messages from history until the request fits in the models context window.
    
-   **Configurable Tool Result Truncation**: Enable or disable truncation of tool results when a message exceeds context window limits. When enabled (the default; `should_truncate_results=True``shouldTruncateResults: true``should_truncate_results: Some(true)`), the oldest message with tool results is truncated first. Truncation depends on content type:
    
    -   Text payloads keep their head and tail, separated by a `<truncated chars="N"/>` marker.
    -   Images, videos, binary documents, and oversized JSON are replaced by a typed placeholder, for example `[image: png, source: bytes, 12345 bytes]`.
    -   The tool result’s original `status` and `error` fields are preserved.
    
    When disabled, full results are preserved but more historical messages may be removed. The [Context Offloader](/docs/user-guide/sdk/plugins/context-offloader/index.md) plugin can preserve full content externally when the selected SDK supports it.
    
-   **Message Pinning**: Protect specific messages from trimming during context reduction. See [Message Pinning](#message-pinning).
    
-   **Proactive Compression**: Pass `proactive_compression={"compression_threshold": 0.7}``proactiveCompression: { compressionThreshold: 0.7 }``ProactiveCompression::Threshold(0.7)` to reduce context before projected input exceeds a threshold. See [Proactive Context Compression](#proactive-context-compression).
    

**Per-Turn Management**:

(( tab "Python" ))
By default, `SlidingWindowConversationManager` applies context management only after the agent loop completes. The `per_turn` parameter can manage context during long-running loops with many tool calls:

```python
from strands import Agent
from strands.agent.conversation_manager import SlidingWindowConversationManager

# Apply management before every model call
conversation_manager = SlidingWindowConversationManager(
    per_turn=True,  # Apply management before each model call
)

# Or apply management every N model calls
conversation_manager = SlidingWindowConversationManager(
    per_turn=3,  # Apply management every 3 model calls
)

agent = Agent(
    conversation_manager=conversation_manager
)
```

`per_turn` accepts:

-   `False` (default): manage context after the agent loop completes
-   `True`: manage context before every model call
-   An integer `N` greater than zero: manage context every `N` model calls
(( /tab "Python" ))

(( tab "TypeScript" ))
Per-turn intervals are not configurable. The manager handles context-window overflow and optional proactive compression.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Per-turn intervals are not configurable. The sliding-window manager trims after every invocation and handles context-window overflow automatically.
(( /tab "Rust" ))

### SummarizingConversationManager

The summarizing conversation manager summarizes older messages instead of discarding them, keeping the substance of earlier turns in context while staying within token limits.

(( tab "Python" ))
API: [`SummarizingConversationManager`](/docs/api/python/strands.agent.conversation_manager.summarizing_conversation_manager#SummarizingConversationManager)

Configuration parameters:

-   **`summary_ratio`** (float, default: 0.3): Ratio of the oldest messages to summarize and replace when reducing context (clamped between 0.1 and 0.8)
-   **`preserve_recent_messages`** (int, default: 10): Minimum number of recent messages to always keep
-   **`summarization_agent`** (Agent, optional): Custom agent for generating summaries. If not provided, uses the main agent instance. Cannot be used together with `summarization_system_prompt`.
-   **`summarization_system_prompt`** (str, optional): Custom system prompt for summarization. If not provided, uses a default prompt that creates structured bullet-point summaries focusing on key topics, tools used, and technical information in third-person format. Cannot be used together with `summarization_agent`.
(( /tab "Python" ))

(( tab "TypeScript" ))
API: [`SummarizingConversationManager`](/docs/api/typescript/SummarizingConversationManager/index.md)

Configuration parameters:

-   **`model`** (Model, optional): Override model to use for generating summaries. When not provided, uses `agent.auxModel`.
-   **`summaryRatio`** (number, default: 0.3): Ratio of the oldest messages to summarize and replace when reducing context (clamped between 0.1 and 0.8)
-   **`preserveRecentMessages`** (number, default: 10): Minimum number of recent messages to always keep
-   **`summarizationSystemPrompt`** (string, optional): Custom system prompt for summarization. If not provided, uses a default prompt that creates structured bullet-point summaries focusing on key topics, tools used, and technical information in third-person format.
-   **`proactiveCompression`** (`boolean | { compressionThreshold: number }`, optional): Enable proactive context compression before the model call. Pass `true` for the default 0.7 threshold, or an object with a custom threshold. See [Proactive Context Compression](#proactive-context-compression).
(( /tab "TypeScript" ))

(( tab "Rust" ))
API: [`SummarizingConversationManager`](/docs/api/rust/reference/strands/conversation_manager/struct.SummarizingConversationManager.html)

Configuration fields:

-   `model`: optional model override. Resolution order is this model, the agent’s auxiliary model, then the agent’s model.
-   `summary_ratio`: share of the oldest messages to summarize, default `0.3`.
-   `preserve_recent_messages`: recent messages to retain, default `10`.
-   `summarization_system_prompt`: optional replacement summarization prompt.
-   `proactive_compression`: optional compression threshold.
-   `pin_first`: number of initial messages to protect.
(( /tab "Rust" ))

**Basic Usage:**

(( tab "Python" ))
By default, the `SummarizingConversationManager` uses `agent.aux_model` for summarization.

```python
from strands import Agent
from strands.agent.conversation_manager import SummarizingConversationManager

agent = Agent(
    conversation_manager=SummarizingConversationManager()
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
By default, the `SummarizingConversationManager` uses `agent.auxModel` for summarization. You can optionally provide a different model to override this behavior.

```typescript
import { Agent, SummarizingConversationManager } from '@strands-agents/sdk'

const agent = new Agent({
  conversationManager: new SummarizingConversationManager(),
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
The manager uses the agent’s auxiliary model unless its configuration supplies a model:

```rust
use strands::conversation_manager::{
    SummarizingConversationManager,
    SummarizingConversationManagerConfig,
};
use strands::Agent;

fn main() -> strands::Result<()> {
    let config = SummarizingConversationManagerConfig::default();
    let manager = SummarizingConversationManager::new(config)?;
    let agent = Agent::builder()
        .conversation_manager(manager)
        .printer(false)
        .build()?;
    let _ = agent;
    Ok(())
}
```
(( /tab "Rust" ))

You can also customize the behavior by adjusting parameters like summary ratio and number of preserved messages:

(( tab "Python" ))
```python
from strands import Agent
from strands.agent.conversation_manager import SummarizingConversationManager

# Create the summarizing conversation manager with default settings
conversation_manager = SummarizingConversationManager(
    summary_ratio=0.3,  # Summarize and replace the oldest 30% of messages when context reduction is needed
    preserve_recent_messages=10,  # Always keep 10 most recent messages
)

agent = Agent(
    conversation_manager=conversation_manager
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, SummarizingConversationManager, BedrockModel } from '@strands-agents/sdk'

// Optionally use a different model for summarization
const summarizationModel = new BedrockModel({
  modelId: 'global.anthropic.claude-sonnet-5',
})

const conversationManager = new SummarizingConversationManager({
  model: summarizationModel, // Override the agent's model for summarization
  summaryRatio: 0.3, // Summarize and replace the oldest 30% of messages
  preserveRecentMessages: 10, // Always keep 10 most recent messages
})

const agent = new Agent({
  conversationManager,
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::conversation_manager::{
    SummarizingConversationManager,
    SummarizingConversationManagerConfig,
};
use strands::Agent;

fn main() -> strands::Result<()> {
    let manager =
        SummarizingConversationManager::new(SummarizingConversationManagerConfig {
            summary_ratio: Some(0.3),
            preserve_recent_messages: Some(10),
            ..Default::default()
        })?;
    let agent = Agent::builder()
        .conversation_manager(manager)
        .printer(false)
        .build()?;
    let _ = agent;
    Ok(())
}
```
(( /tab "Rust" ))

**Custom System Prompt for Domain-Specific Summarization:**

You can customize the summarization behavior by providing a custom system prompt that tailors the summarization to your domain or use case.

(( tab "Python" ))
```python
from strands import Agent
from strands.agent.conversation_manager import SummarizingConversationManager

# Custom system prompt for technical conversations
custom_system_prompt = """
You are summarizing a technical conversation. Create a concise bullet-point summary that:
- Focuses on code changes, architectural decisions, and technical solutions
- Preserves specific function names, file paths, and configuration details
- Omits conversational elements and focuses on actionable information
- Uses technical terminology appropriate for software development

Format as bullet points without conversational language.
"""

conversation_manager = SummarizingConversationManager(
    summarization_system_prompt=custom_system_prompt
)

agent = Agent(
    conversation_manager=conversation_manager
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, SummarizingConversationManager } from '@strands-agents/sdk'

// Custom system prompt for technical conversations
  const customSystemPrompt = `
You are summarizing a technical conversation.
Create a concise bullet-point summary that:
- Focuses on code changes, architectural decisions, and technical solutions
- Preserves specific function names, file paths, and configuration details
- Omits conversational elements and focuses on actionable information
- Uses technical terminology appropriate for software development

Format as bullet points without conversational language.
`

  const conversationManager = new SummarizingConversationManager({
    summarizationSystemPrompt: customSystemPrompt,
  })

  const agent = new Agent({
    conversationManager,
  })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::conversation_manager::{
    SummarizingConversationManager,
    SummarizingConversationManagerConfig,
};

fn main() -> strands::Result<()> {
    let manager =
        SummarizingConversationManager::new(SummarizingConversationManagerConfig {
            summarization_system_prompt: Some([
                "Preserve code changes, file paths,",
                "and architectural decisions.",
            ]
            .join(" ")),
            ..Default::default()
        })?;
    let _ = manager;
    Ok(())
}
```
(( /tab "Rust" ))

**Advanced Configuration with Custom Summarization Agent:**

(( tab "Python" ))
For advanced use cases, provide a custom `summarization_agent` to handle summarization. A custom agent lets you use a different model (such as a faster or cheaper one), run tools during summarization, or apply summarization logic specific to your domain. It brings its own system prompt, tools, and model configuration to produce summaries that preserve the context your use case depends on.

```python
from strands import Agent
from strands.agent.conversation_manager import SummarizingConversationManager
from strands.models import AnthropicModel

# Create a cheaper, faster model for summarization tasks
summarization_model = AnthropicModel(
    model_id="claude-haiku-4-5-20251001",  # More cost-effective for summarization
    max_tokens=1000,
)
custom_summarization_agent = Agent(model=summarization_model)

conversation_manager = SummarizingConversationManager(
    summary_ratio=0.4,
    preserve_recent_messages=8,
    summarization_agent=custom_summarization_agent
)

agent = Agent(
    conversation_manager=conversation_manager
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
Pass a custom `model` to `SummarizingConversationManager` to override the model used for summarization. This enables using a different model, such as a faster or more cost-effective one, without affecting the agent’s primary model. A full `Agent` with its own tools, hooks, or plugins is not supported.

```typescript
import { Agent, SummarizingConversationManager } from '@strands-agents/sdk'
import { AnthropicModel } from '@strands-agents/sdk/models/anthropic'

// Use a cheaper, faster model for summarization tasks
const summarizationModel = new AnthropicModel({
  modelId: 'claude-haiku-4-5-20251001',
  maxTokens: 1000,
})

const conversationManager = new SummarizingConversationManager({
  model: summarizationModel,
  summaryRatio: 0.4,
  preserveRecentMessages: 8,
})

const agent = new Agent({
  conversationManager,
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Pass an `Arc<dyn Model>` through the `model` field of `SummarizingConversationManagerConfig`. It accepts a model override, not a second agent.
(( /tab "Rust" ))

#### Key Features

-   **Context Window Management**: reduces context automatically when token limits are exceeded
-   **Structured Summaries**: uses bullet-point summaries to capture key information from older turns
-   **Tool Pair Preservation**: keeps tool use and result message pairs together during summarization
-   **Message Pinning**: protect specific messages from summarization during context reduction. See [Message Pinning](#message-pinning).
-   **Configurable Behavior**: tune summarization through the parameters above
-   **Fallback Safety**: handles summarization failures gracefully

## Message Pinning

Message pinning protects specific messages from eviction during context reduction. Pinned messages survive both sliding-window trimming and summarization, which makes pinning useful for preserving system prompts, critical instructions, or key decisions that must remain in the conversation regardless of length.

Messages are pinned by setting `metadata.custom.pinned = true` on the message object. The SDK provides both a declarative configuration (`pin_first` / `pinFirst`) and runtime utility functions for programmatic control.

### Protecting Initial Messages with `pin_first`

Both managers accept `pin_first``pinFirst``pin_first` to permanently protect the first N messages from eviction. This is the simplest way to preserve system prompts or initial instructions across all context reductions.

(( tab "Python" ))
```python
from strands import Agent
from strands.agent.conversation_manager import SlidingWindowConversationManager

agent = Agent(
    conversation_manager=SlidingWindowConversationManager(
        window_size=40,
        pin_first=1,
    )
)
```

The same parameter works with `SummarizingConversationManager`:

```python
from strands.agent.conversation_manager import SummarizingConversationManager

agent = Agent(
    conversation_manager=SummarizingConversationManager(
        pin_first=2,
    )
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, SlidingWindowConversationManager } from '@strands-agents/sdk'

const agent = new Agent({
  conversationManager: new SlidingWindowConversationManager({
    windowSize: 40,
    pinFirst: 1,
  }),
})
```

The same parameter works with `SummarizingConversationManager`.
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::conversation_manager::{
    SlidingWindowConversationManager,
    SlidingWindowConversationManagerConfig,
};

fn main() -> strands::Result<()> {
    let manager =
        SlidingWindowConversationManager::new(SlidingWindowConversationManagerConfig {
            window_size: Some(40),
            pin_first: Some(1),
            ..Default::default()
        })?;
    let _ = manager;
    Ok(())
}
```

The same `pin_first` field works with `SummarizingConversationManagerConfig`.
(( /tab "Rust" ))

The pin metadata is written during the first context reduction and remains set permanently, protecting those messages through all subsequent reductions.

## Proactive Context Compression

By default, conversation managers are reactive. They only reduce context after the model rejects a request with a context window overflow error. Proactive compression avoids wasting round-trips and output token starvation by triggering context reduction before the model call when the projected input token count exceeds a configurable threshold of the model’s context window.

### Enabling Proactive Compression

(( tab "Python" ))
Pass `proactive_compression` to any built-in conversation manager. Use `True` for the default 0.7 threshold, or pass a dict with a custom `compression_threshold` ratio between 0 and 1. For example, `0.7` will trigger compression when 70% of the model’s context window is used:

**With SlidingWindowConversationManager:**

```python
from strands import Agent
from strands.agent.conversation_manager import SlidingWindowConversationManager

agent = Agent(
    conversation_manager=SlidingWindowConversationManager(
        window_size=50,
        proactive_compression={"compression_threshold": 0.7},
    ),
)
```

**With SummarizingConversationManager:**

```python
from strands import Agent
from strands.agent.conversation_manager import SummarizingConversationManager

agent = Agent(
    conversation_manager=SummarizingConversationManager(
        proactive_compression=True,
    ),
)
```

Without `proactive_compression`, only reactive overflow recovery is used.
(( /tab "Python" ))

(( tab "TypeScript" ))
Pass `proactiveCompression` to any built-in conversation manager. Use `true` for the default 0.7 threshold, or pass an object with a custom `compressionThreshold` ratio between 0 and 1. For example, `0.7` will trigger compression when 70% of the model’s context window is used:

**With SlidingWindowConversationManager:**

```typescript
import { Agent, SlidingWindowConversationManager } from '@strands-agents/sdk'

const agent = new Agent({
  conversationManager: new SlidingWindowConversationManager({
    windowSize: 50,
    proactiveCompression: { compressionThreshold: 0.7 },
  }),
})
```

**With SummarizingConversationManager:**

```typescript
import { Agent, SummarizingConversationManager } from '@strands-agents/sdk'

const agent = new Agent({
  conversationManager: new SummarizingConversationManager({
    proactiveCompression: true,
  }),
})
```

Without `proactiveCompression`, only reactive overflow recovery is used.
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::conversation_manager::{
    ProactiveCompression,
    SlidingWindowConversationManager,
    SlidingWindowConversationManagerConfig,
};

fn main() -> strands::Result<()> {
    let manager =
        SlidingWindowConversationManager::new(SlidingWindowConversationManagerConfig {
            window_size: Some(50),
            proactive_compression: Some(ProactiveCompression::Threshold(0.7)),
            ..Default::default()
        })?;
    let _ = manager;
    Ok(())
}
```

Use `ProactiveCompression::Enabled` for the default threshold.
(( /tab "Rust" ))

### How It Works

Before each model call, the agent estimates the projected input token count and attaches it to `BeforeModelCallEvent`. When proactive compression is configured, the conversation manager compares this estimate with the model’s context window limit:

```text
if projectedInputTokens / contextWindowLimit >= compressionThreshold:
    reduce()
```

Each conversation manager uses the same reduction logic for proactive compression as reactive overflow recovery. Proactive compression is best effort: if reduction fails or makes no change, the model call proceeds normally.

Because `BeforeModelCallEvent` triggers before every model call including calls within a tool-use cycle, this provides automatic in-loop compression. If an agent makes five tool calls in a single invocation and context grows past the threshold between calls three and four, compression triggers before call four.

For details on how the SDK estimates tokens, resolves context window limits, and computes utilization, see [Context Estimation](/docs/user-guide/sdk/context-management/context-estimation/index.md).

## Creating a ConversationManager

(( tab "Python" ))
To create a custom conversation manager, implement the [`ConversationManager`](/docs/api/python/strands.agent.conversation_manager.conversation_manager#ConversationManager) interface, which is composed of three key elements:

1.  [`apply_management`](/docs/api/python/strands.agent.conversation_manager.conversation_manager#ConversationManager.apply_management): This method is called after each event loop cycle completes to manage the conversation history. It’s responsible for applying your management strategy to the messages array, which may have been modified with tool results and assistant responses. The agent runs this method automatically after processing each user input and generating a response.
    
2.  [`reduce_context`](/docs/api/python/strands.agent.conversation_manager.conversation_manager#ConversationManager.reduce_context): This method is called when the model’s context window is exceeded (typically due to token limits). It implements the specific strategy for reducing the window size when necessary. The agent calls this method when it encounters a context window overflow exception, giving your implementation a chance to trim the conversation history before retrying.
    
3.  `removed_message_count`: Conversation managers track this attribute, and [Session Management](/docs/user-guide/sdk/agents/session-management/index.md) uses it to load messages from session storage efficiently. The count represents messages from the user or model that the manager removed from the agent’s messages, not messages the manager added through something like summarization.
    
4.  `register_hooks` (optional): Override this method to integrate with [hooks](/docs/user-guide/sdk/agents/hooks/index.md). This enables proactive context management patterns, such as trimming context before model calls. Always call `super().register_hooks` when overriding.
    

See the [SlidingWindowConversationManager](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/agent/conversation_manager/sliding_window_conversation_manager.py) implementation as a reference example.
(( /tab "Python" ))

(( tab "TypeScript" ))
To create a custom conversation manager, extend the abstract [`ConversationManager`](/docs/api/typescript/ConversationManager/index.md) base class and implement the `reduce` method:

1.  **`reduce(options: ReduceOptions): boolean`**: Called in two scenarios: reactively when a `ContextWindowOverflowError` occurs (`options.error` is set), and proactively before model calls that exceed the compression threshold (`options.error` is `undefined`). Mutate `agent.messages` in place to reduce history, then return `true` if any reduction was made. When `error` is set, returning `false` lets the error propagate out of the agent loop uncaught. When `error` is `undefined`, returning `false` or throwing is safe: the model call proceeds regardless.
    
2.  **`initAgent(agent)` (optional)**: Override to add proactive management (e.g. trimming after each invocation). Always call `super.initAgent(agent)` to preserve the built-in overflow recovery and proactive compression hooks.
    

```typescript
import {
  Agent,
  ConversationManager,
  type ConversationManagerReduceOptions,
} from '@strands-agents/sdk'

class Last10MessagesManager extends ConversationManager {
  readonly name = 'my:last-10-messages'

  reduce({ agent }: ConversationManagerReduceOptions): boolean {
    if (agent.messages.length <= 10) return false
    agent.messages.splice(0, agent.messages.length - 10)
    return true
  }
}

const agent = new Agent({
  conversationManager: new Last10MessagesManager(),
})
```

For proactive management alongside overflow recovery, override `initAgent`:

```typescript
import {
  Agent,
  ConversationManager,
  AfterInvocationEvent,
  type AgentData,
  type ConversationManagerReduceOptions,
} from '@strands-agents/sdk'

class MyManager extends ConversationManager {
  readonly name = 'my:manager'
  private readonly _maxMessages = 5

  reduce({ agent }: ConversationManagerReduceOptions): boolean {
    return this._trim(agent.messages)
  }

  override initAgent(agent: LocalAgent): void {
    super.initAgent(agent) // preserves overflow recovery
    agent.addHook(AfterInvocationEvent, (event) => {
      this._trim(event.agent.messages)
    })
  }

  private _trim(messages: LocalAgent['messages']): boolean {
    if (messages.length <= this._maxMessages) return false
    messages.splice(0, messages.length - this._maxMessages)
    return true
  }
}
```

See the [SlidingWindowConversationManager](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/conversation-manager/sliding-window-conversation-manager.ts) implementation as a reference example.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Implement `ConversationManager::reduce` to mutate the agent’s message history and report whether the manager made progress:

```rust
use strands::async_trait;
use strands::conversation_manager::{
    ConversationManager,
    ConversationManagerReduceOptions,
};

struct LastTenMessages;

#[async_trait]
impl ConversationManager for LastTenMessages {
    fn name(&self) -> &str {
        "example:last-ten-messages"
    }

    async fn reduce(
        &self,
        options: ConversationManagerReduceOptions<'_>,
    ) -> strands::Result<bool> {
        let messages = options.agent.messages_mut();
        if messages.len() <= 10 {
            return Ok(false);
        }
        messages.drain(..messages.len() - 10);
        Ok(true)
    }
}
```
(( /tab "Rust" ))

## Related pages

- [Built-in Modes](/docs/user-guide/sdk/context-management/built-in-modes/index.md) (2 shared tags)
- [Context Estimation](/docs/user-guide/sdk/context-management/context-estimation/index.md) (2 shared tags)
- [Context management](/docs/user-guide/sdk/context-management/index.md) (2 shared tags)
- [Custom Strategies](/docs/user-guide/sdk/context-management/custom-strategies/index.md) (2 shared tags)
- [Strategy Presets](/docs/user-guide/sdk/context-management/presets/index.md) (2 shared tags)
- [Context Offloader](/docs/user-guide/sdk/plugins/context-offloader/index.md) (2 shared tags)
- [Search Strategies](/docs/user-guide/sdk/storage/search-strategies/index.md) (1 shared tag)
- [Storage](/docs/user-guide/sdk/storage/index.md) (1 shared tag)
- [Context Injector](/docs/user-guide/sdk/plugins/context-injector/index.md) (1 shared tag)
- [GenAI Prices Estimator](/docs/user-guide/sdk/plugins/genai-prices-estimator/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/agent/conversation_manager/conversation_manager.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/agent/conversation_manager/conversation_manager.py)
- [harness-sdk/strands-py/src/strands/agent/conversation_manager/sliding_window_conversation_manager.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/agent/conversation_manager/sliding_window_conversation_manager.py)
- [harness-sdk/strands-py/src/strands/agent/conversation_manager/summarizing_conversation_manager.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/agent/conversation_manager/summarizing_conversation_manager.py)

### TypeScript

- [harness-sdk/strands-ts/src/conversation-manager/conversation-manager.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/conversation-manager/conversation-manager.ts)
- [harness-sdk/strands-ts/src/conversation-manager/sliding-window-conversation-manager.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/conversation-manager/sliding-window-conversation-manager.ts)
- [harness-sdk/strands-ts/src/conversation-manager/summarizing-conversation-manager.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/conversation-manager/summarizing-conversation-manager.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/conversation_manager/mod.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/conversation_manager/mod.rs)
- [harness-sdk/strands-rs/strands/src/conversation_manager/summarizing_conversation_manager.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/conversation_manager/summarizing_conversation_manager.rs)
