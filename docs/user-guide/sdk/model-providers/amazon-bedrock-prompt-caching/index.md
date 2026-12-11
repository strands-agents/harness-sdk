Cache the static parts of your requests to Amazon Bedrock, such as a fixed system prompt or a set of tool definitions, so the model reuses them across calls instead of reprocessing them each time. This cuts token usage and latency on repeated requests. This page covers caching system prompts, tools, and messages on the [Amazon Bedrock](/docs/user-guide/sdk/model-providers/amazon-bedrock/index.md) provider.

When you enable prompt caching, Amazon Bedrock builds a cache from **cache points**: markers that define the contiguous section of your prompt to cache. Cached content must stay unchanged between requests, since any alteration invalidates the cache.

Prompt caching is supported for Anthropic Claude and Amazon Nova models on Bedrock, and for OpenAI GPT-5.6 and later. Each model has a minimum token requirement (e.g., 1,024 tokens for Claude Sonnet, 4,096 tokens for Claude Haiku), and cached content expires after 5 minutes of inactivity. Cache writes cost more than regular input tokens, but cache reads cost significantly less - see [Amazon Bedrock pricing](https://aws.amazon.com/bedrock/pricing/) for model-specific rates.

For complete details on supported models, token requirements, and cache field support, see the [Amazon Bedrock prompt caching documentation](https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html#prompt-caching-models).

For OpenAI models on Amazon Bedrock, which Strands caches with cache points through Converse only on GPT-5.6 and later, and for other known caching gaps, see [Prompt caching](/docs/user-guide/sdk/model-providers/prompt-caching/index.md).

## System Prompt Caching

Cache system prompts that remain static across multiple requests. This is useful when your system prompt contains no variables, timestamps, or dynamic content, exceeds the minimum cacheable token threshold for your model, and you make multiple requests with the same system prompt.

With `cache_config``cacheConfig``cache_config` set to the `auto` (or `anthropic`) strategy, Strands caches the system prompt by default: it appends a cache point at the end of the system prompt on every request. Repeated calls with the same static system prefix, including fresh agents that share a system prompt, can then read it from cache. A system prompt that changes on every request never produces a cache read, so the added cache write is a small extra cost with no offsetting saving. Opt out for a dynamic system prompt with `system_prompt_ttl=False``systemPromptTTL: false``system_prompt_ttl(false)`. This disables only the auto-injected system point; tool and message caching are unaffected. A cache point you place by hand anywhere in the system prompt is honored as-is, and Strands does not add a second point.

The auto-injected system cache point inherits the TTL you configured, so setting one `ttl` gives every cache point in the request the same duration. Bedrock requires TTLs to be non-increasing across the tool definitions, the system prompt, and the messages, and rejects a request where a longer TTL follows a shorter one. In Python, TypeScript, and Rust, Strands keeps the order valid for you and logs a warning when it does: a section that inherits `ttl` (or the default) takes on a longer TTL set on a later section, so a 1-hour messages TTL alone caches the tool definitions and the system prompt for an hour too (at the 1-hour write price), and a shorter TTL set on an earlier section lowers the inherited ones. Two TTLs you set yourself in the wrong order, such as a 5-minute tools TTL and a 1-hour messages TTL, raise an error before any request is sent.

Bedrock accepts four cache points per request, across the tool definitions, the system prompt, and the messages. Hand-placed system cache points alongside the automatic tool and message points can go over that. In Python and TypeScript, Strands then drops the earliest points and logs a warning. It always keeps the last point ahead of the conversation, the last one in it, and the last point with a 1-hour TTL, so a 1-hour TTL you set is not lost. Each dropped point’s content is still cached by a later point.

The example below places the cache point by hand for fine-grained control. With `cache_config``cacheConfig``cache_config` you do not need to: the point is added for you.

(( tab "Python" ))
```python
from strands import Agent
from strands.types.content import SystemContentBlock

system_content = [
    SystemContentBlock(
        text="You are a helpful assistant..." * 1600  # Must exceed minimum tokens
    ),
    SystemContentBlock(cachePoint={"type": "default"})
]

# Create an agent with SystemContentBlock array
agent = Agent(system_prompt=system_content)

# First request will cache the system prompt
response1 = agent("Tell me about Python")
print(f"Cache write tokens: {response1.metrics.accumulated_usage.get('cacheWriteInputTokens')}")
print(f"Cache read tokens: {response1.metrics.accumulated_usage.get('cacheReadInputTokens')}")

# Second request will reuse the cached system prompt
response2 = agent("Tell me about JavaScript")
print(f"Cache write tokens: {response2.metrics.accumulated_usage.get('cacheWriteInputTokens')}")
print(f"Cache read tokens: {response2.metrics.accumulated_usage.get('cacheReadInputTokens')}")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
const systemContent = [
  'You are a helpful assistant that provides concise answers. ' +
    'This is a long system prompt with detailed instructions...' +
    '...'.repeat(1600), // needs to be at least 1,024 tokens
  new CachePointBlock({ cacheType: 'default' }),
]

const agent = new Agent({ systemPrompt: systemContent })

// First request will cache the system prompt
let cacheWriteTokens = 0
let cacheReadTokens = 0

for await (const event of agent.stream('Tell me about Python')) {
  if (event.type === 'modelMetadataEvent' && event.usage) {
    cacheWriteTokens = event.usage.cacheWriteInputTokens || 0
    cacheReadTokens = event.usage.cacheReadInputTokens || 0
  }
}
console.log(`Cache write tokens: ${cacheWriteTokens}`)
console.log(`Cache read tokens: ${cacheReadTokens}`)

// Second request will reuse the cached system prompt
for await (const event of agent.stream('Tell me about JavaScript')) {
  if (event.type === 'modelMetadataEvent' && event.usage) {
    cacheWriteTokens = event.usage.cacheWriteInputTokens || 0
    cacheReadTokens = event.usage.cacheReadInputTokens || 0
  }
}
console.log(`Cache write tokens: ${cacheWriteTokens}`)
console.log(`Cache read tokens: ${cacheReadTokens}`)
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::{
    Agent,
    CachePointBlock,
    SystemContentBlock,
};

fn main() -> strands::Result<()> {
    let system_prompt = vec![
        SystemContentBlock::text(
            "You are a helpful assistant...".repeat(1600),
        ),
        CachePointBlock::new().into(),
    ];
    let agent = Agent::builder()
        .system_prompt(system_prompt)
        .build()?;
    let _ = agent;
    Ok(())
}
```
(( /tab "Rust" ))

## Tool Caching

Tool caching allows you to reuse a cached tool definition across multiple requests:

(( tab "Python" ))
Cache the tool definitions with `CacheConfig(tools_ttl=...)`: pass `True` to use the provider default TTL, or a string such as `"1h"` to set the duration. The model-level `cache_tools` parameter is deprecated in favor of `tools_ttl` and still works for existing configurations.

```python
from strands import Agent, tool
from strands.models import BedrockModel, CacheConfig
from strands.vended_tools import notebook

# Cache the tool definitions with CacheConfig(tools_ttl=...)
bedrock_model = BedrockModel(
    model_id="global.anthropic.claude-sonnet-5",
    cache_config=CacheConfig(tools_ttl=True)
)

# Create an agent with the model and tools
agent = Agent(
    model=bedrock_model,
    tools=[notebook]
)
# First request will cache the tools
response1 = agent('Create a notebook named "ideas" and add three project ideas.')
print(f"Cache write tokens: {response1.metrics.accumulated_usage.get('cacheWriteInputTokens')}")
print(f"Cache read tokens: {response1.metrics.accumulated_usage.get('cacheReadInputTokens')}")

# Second request will reuse the cached tools
response2 = agent('Add two more ideas to the "ideas" notebook.')
print(f"Cache write tokens: {response2.metrics.accumulated_usage.get('cacheWriteInputTokens')}")
print(f"Cache read tokens: {response2.metrics.accumulated_usage.get('cacheReadInputTokens')}")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
Setting `cacheConfig` appends a cache point after the tool definitions in each request. The same `cacheConfig` also caches the system prompt and the conversation, and `toolsTTL`, `systemPromptTTL`, and `messagesTTL` control the three independently:

| Configuration | Caches |
| --- | --- |
| `{}` | tool definitions, system prompt, and conversation |
| `{ messagesTTL: false }` | tool definitions and system prompt |
| `{ toolsTTL: false }` | system prompt and conversation |
| `{ systemPromptTTL: false }` | tool definitions and conversation |
| `{ ttl: '1h' }` | all three, with a one-hour TTL |
| `{ ttl: '1h', messagesTTL: '5m' }` | tool definitions and system prompt at one hour, conversation at five minutes |

Pass a TTL to set that duration, or `false` to turn that part off. A `ttl` on `cacheConfig` applies to all three, and each field overrides it for its own part.

```typescript
const bedrockModel = new BedrockModel({
  modelId: 'global.anthropic.claude-sonnet-5',
  cacheConfig: { strategy: 'auto' },
})

const agent = new Agent({
  model: bedrockModel,
  // Add your tools here
})

// First request will cache the tools
let cacheWriteTokens = 0
let cacheReadTokens = 0

for await (const event of agent.stream('What time is it?')) {
  if (event.type === 'modelMetadataEvent' && event.usage) {
    cacheWriteTokens = event.usage.cacheWriteInputTokens || 0
    cacheReadTokens = event.usage.cacheReadInputTokens || 0
  }
}
console.log(`Cache write tokens: ${cacheWriteTokens}`)
console.log(`Cache read tokens: ${cacheReadTokens}`)

// Second request will reuse the cached tools
for await (const event of agent.stream('What is the square root of 1764?')) {
  if (event.type === 'modelMetadataEvent' && event.usage) {
    cacheWriteTokens = event.usage.cacheWriteInputTokens || 0
    cacheReadTokens = event.usage.cacheReadInputTokens || 0
  }
}
console.log(`Cache write tokens: ${cacheWriteTokens}`)
console.log(`Cache read tokens: ${cacheReadTokens}`)
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
`CacheConfig` controls tool, system prompt, and message caching independently. Pass `false` to disable a section or a TTL such as `"1h"` to override it.

```rust
use strands::models::bedrock::BedrockModel;
use strands::models::CacheConfig;

fn main() {
    let cache = CacheConfig::builder()
        .tools_ttl(true)
        .build();
    let model = BedrockModel::builder()
        .model_id("global.anthropic.claude-sonnet-5")
        .cache_config(cache)
        .build();
    let _ = model;
}
```
(( /tab "Rust" ))

## Messages Caching

Messages caching allows you to reuse cached conversation context across multiple requests. By default, message caching is not enabled. To enable it, choose Option A for automatic cache management in agent workflows, or Option B for manual control over cache placement.

The two compose. With automatic placement enabled, a cache point you place yourself in the last user message is kept where you put it, and automatic placement is suspended for that message. Cache points you place in earlier messages are removed, so they never accumulate one per turn.

Place your cache point *ahead* of content that changes on every call, such as retrieved context or a timestamp. A cache point after that content puts it inside the cached prefix, so every request writes a new entry and none ever reads one. Bedrock also needs something ahead of the point to cache: a point in the first block of a message is dropped.

**Option A: Automatic Cache Strategy (Claude and Amazon Nova models)**

Enable automatic cache point management for agent workflows with multi-turn conversations. On Claude, Strands places a cache point at the end of the last user message to maximize cache hits without manual management. Amazon Nova uses the placement rules below. The same `cache_config``cacheConfig``cache_config` also caches the system prompt by default. See [System Prompt Caching](#system-prompt-caching). A multi-turn conversation therefore reuses both the static system prefix and the accumulated conversation context.

(( tab "Python" ))
```python
from strands import Agent, tool
from strands.models import BedrockModel, CacheConfig

@tool
def web_search(query: str) -> str:
    """Search the web for information."""
    return f"""
    Search results for '{query}':
    1. Comprehensive Guide - [Long article with detailed explanations...]
    2. Research Paper - [Detailed findings and methodology...]
    3. Stack Overflow - [Multiple answers and code snippets...]
    """

model = BedrockModel(
    model_id="global.anthropic.claude-sonnet-5",
    cache_config=CacheConfig(strategy="auto")
)
agent = Agent(model=model, tools=[web_search])

# Agent call with tool uses - cache write and read occur as context accumulates
response1 = agent("Search for Python async patterns, then compare with error handling")
print(f"Cache write tokens: {response1.metrics.accumulated_usage.get('cacheWriteInputTokens')}")
print(f"Cache read tokens: {response1.metrics.accumulated_usage.get('cacheReadInputTokens')}")

# Follow-up reuses cached context from previous conversation
response2 = agent("Summarize the key differences")
print(f"Cache write tokens: {response2.metrics.accumulated_usage.get('cacheWriteInputTokens')}")
print(f"Cache read tokens: {response2.metrics.accumulated_usage.get('cacheReadInputTokens')}")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
const bedrockModel = new BedrockModel({
  modelId: 'global.anthropic.claude-sonnet-5',
  cacheConfig: { strategy: 'auto' },
})

const agent = new Agent({ model: bedrockModel })

// Agent call - cache write and read occur as context accumulates
let cacheWriteTokens = 0
let cacheReadTokens = 0

for await (const event of agent.stream(
  'Search for Python async patterns, then compare with error handling'
)) {
  if (event.type === 'modelMetadataEvent' && event.usage) {
    cacheWriteTokens = event.usage.cacheWriteInputTokens || 0
    cacheReadTokens = event.usage.cacheReadInputTokens || 0
  }
}
console.log(`Cache write tokens: ${cacheWriteTokens}`)
console.log(`Cache read tokens: ${cacheReadTokens}`)

// Follow-up reuses cached context from previous conversation
for await (const event of agent.stream('Summarize the key differences')) {
  if (event.type === 'modelMetadataEvent' && event.usage) {
    cacheWriteTokens = event.usage.cacheWriteInputTokens || 0
    cacheReadTokens = event.usage.cacheReadInputTokens || 0
  }
}
console.log(`Cache write tokens: ${cacheWriteTokens}`)
console.log(`Cache read tokens: ${cacheReadTokens}`)
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::models::bedrock::BedrockModel;
use strands::models::{CacheConfig, CacheStrategy};
use strands::Agent;

fn main() -> strands::Result<()> {
    let cache = CacheConfig::builder()
        .strategy(CacheStrategy::Auto)
        .build();
    let model = BedrockModel::builder()
        .model_id("global.anthropic.claude-sonnet-5")
        .cache_config(cache)
        .build();
    let agent = Agent::builder()
        .model(model)
        .build()?;
    let _ = agent;
    Ok(())
}
```
(( /tab "Rust" ))

The `messages_ttl``messagesTTL``messages_ttl` option controls this cache point: set it to `False` (`false`) to turn it off, or to a TTL string such as `"5m"` to set its duration. Left unset, it takes the duration from `ttl`.

> **Note**: Cache misses occur if you intentionally modify past conversation context (e.g., summarization or editing previous messages). See [Features that change the cached prefix](/docs/user-guide/sdk/model-providers/prompt-caching/index.md#features-that-change-the-cached-prefix) for the Strands features that do this by design.

**Amazon Nova**: Nova reads a cache entry only at a position that an earlier request marked. It also takes a cache point only directly after text, takes none on tool definitions, and takes no TTL, so `tools_ttl``toolsTTL``tools_ttl` has no effect and a TTL duration is ignored. Setting `system_prompt_ttl``systemPromptTTL``system_prompt_ttl` or `messages_ttl``messagesTTL``messages_ttl` to `False` (`false`) still turns that part off. Strands therefore places Nova’s conversation cache points differently:

-   A cache point goes after the last text block of each of the last three user messages that have text, so a new turn repeats the positions the previous turn wrote. During a tool loop the points stay where they are.
-   A cache point you place in the last user message counts as one of the three. Nova takes it only directly after text, so it moves back to the nearest text block ahead of it, or is replaced by automatic placement when no text is ahead of it.
-   Bedrock accepts four cache points per request and the system prompt’s count against them. With more than one cache point in the system prompt, the conversation gets fewer; with four, it gets none and a cache point you placed in the last user message is dropped.
-   On a cross-region inference profile (for example `us.amazon.nova-pro-v1:0`), a request only reads entries written in the region that serves it, so some follow-up turns miss the cache. An in-region model ID reads on every turn.

**OpenAI GPT-5.6 and later**: the SDK places cache points for these models with the same rules as Nova. See [OpenAI models on the Converse API](/docs/user-guide/sdk/model-providers/prompt-caching/index.md#openai-models-on-the-converse-api).

**Option B: Manual Cache Points**

Place cache points explicitly at specific locations in your conversation when you need fine-grained control over cache placement based on your workload characteristics. This is useful for static use cases with repeated query patterns where you want to cache only up to a specific point. For agent loops or multi-turn conversations with manual cache control, use [Hooks](https://strandsagents.com/latest/documentation/docs/api-reference/python/hooks/events/) to dynamically control cache points based on specific events.

(( tab "Python" ))
```python
from strands import Agent

messages = [
    {
        "role": "user",
        "content": [
            {"text": """Here is a technical document:
            [Long document content with multiple sections covering architecture,
            implementation details, code examples, and best practices spanning
            over 1000 tokens...]"""},
            {"cachePoint": {"type": "default"}}  # Cache only up to this point
        ]
    }
]

agent = Agent(messages=messages)

# First request writes the document to cache
response1 = agent("Summarize the key points from the document")
print(f"Cache write tokens: {response1.metrics.accumulated_usage.get('cacheWriteInputTokens')}")
print(f"Cache read tokens: {response1.metrics.accumulated_usage.get('cacheReadInputTokens')}")

# Subsequent requests read the cached document
response2 = agent("What are the implementation recommendations?")
print(f"Cache write tokens: {response2.metrics.accumulated_usage.get('cacheWriteInputTokens')}")
print(f"Cache read tokens: {response2.metrics.accumulated_usage.get('cacheReadInputTokens')}")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
const documentBytes = Buffer.from('This is a sample document!')

const userMessage = new Message({
  role: 'user',
  content: [
    new DocumentBlock({
      format: 'txt',
      name: 'example',
      source: { bytes: documentBytes },
    }),
    'Use this document in your response.',
    new CachePointBlock({ cacheType: 'default' }),
  ],
})

const assistantMessage = new Message({
  role: 'assistant',
  content: ['I will reference that document in my following responses.'],
})

const agent = new Agent({
  messages: [userMessage, assistantMessage],
})

// First request will cache the message
let cacheWriteTokens = 0
let cacheReadTokens = 0

for await (const event of agent.stream('What is in that document?')) {
  if (event.type === 'modelMetadataEvent' && event.usage) {
    cacheWriteTokens = event.usage.cacheWriteInputTokens || 0
    cacheReadTokens = event.usage.cacheReadInputTokens || 0
  }
}
console.log(`Cache write tokens: ${cacheWriteTokens}`)
console.log(`Cache read tokens: ${cacheReadTokens}`)

// Second request will reuse the cached message
for await (const event of agent.stream('How long is the document?')) {
  if (event.type === 'modelMetadataEvent' && event.usage) {
    cacheWriteTokens = event.usage.cacheWriteInputTokens || 0
    cacheReadTokens = event.usage.cacheReadInputTokens || 0
  }
}
console.log(`Cache write tokens: ${cacheWriteTokens}`)
console.log(`Cache read tokens: ${cacheReadTokens}`)
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::{
    Agent,
    CachePointBlock,
    ContentBlock,
    Message,
    Role,
};

fn main() -> strands::Result<()> {
    let messages = vec![Message::new(
        Role::User,
        vec![
            ContentBlock::text(
                "Here is a long technical document...",
            ),
            CachePointBlock::new().into(),
        ],
    )];
    let agent = Agent::builder()
        .messages(messages)
        .build()?;
    let _ = agent;
    Ok(())
}
```
(( /tab "Rust" ))

## Cache Metrics

When using prompt caching, Amazon Bedrock provides cache statistics to help you monitor cache performance:

-   `CacheWriteInputTokens`: Number of input tokens written to the cache (occurs on first request with new content)
-   `CacheReadInputTokens`: Number of input tokens read from the cache (occurs on subsequent requests with cached content)

Strands automatically captures these metrics and makes them available:

(( tab "Python" ))
Cache statistics are automatically included in `AgentResult.metrics.accumulated_usage`:

```python
from strands import Agent

agent = Agent()
response = agent("Hello!")

# Access cache metrics
cache_write = response.metrics.accumulated_usage.get('cacheWriteInputTokens', 0)
cache_read = response.metrics.accumulated_usage.get('cacheReadInputTokens', 0)

print(f"Cache write tokens: {cache_write}")
print(f"Cache read tokens: {cache_read}")
```

Cache metrics are also automatically recorded in OpenTelemetry traces when telemetry is enabled.
(( /tab "Python" ))

(( tab "TypeScript" ))
Cache statistics are included in `modelMetadataEvent.usage` during streaming:

```typescript
import { Agent } from '@strands-agents/sdk'

const agent = new Agent()

for await (const event of agent.stream('Hello!')) {
  if (event.type === 'modelMetadataEvent' && event.usage) {
    console.log(`Cache write tokens: ${event.usage.cacheWriteInputTokens || 0}`)
    console.log(`Cache read tokens: ${event.usage.cacheReadInputTokens || 0}`)
  }
}
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Cache statistics are available on the result’s accumulated usage:

```rust
use strands::AgentResult;

fn print_cache_metrics(result: &AgentResult) {
    let usage = result
        .metrics()
        .map(|metrics| &metrics.accumulated_usage);
    let cache_write = usage
        .and_then(|usage| usage.cache_write_input_tokens)
        .unwrap_or_default();
    let cache_read = usage
        .and_then(|usage| usage.cache_read_input_tokens)
        .unwrap_or_default();
    println!("Cache write tokens: {cache_write}");
    println!("Cache read tokens: {cache_read}");
}
```
(( /tab "Rust" ))

## Implementation

### Python

- [harness-sdk/strands-py/src/strands/models/bedrock.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/models/bedrock.py)

### TypeScript

- [harness-sdk/strands-ts/src/models/bedrock.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/models/bedrock.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/models/bedrock/format.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/models/bedrock/format.rs)
- [harness-sdk/strands-rs/strands/src/models/model.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/models/model.rs)
