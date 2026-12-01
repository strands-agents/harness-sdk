[OVHcloud AI Endpoints](https://www.ovhcloud.com/en/public-cloud/ai-endpoints/) offers access to a wide range of language models from a European cloud provider, with data sovereignty and GDPR compliance.

OpenAI compatibility

This integration works through the SDK’s built-in [OpenAI provider](/docs/user-guide/sdk/model-providers/openai/index.md) pointed at OVHcloud’s OpenAI-compatible endpoint; there is no separate OVHcloud integration. Compatible endpoints can have quirks that deviate from the exact OpenAI API spec, so some features may behave differently than they do against OpenAI itself.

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
cargo add tokio --features macros,rt-multi-thread
```
(( /tab "Rust" ))

## Usage

Generate an API key in the [OVHcloud Manager](https://ovh.com/manager) under **Public Cloud** > **AI & Machine Learning** > **AI Endpoints** > **API keys**, export it as `OVHCLOUD_API_KEY`, and point the provider at the AI Endpoints endpoint:

(( tab "Python" ))
```python
import os

from strands import Agent
from strands.models.openai import OpenAIModel

model = OpenAIModel(
    client_args={
        # An empty key selects the rate-limited free tier
        "api_key": os.environ.get("OVHCLOUD_API_KEY", ""),
        "base_url": "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1",
    },
    model_id="Meta-Llama-3_3-70B-Instruct",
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
  // A non-empty API key is required; the keyless free tier is not supported
  apiKey: process.env.OVHCLOUD_API_KEY,
  clientConfig: {
    baseURL: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1',
  },
  modelId: 'Meta-Llama-3_3-70B-Instruct',
})

const agent = new Agent({ model })
const response = await agent.invoke('Explain tool calling in one sentence.')
console.log(response)
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::models::openai::{
    OpenAIApi,
    OpenAIClientConfig,
    OpenAIModel,
};
use strands::Agent;

#[tokio::main]
async fn main() -> strands::Result<()> {
    let api_key = std::env::var("OVHCLOUD_API_KEY")
        .expect("OVHCLOUD_API_KEY must be set");
    let client = OpenAIClientConfig::builder()
        .base_url("https://oai.endpoints.kepler.ai.cloud.ovh.net/v1")
        .build();
    let model = OpenAIModel::builder()
        .api(OpenAIApi::Chat)
        .api_key(api_key)
        .client_config(client)
        .model_id("Meta-Llama-3_3-70B-Instruct")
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

Set `OVHCLOUD_API_KEY`; the client requires a non-empty key.
(( /tab "Rust" ))

## Configuration

Two client settings connect the provider to OVHcloud AI Endpoints.

**API key:** Generate it in the [OVHcloud Manager](https://ovh.com/manager).

(( tab "Python" ))
An empty key string selects the rate-limited free tier.
(( /tab "Python" ))

(( tab "TypeScript" ))
Set a non-empty key.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Set a non-empty key.
(( /tab "Rust" ))

**Base URL:** `https://oai.endpoints.kepler.ai.cloud.ovh.net/v1`

Model IDs come from the [AI Endpoints catalog](https://www.ovhcloud.com/en/public-cloud/ai-endpoints/catalog/), for example `Meta-Llama-3_3-70B-Instruct`. For model parameters and other provider options, see the [OpenAI provider](/docs/user-guide/sdk/model-providers/openai/index.md) guide.

## References

-   [OVHcloud AI Endpoints](https://www.ovhcloud.com/en/public-cloud/ai-endpoints/)
-   [OVHcloud AI Endpoints catalog](https://www.ovhcloud.com/en/public-cloud/ai-endpoints/catalog/)
-   [OpenAI provider](/docs/user-guide/sdk/model-providers/openai/index.md)