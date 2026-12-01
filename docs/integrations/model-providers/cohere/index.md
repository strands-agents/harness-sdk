[Cohere](https://cohere.com) provides language models accessible through its OpenAI-compatible Compatibility API.

OpenAI compatibility

This integration works through the SDK’s built-in [OpenAI provider](/docs/user-guide/sdk/model-providers/openai/index.md) pointed at Cohere’s OpenAI-compatible endpoint; there is no separate Cohere integration. Compatible endpoints can have quirks that deviate from the exact OpenAI API spec, so some features may behave differently than they do against OpenAI itself.

Cohere’s Compatibility API rejects the `stream_options` request field. Set it to a null value in the OpenAI provider’s parameters so the SDK omits it from the request.

## Installation

The OpenAI provider is an optional dependency. To install, run:

(( tab "Python" ))
```bash
pip install 'strands-agents[openai]'
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```bash
npm install @strands-agents/sdk openai
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```bash
cargo add strands --features openai
cargo add serde_json
cargo add tokio --features macros,rt-multi-thread
```
(( /tab "Rust" ))

## Usage

Create an [API key](https://dashboard.cohere.com) in the Cohere Dashboard, export it as `COHERE_API_KEY`, and point the provider at the Compatibility API:

(( tab "Python" ))
```python
import os

from strands import Agent
from strands.models.openai import OpenAIModel

model = OpenAIModel(
    client_args={
        "api_key": os.environ["COHERE_API_KEY"],
        "base_url": "https://api.cohere.ai/compatibility/v1",
    },
    model_id="command-a-03-2025",
    # The Compatibility API rejects stream_options; unset the SDK default
    params={"stream_options": None},
)

agent = Agent(model=model)
response = agent("Explain tool calling in one sentence.")
print(response)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'
import { OpenAIModel } from '@strands-agents/sdk/models/openai'

const model = new OpenAIModel({
  api: 'chat',
  apiKey: process.env.COHERE_API_KEY,
  clientConfig: {
    baseURL: 'https://api.cohere.ai/compatibility/v1',
  },
  modelId: 'command-a-03-2025',
  params: {
    stream_options: null,
  },
})

const agent = new Agent({ model })
const response = await agent.invoke('Explain tool calling in one sentence.')
console.log(response)
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use serde_json::json;
use strands::models::openai::{OpenAIApi, OpenAIClientConfig, OpenAIModel};
use strands::Agent;

#[tokio::main]
async fn main() -> strands::Result<()> {
    let api_key =
        std::env::var("COHERE_API_KEY").expect("COHERE_API_KEY must be set");
    let client = OpenAIClientConfig::builder()
        .base_url("https://api.cohere.ai/compatibility/v1")
        .build();
    let model = OpenAIModel::builder()
        .api(OpenAIApi::Chat)
        .api_key(api_key)
        .client_config(client)
        .model_id("command-a-03-2025")
        .params(json!({"stream_options": null}))
        .build()?;
    let mut agent = Agent::builder()
        .model(model)
        .printer(false)
        .build()?;
    let response = agent
        .invoke("Explain tool calling in one sentence.")
        .await?;
    println!("{response}");
    agent.shutdown().await
}
```
(( /tab "Rust" ))

## Configuration

Two client settings connect the provider to Cohere:

-   **API key**: from the [Cohere Dashboard](https://dashboard.cohere.com)
-   **Base URL**: `https://api.cohere.ai/compatibility/v1`

Model IDs come from the [Cohere model catalog](https://docs.cohere.com/docs/models), for example `command-a-plus-05-2026` or `command-a-03-2025`. Keep the `stream_options` override from the usage example in every configuration. For other provider options, see the [OpenAI provider](/docs/user-guide/sdk/model-providers/openai/index.md) guide.

## References

-   [Cohere docs: using the OpenAI SDK](https://docs.cohere.com/docs/compatibility-api)
-   [Cohere API reference](https://docs.cohere.com/reference)
-   [OpenAI provider](/docs/user-guide/sdk/model-providers/openai/index.md)