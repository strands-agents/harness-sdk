# Strands Harness SDK

Start with the agent loop. Choose the model, tools, memory, and context management your application needs.

## Start with the agent loop

Choose a model and register a custom tool. The agent can call it to convert Celsius to Fahrenheit.

### Python

```sh
pip install strands-agents
```

```python
from strands import Agent, tool

@tool
def to_fahrenheit(celsius: float) -> float:
    """Convert Celsius to Fahrenheit."""
    return celsius * 1.8 + 32

agent = Agent(
    model="global.anthropic.claude-sonnet-4-6",
    tools=[to_fahrenheit],
)
agent("Convert 20 degrees Celsius using the tool.")
```

### TypeScript

```sh
npm install @strands-agents/sdk zod
```

```typescript
import { Agent, tool } from '@strands-agents/sdk'
import { z } from 'zod'

const toFahrenheit = tool({
  name: 'to_fahrenheit',
  description: 'Convert Celsius to Fahrenheit.',
  inputSchema: z.object({ celsius: z.number() }),
  callback: ({ celsius }) => celsius * 1.8 + 32,
})

const agent = new Agent({
  model: 'global.anthropic.claude-sonnet-4-6',
  tools: [toFahrenheit],
})
await agent.invoke('Convert 20 degrees Celsius using the tool.')
```

### Rust

```sh
cargo add strands && cargo add tokio --features macros,rt-multi-thread
```

```rust
use strands::models::bedrock::BedrockModel;
use strands::{Agent, tool};

#[tool(description = "Convert Celsius to Fahrenheit.")]
async fn to_fahrenheit(celsius: f64) -> f64 {
    celsius * 1.8 + 32.0
}

#[tokio::main]
async fn main() -> strands::Result<()> {
    let model = BedrockModel::builder()
        .model_id("global.anthropic.claude-sonnet-4-6")
        .build();
    let mut agent = Agent::builder().model(model).tools([ToFahrenheit]).build()?;
    agent.invoke("Convert 20 degrees Celsius using the tool.").await?;
    agent.shutdown().await
}
```

## Capabilities

- **Choose a model provider.** Connect the agent loop to a model provider that fits your application. [Explore model providers](https://strandsagents.com/docs/user-guide/sdk/model-providers/).
- **Give the agent tools.** Write custom tools, attach MCP tools, or use existing integrations. [Explore tools](https://strandsagents.com/docs/user-guide/sdk/tools/).
- **Add long-term memory.** Store and recall information across sessions using a memory store you choose. [Explore memory](https://strandsagents.com/docs/user-guide/sdk/memory/overview/).

## Content

- [The Strands Harness and Harness SDK now support Rust](https://strandsagents.com/blog/strands-agents-rust-harness-sdk/) (Strands Blog, November 30, 2026): The Strands Harness and Harness SDK are now available in Rust as a v0.1.0 developer preview. We built them with Strands Factory, which we're also open sourcing this week.
- [We ran 94,000 trials to measure the cost of harness choice](https://strandsagents.com/blog/we-ran-94000-trials-to-measure-the-cost-of-harness-choice/) (Strands Blog, October 13, 2026): We analyzed 94,000 benchmark trials to measure how harness choice affects token usage, estimated costs, and accuracy with Claude, GPT, and open-weight models.
- [Introducing Strands harness: frontier performance with 32% lower cost on average](https://strandsagents.com/blog/introducing-strands-harness/) (Strands Blog, September 21, 2026): Strands harness is a fully assembled, customizable, state-of-the-art agent you run locally or deploy anywhere.

## Start with Strands Harness SDK

- [Run the quickstart](https://strandsagents.com/docs/user-guide/sdk/quickstart/overview/)
- [Deploy to production](https://strandsagents.com/docs/user-guide/sdk/deploy/operating-agents-in-production/)
- [Explore Strands harness](https://strandsagents.com/harness/)
