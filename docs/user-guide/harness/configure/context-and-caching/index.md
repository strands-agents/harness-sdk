Two defaults keep a long conversation coherent and affordable. A model can only read so much text at once, its context window; context management keeps the conversation within that limit as it grows, and prompt caching reuses the stable parts of each request. Both are on by default and need no configuration for the common case.

## Context management

With context management on, Strands harness keeps the relevant history in the model’s window, summarizing older turns as the conversation grows so a long task does not overflow the context. It also offloads bulky tool results: each is replaced with a short preview and a reference, and the full content stays in the context manager’s archive. The agent reads it back with the `retrieve_context` tool when it needs it.

The option accepts automatic, agentic, and disabled strategies:

(( tab "Strands harness" ))
(( tab "Python" ))
```python
from strands_harness import create_harness

agent = create_harness(context_manager="agentic")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { createHarness } from '@strands-agents/harness'

const agent = await createHarness({ contextManager: 'agentic' })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::context_manager::ContextManagerStrategy;
use strands_harness::{HarnessAgentOptions, create_harness};

let _agent = create_harness(
    HarnessAgentOptions::builder()
        .context_manager(ContextManagerStrategy::Agentic)
        .build(),
)
.await?;
```
(( /tab "Rust" ))
(( /tab "Strands harness" ))

(( tab "SDK" ))
(( tab "Python" ))
```python
from strands import Agent

agent = Agent(context_manager="auto")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'

const agent = new Agent({ contextManager: 'auto' })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::Agent;
use strands::context_manager::ContextManagerStrategy;

let _agent = Agent::builder().context_manager(ContextManagerStrategy::Auto).build()?;
```
(( /tab "Rust" ))
(( /tab "SDK" ))

The `auto` and `agentic` choices select built-in context-management strategies. Turning context management off also disables offloading, so the full history stays in the window and you own its size.

(( tab "Python" ))
Disable it with `context_manager=False`.
(( /tab "Python" ))

(( tab "TypeScript" ))
Disable it with `contextManager: false`.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Disable it with `ContextManagerStrategy::Disabled`.
(( /tab "Rust" ))

From the CLI, use `--context-manager off`.

When a [session](/docs/user-guide/harness/configure/sessions/index.md) is active, offloaded artifacts persist under the session directory; without a session they stay in memory and do not outlive the process. For the underlying mechanism, see [context management](/docs/user-guide/sdk/context-management/index.md).

## Prompt caching

Prompt caching reuses the parts of a request that do not change between turns (the system prompt, tool definitions, and prior conversation), so the stable prefix of a long conversation is cheaper and faster to process each turn. It is on by default.

How caching reaches the provider depends on the provider:

(( tab "Python" ))
-   On Amazon Bedrock and Anthropic direct, Strands harness configures cache points and cached tool definitions.
-   On OpenAI and bedrock-mantle, Strands harness sends a per-session cache key when a session is active. On GPT-5.6+ models listed in the SDK model info, it also places cache points ahead of the per-turn memory, todo, and environment context.
-   Google and LiteLLM cache automatically. Ollama does not support prompt caching.
(( /tab "Python" ))

(( tab "TypeScript" ))
-   On Amazon Bedrock and Anthropic direct, Strands harness configures cache points and cached tool definitions.
-   On OpenAI and bedrock-mantle, Strands harness sends a per-session cache key when a session is active. On GPT-5.6+ models listed in the SDK model info, it also places cache points ahead of the per-turn memory, todo, and environment context.
-   Google and LiteLLM cache automatically. Ollama does not support prompt caching.
(( /tab "TypeScript" ))

(( tab "Rust" ))
-   On Amazon Bedrock and Anthropic direct, Strands harness configures cache points and cached tool definitions.
-   On OpenAI and bedrock-mantle, Strands harness sends a per-session cache key when a session is active. On GPT-5.6+ models listed in the SDK model info, it also places cache points ahead of the per-turn memory, todo, and environment context.
(( /tab "Rust" ))

On models with only implicit caching, such as OpenAI GPT-5.5 and earlier on the Amazon Bedrock Converse API, the context Strands harness injects each turn changes the request and breaks the cache. Strands harness places cache points for GPT-5.6 and later on Converse. See [Prompt caching: known gaps](/docs/user-guide/sdk/model-providers/prompt-caching/index.md#known-gaps). Context management strategies, model routing, and structured output also change the cached prefix by design; see [Features that change the cached prefix](/docs/user-guide/sdk/model-providers/prompt-caching/index.md#features-that-change-the-cached-prefix).

Disable caching to turn off what Strands harness configures:

(( tab "Strands harness" ))
(( tab "Python" ))
```python
from strands_harness import create_harness

agent = create_harness(caching=False)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { createHarness } from '@strands-agents/harness'

const agent = await createHarness({ caching: false })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands_harness::{HarnessAgentOptions, create_harness};

let _agent = create_harness(HarnessAgentOptions::builder().caching(false).build()).await?;
```
(( /tab "Rust" ))
(( /tab "Strands harness" ))

(( tab "SDK" ))
(( tab "Python" ))
```python
from strands import Agent
from strands.models import BedrockModel, CacheConfig

bedrock_model = BedrockModel(
    model_id="global.anthropic.claude-sonnet-5",
    cache_config=CacheConfig(tools_ttl=True),
)
agent = Agent(model=bedrock_model)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, BedrockModel } from '@strands-agents/sdk'

const bedrockModel = new BedrockModel({
  modelId: 'global.anthropic.claude-sonnet-5',
  cacheConfig: { ttl: '1h' },
})
const agent = new Agent({ model: bedrockModel })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::Agent;
use strands::models::CacheConfig;
use strands::models::bedrock::BedrockModel;

let model = BedrockModel::builder()
    .model_id("global.anthropic.claude-sonnet-5")
    .cache_config(CacheConfig::builder().tools_ttl(true).build())
    .build();
let _agent = Agent::builder().model(model).build()?;
```
(( /tab "Rust" ))
(( /tab "SDK" ))

Turning caching off has no effect where caching is automatic. Enabling caching explicitly on a pre-built `Model` instance is ignored with a warning, because Strands harness cannot know the instance’s provider. Configure caching on the instance itself in that case. For the provider-side details, see [Amazon Bedrock prompt caching](/docs/user-guide/sdk/model-providers/amazon-bedrock-prompt-caching/index.md). For which models take cache points and where caching falls short, see [Prompt caching](/docs/user-guide/sdk/model-providers/prompt-caching/index.md).

For the full option list, see the [configuration reference](/docs/user-guide/harness/reference/configuration/index.md).

## Implementation

### Python

- [harness-sdk/harness-py/src/strands_harness/agent.py](https://github.com/strands-agents/harness-sdk/blob/main/harness-py/src/strands_harness/agent.py)
- [harness-sdk/harness-py/src/strands_harness/models.py](https://github.com/strands-agents/harness-sdk/blob/main/harness-py/src/strands_harness/models.py)

### TypeScript

- [harness-sdk/harness-ts/src/agent.ts](https://github.com/strands-agents/harness-sdk/blob/main/harness-ts/src/agent.ts)

### Rust

- [harness-sdk/harness-rs/strands-harness/src/agent.rs](https://github.com/strands-agents/harness-sdk/blob/main/harness-rs/strands-harness/src/agent.rs)
