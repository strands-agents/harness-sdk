Strands harness runs on current models across Amazon Bedrock, Anthropic, and OpenAI, plus Google in Python and TypeScript, and uses Amazon Bedrock by default. Pass `model` to pick another model, and pass `effort` to change how hard the agent reasons. Both are single arguments that work the same across providers.

## Point Strands harness at a model

You pick a model by passing `model`, which accepts three forms: a `provider/name` string, a bare Amazon Bedrock model id, or a ready-made Strands `Model` instance.

(( tab "Python" ))
Provider aliases include `bedrock`, `bedrock-mantle`, `anthropic`, `openai`, `google`, `ollama`, and `litellm`.
(( /tab "Python" ))

(( tab "TypeScript" ))
Provider aliases include `bedrock`, `bedrock-mantle`, `anthropic`, `openai`, `google`, `ollama`, and `litellm`.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Provider aliases include `bedrock`, `bedrock-mantle`, `anthropic`, and `openai`. The default Cargo features enable all four providers, plus MCP, Cedar, and the Monty worker.

Keep default features unless you are deliberately removing optional capabilities. If you disable them, enable the provider and every harness capability your application uses:

```bash
cargo add strands-harness --no-default-features \
  --features openai,mcp,cedar,monty-pool
```

A model string whose provider feature is disabled fails during harness construction and names the feature to enable. The `mantle` feature also enables `openai`.
(( /tab "Rust" ))

A string with no provider prefix is treated as a bare Amazon Bedrock id. On `bedrock`, Claude models run through the Anthropic Messages API with Anthropic’s Bedrock client; they get Anthropic API features that Converse does not expose. Every other Amazon Bedrock model uses Converse.

(( tab "Strands harness" ))
(( tab "Python" ))
```python
from strands_harness import create_harness

agent = create_harness(model="openai/gpt-5.6-sol")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { createHarness } from '@strands-agents/harness'

const agent = await createHarness({ model: 'openai/gpt-5.6-sol' })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands_harness::{HarnessAgentOptions, create_harness};

let _agent = create_harness(
    HarnessAgentOptions::builder()
        .model("openai/gpt-5.6-sol")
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

agent = Agent(model="global.anthropic.claude-sonnet-5")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'

const agent = new Agent({ model: 'global.anthropic.claude-sonnet-5' })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::Agent;

let _agent = Agent::builder()
    .model("global.anthropic.claude-sonnet-4-6")
    .build()?;
```
(( /tab "Rust" ))
(( /tab "SDK" ))

For a provider Strands harness does not have an alias for, or for a model you have already configured (custom endpoint, credentials, request fields), build the `Model` instance yourself and pass it. Strands harness uses it as-is:

(( tab "Python" ))
```python
from strands.models import BedrockModel
from strands_harness import create_harness

model = BedrockModel(model_id="global.anthropic.claude-opus-5-5", region_name="us-west-2")
agent = create_harness(model=model)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { BedrockModel } from '@strands-agents/sdk'
import { createHarness } from '@strands-agents/harness'

const model = new BedrockModel({ modelId: 'global.anthropic.claude-opus-5-5' })
const agent = await createHarness({ model })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::models::bedrock::BedrockModel;
use strands_harness::{HarnessAgentOptions, create_harness};

let model = BedrockModel::builder()
    .model_id("global.anthropic.claude-opus-4-6-v1")
    .region("us-west-2")
    .build();
let _agent = create_harness(
    HarnessAgentOptions::builder().model(model).build(),
)
.await?;
```
(( /tab "Rust" ))

An unknown provider prefix fails at construction with the list of supported providers, so a typo surfaces immediately rather than as a request error later.

## Set reasoning effort

`effort` maps one reasoning level onto whatever each provider’s API expects:

-   `auto` (the default) uses the level the model’s vendor runs it at in its own harness (Claude Code, Codex, or Gemini CLI), taken from the [shared model info](https://github.com/strands-agents/harness-sdk/blob/main/shared/model-info.json): `medium` on Claude Opus 5.5, `high` on Opus 5, and `low` on GPT-6.1 Sol. A model without a vendor default gets `high`.
-   `minimal`, `low`, `medium`, `high`, `xhigh`, and `max` set it explicitly.
-   `off` turns reasoning off.

(( tab "Strands harness" ))
(( tab "Python" ))
```python
from strands_harness import create_harness

agent = create_harness(model="anthropic/claude-opus-5-5", effort="high")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { createHarness } from '@strands-agents/harness'

const agent = await createHarness({ model: 'anthropic/claude-opus-5-5', effort: 'high' })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands_harness::{
    Effort, HarnessAgentOptions, create_harness,
};

let _agent = create_harness(
    HarnessAgentOptions::builder()
        .model("anthropic/claude-opus-5")
        .effort(Effort::High)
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
from strands.models import BedrockModel

bedrock_model = BedrockModel(
    model_id="global.anthropic.claude-sonnet-5",
    additional_request_fields={"output_config": {"effort": "high"}},
)
agent = Agent(model=bedrock_model)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, BedrockModel } from '@strands-agents/sdk'

const bedrockModel = new BedrockModel({
  modelId: 'global.anthropic.claude-sonnet-5',
  additionalRequestFields: { output_config: { effort: 'high' } },
})
const agent = new Agent({ model: bedrockModel })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use serde_json::json;
use strands::{Agent, models::bedrock::BedrockModel};

let _agent = Agent::builder()
    .model(
        BedrockModel::builder()
            .model_id("global.anthropic.claude-sonnet-5")
            .additional_request_fields(json!({ "output_config": { "effort": "high" } }))
            .build(),
    )
    .build()?;
```
(( /tab "Rust" ))
(( /tab "SDK" ))

A level a provider does not accept fails at construction rather than mid-request. Some providers accept finer levels (for example `minimal` or `xhigh`). Strands harness validates against the resolved provider and model, so use the levels the provider documents for your model.

Reasoning does not apply to a pre-built `Model` instance: configure reasoning on the instance itself when you pass one.

## Note on web search and caching

Two model-level features follow from the provider you pick.

(( tab "Python" ))
Native `web_search` works on OpenAI, Anthropic, Google, and GPT-5, GPT-6, and Daybreak models on `bedrock-mantle`. The harness configures prompt caching on Amazon Bedrock, Anthropic, OpenAI, and `bedrock-mantle`. Google and LiteLLM cache automatically; Ollama does not support prompt caching.
(( /tab "Python" ))

(( tab "TypeScript" ))
Native `web_search` works on OpenAI, Anthropic, Google, and GPT-5, GPT-6, and Daybreak models on `bedrock-mantle`. The harness configures prompt caching on Amazon Bedrock, Anthropic, OpenAI, and `bedrock-mantle`. Google and LiteLLM cache automatically; Ollama does not support prompt caching.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Native `web_search` works on OpenAI, Anthropic, and supported models on `bedrock-mantle`. The harness configures prompt caching for every supported provider.
(( /tab "Rust" ))

Both are covered where you enable them: [web access](/docs/user-guide/harness/tools/web-access/index.md) and [manage context and caching](/docs/user-guide/harness/configure/context-and-caching/index.md).

For the full option list, see the [configuration reference](/docs/user-guide/harness/reference/configuration/index.md).

## Implementation

### Python

- [harness-sdk/harness-py/src/strands_harness/models.py](https://github.com/strands-agents/harness-sdk/blob/main/harness-py/src/strands_harness/models.py)
- [harness-sdk/harness-py/src/strands_harness/defaults.py](https://github.com/strands-agents/harness-sdk/blob/main/harness-py/src/strands_harness/defaults.py)

### TypeScript

- [harness-sdk/harness-ts/src/models.ts](https://github.com/strands-agents/harness-sdk/blob/main/harness-ts/src/models.ts)

### Rust

- [harness-sdk/harness-rs/strands-harness/src/models.rs](https://github.com/strands-agents/harness-sdk/blob/main/harness-rs/strands-harness/src/models.rs)
