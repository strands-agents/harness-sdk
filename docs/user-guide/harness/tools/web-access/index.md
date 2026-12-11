Two default capabilities put the web within the agent’s reach: `web_fetch` reads a specific page, and `web_search` looks things up. Both are on by default.

## web\_fetch

`web_fetch` performs an HTTP GET on a URL, reduces the response to text (stripping HTML to plain content, capped so a huge page does not overwhelm the model), and asks a small, fast summarizer model to answer your prompt over that content. It returns the answer, not the raw page, so a long article never floods the conversation. Fetched content is cached for 15 minutes, so repeated fetches of the same URL are fast while each prompt is answered fresh.

The tool takes a `url` and an optional `prompt`. With a prompt, the summarizer answers over the page; leave the prompt empty and it returns the page text verbatim instead. Only `http` and `https` URLs are allowed.

A binary or undecodable response (an image, a PDF) never reaches a model: with or without a prompt, the tool returns a short marker such as `[binary image/png, 48,213 bytes; not shown]` (`[undecodable text/...]` for `text/*` types).

### The summarizer model

By default the summarizer runs on the small, fast model for the main agent’s provider, so its credentials line up with the main model (on Amazon Bedrock, the summarizer follows the main model’s family, Anthropic-on-Bedrock or OpenAI-on-Bedrock). Override the `web_fetch` built-in’s model; it accepts the same model forms as the main agent:

(( tab "Strands harness" ))
(( tab "Python" ))
```python
from strands_harness import create_harness

agent = create_harness(builtin_tools={"web_fetch": {"model": "bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0"}})
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { createHarness } from '@strands-agents/harness'

const agent = await createHarness({
  builtinTools: { web_fetch: { model: 'bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0' } },
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands_harness::{BuiltinToolsConfig, HarnessAgentOptions, WebFetchConfig, create_harness};

let web_fetch = WebFetchConfig::builder()
    .model("bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0")
    .build();
let tools = BuiltinToolsConfig::builder().web_fetch(web_fetch).build();
let _agent = create_harness(HarnessAgentOptions::builder().builtin_tools(tools).build()).await?;
```
(( /tab "Rust" ))
(( /tab "Strands harness" ))

(( tab "SDK" ))
(( tab "Python" ))
```python
# pip install strands-agents
from strands import Agent
from strands.vended_tools import web_fetch

# No summarizer-model override in the Strands Harness SDK; web_fetch returns page text
agent = Agent(tools=[web_fetch])
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
// npm install @strands-agents/sdk
import { Agent } from '@strands-agents/sdk'
import { httpRequest } from '@strands-agents/sdk/vended-tools/http-request'

// No web_fetch or summarizer model; httpRequest returns raw HTTP
const agent = new Agent({ tools: [httpRequest] })
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use std::sync::Arc;

use strands::Agent;
use strands::models::Model;
use strands::models::bedrock::BedrockModel;
use strands::vended_tools::web_fetch::{MakeWebFetchOptions, make_web_fetch};

let analyst = Arc::new(
    BedrockModel::builder()
        .model_id("global.anthropic.claude-haiku-4-5-20251001-v1:0")
        .build(),
) as Arc<dyn Model>;
let fetch = make_web_fetch(MakeWebFetchOptions::builder().model(analyst).build())?;
let _agent = Agent::builder().tools([fetch]).build()?;
```
(( /tab "Rust" ))
(( /tab "SDK" ))

## web\_search

`web_search` lets the agent look things up while it answers. It isn’t a separate tool: it turns on provider-native search when the selected model supports it.

(( tab "Python" ))
OpenAI, Anthropic, Google, and GPT-5, GPT-6, and Daybreak models on `bedrock-mantle` provide native search. Other Amazon Bedrock models use [Amazon Bedrock AgentCore web search](https://docs.aws.amazon.com/bedrock-agentcore/latest/APIReference/API_InvokeWebSearch.html). It runs with your AWS credentials and is billed to your account, so your role needs `bedrock-agentcore:InvokeWebSearch`.

For other models, the harness logs a message and builds the agent without search. Explicitly selecting `web_search` makes that unsupported configuration fail during construction.
(( /tab "Python" ))

(( tab "TypeScript" ))
OpenAI, Anthropic, Google, and GPT-5, GPT-6, and Daybreak models on `bedrock-mantle` provide native search. Other Amazon Bedrock models use [Amazon Bedrock AgentCore web search](https://docs.aws.amazon.com/bedrock-agentcore/latest/APIReference/API_InvokeWebSearch.html). It runs with your AWS credentials and is billed to your account, so your role needs `bedrock-agentcore:InvokeWebSearch`.

For other models, the harness logs a message and builds the agent without search. Explicitly selecting `web_search` makes that unsupported configuration fail during construction.
(( /tab "TypeScript" ))

(( tab "Rust" ))
OpenAI, Anthropic, and GPT-5, GPT-6, and Daybreak models on `bedrock-mantle` provide native search. An Amazon Bedrock model string without native search uses [Amazon Bedrock AgentCore web search](https://docs.aws.amazon.com/bedrock-agentcore/latest/APIReference/API_InvokeWebSearch.html). It runs with your AWS credentials and is billed to your account, so your role needs `bedrock-agentcore:InvokeWebSearch`.

AgentCore selection depends on the model string. A pre-built model or model router does not expose enough provider information for the harness to add AgentCore search; use a model string or select Exa. Explicitly selecting `web_search` makes an unsupported configuration fail during construction.
(( /tab "Rust" ))

To search with those models anyway, select Exa for the `web_search` built-in. The harness then searches through [Exa](https://exa.ai) instead, on any model, including ones with their own search. No setup is needed to get started, and setting `EXA_API_KEY` lifts the free tier’s rate limit. Exa is a third party, so every search query is sent to Exa and handled under its terms; weigh that before using it for sensitive work. You can also connect the MCP server of your preferred search provider instead; see [connect MCP servers](/docs/user-guide/harness/configure/mcp-servers/index.md).

## Selecting them

Both are selected by name through the built-in-tools option. To turn either off, leave it out of a pinned list or disable its entry in the per-tool configuration; see [add tools and instructions](/docs/user-guide/harness/configure/tools-and-instructions/index.md) for how selection works. To change the summarizer model, see [choose a model and reasoning](/docs/user-guide/harness/configure/model/index.md).

## Implementation

### Python

- [harness-sdk/harness-py/src/strands_harness/tools/web_fetch.py](https://github.com/strands-agents/harness-sdk/blob/main/harness-py/src/strands_harness/tools/web_fetch.py)
- [harness-sdk/harness-py/src/strands_harness/models.py](https://github.com/strands-agents/harness-sdk/blob/main/harness-py/src/strands_harness/models.py)

### TypeScript

- [harness-sdk/harness-ts/src/tools/web-fetch.ts](https://github.com/strands-agents/harness-sdk/blob/main/harness-ts/src/tools/web-fetch.ts)

### Rust

- [harness-sdk/harness-rs/strands-harness/src/tools/web_fetch.rs](https://github.com/strands-agents/harness-sdk/blob/main/harness-rs/strands-harness/src/tools/web_fetch.rs)
