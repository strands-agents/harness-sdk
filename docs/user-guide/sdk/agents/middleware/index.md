Middleware is a mechanism for wrapping stages of an agent to influence or change how the agent executes. A middleware handler can transform what goes into a model call or tool execution, transform what comes back, or wrap the whole operation to retry it, cache it, reroute it, or skip it entirely.

Reach for middleware when you need to control the flow of a stage, and use [hooks](/docs/user-guide/sdk/agents/hooks/index.md) to observe and react to lifecycle events. Middleware is the right tool when you want to wrap a stage and decide whether, and how many times, it runs: retry on a throttle, serve a cached response, or hold a tool call for human approval.

## Stages and phases

A stage is an interception point in the agent run. Each stage has a context (what goes in) and a result (what comes back), and its handlers can transform either one.

### Available stages

(( tab "Python" ))
| Stage | Wraps | Context | Result |
| --- | --- | --- | --- |
| [`InvokeModelStage`](/docs/api/python/strands.middleware.stages#InvokeModelStage) | A single model call | [`InvokeModelContext`](/docs/api/python/strands.middleware.stages#InvokeModelContext) | [`InvokeModelResult`](/docs/api/python/strands.middleware.stages#InvokeModelResult) |
| [`ExecuteToolStage`](/docs/api/python/strands.middleware.stages#ExecuteToolStage) | A single tool call | [`ExecuteToolContext`](/docs/api/python/strands.middleware.stages#ExecuteToolContext) | [`ExecuteToolResult`](/docs/api/python/strands.middleware.stages#ExecuteToolResult) |
(( /tab "Python" ))

(( tab "TypeScript" ))
| Stage | Wraps | Context | Result |
| --- | --- | --- | --- |
| [`InvokeModelStage`](/docs/api/typescript/InvokeModelStage/index.md) | A single model call | [`InvokeModelContext`](/docs/api/typescript/InvokeModelContext/index.md) | [`InvokeModelResult`](/docs/api/typescript/InvokeModelResult/index.md) |
| [`ExecuteToolStage`](/docs/api/typescript/ExecuteToolStage/index.md) | A single tool call | [`ExecuteToolContext`](/docs/api/typescript/ExecuteToolContext/index.md) | [`ExecuteToolResult`](/docs/api/typescript/ExecuteToolResult/index.md) |
(( /tab "TypeScript" ))

(( tab "Rust" ))
| Stage | Wraps | Context | Result |
| --- | --- | --- | --- |
| `InvokeModelStage` | One model call | `InvokeModelContext` | `InvokeModelResult` |
| `ExecuteToolStage` | One tool call | `ExecuteToolContext` | `ExecuteToolResult` |
(( /tab "Rust" ))

Tool execution also supports [human-in-the-loop interrupts](#gating-tool-execution-on-human-approval).

### Phases

Each stage exposes three phases, and every phase runs in the same fixed order no matter what order you register handlers in:

-   **Input** transforms the context before the stage runs.
-   **Wrap** is the full wrap: the handler receives the context and a `next` function, and decides when (and whether) to call it. Calling `next` zero times short-circuits the stage, once passes it through, and more than once retries it.
-   **Output** transforms the result after the stage runs. The handler receives and returns the stage’s result type (`InvokeModelResult` or `ExecuteToolResult`).

Input transforms the context, Wrap wraps the stage (whose work runs inside it), and Output transforms the result on the way back out.

```mermaid
flowchart LR
  BH["Before hook"] --> IN["Input: transform context"]
  IN --> WB["Wrap: before next"]
  WB --> T["Stage runs"]
  T --> WA["Wrap: after next"]
  WA --> OUT["Output: transform result"]
  OUT --> AH["After hook"]
```

## Middleware registration

Register a handler with `agent.add_middleware()``agent.addMiddleware()``agent.add_middleware()`, passing a stage token for the Wrap phase or a phase sub-token for a pure transform.

Transform the context before the model runs with the Input phase:

(( tab "Python" ))
```python
from strands import Agent
from strands.middleware import InvokeModelStage

agent = Agent()

def be_concise(context):
    return context.replace(system_prompt="Be concise.")

agent.add_middleware(InvokeModelStage.Input, be_concise)
```

Treat the context as immutable: use its `replace()` method to produce a modified copy rather than mutating it in place.
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, InvokeModelStage } from '@strands-agents/sdk'

const agent = new Agent()

agent.addMiddleware(InvokeModelStage.Input, (context) => ({
  ...context,
  systemPrompt: 'Be concise.',
}))
```

The context is read-only, so return a modified copy with object spread rather than mutating it in place.
(( /tab "TypeScript" ))

(( tab "Rust" ))
The Rust examples on this page use these direct dependencies:

```bash
cargo add futures serde_json
cargo add tokio --features time
```

```rust
use strands::Agent;
use strands::middleware::InvokeModelStage;

fn agent() -> strands::Result<Agent> {
    let agent = Agent::builder().build()?;
    agent.add_middleware(InvokeModelStage::input(
        |mut context| async move {
            context.system_prompt = Some("Be concise.".into());
            Ok(context)
        },
    ));
    Ok(agent)
}
```

The context is owned by the handler. Change the copy and return it.
(( /tab "Rust" ))

The new prompt applies to this model call only. `agent.system_prompt``agent.systemPrompt``agent.system_prompt()` is unchanged, so the next call starts from it again.

Transform the result after the model runs with the Output phase:

(( tab "Python" ))
```python
from strands import Agent
from strands.middleware import InvokeModelStage

agent = Agent()

def log_stop_reason(result):
    print(f"model stopped with reason {result.result.stop_reason}")
    return result

agent.add_middleware(InvokeModelStage.Output, log_stop_reason)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, InvokeModelStage } from '@strands-agents/sdk'

const agent = new Agent()

agent.addMiddleware(InvokeModelStage.Output, (result) => {
  console.log(`model stopped with reason ${result.result.stopReason}`)
  return result
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use strands::Agent;
use strands::middleware::InvokeModelStage;

fn agent() -> strands::Result<Agent> {
    let agent = Agent::builder().build()?;
    agent.add_middleware(InvokeModelStage::output(
        |result| async move {
            println!(
                "model stopped with reason {}",
                result.result.stop_reason,
            );
            Ok(result)
        },
    ));
    Ok(agent)
}
```
(( /tab "Rust" ))

For full control, register a Wrap handler on the bare stage token. It is an async generator: stream events through, and hand back the stage result as the generator’s final value.

(( tab "Python" ))
```python
import time
from strands import Agent
from strands.middleware import InvokeModelStage

agent = Agent()

async def timing(context, next_fn):
    start = time.monotonic()
    async for event in next_fn(context):
        yield event
    print(f"model call took {time.monotonic() - start:.2f}s")

agent.add_middleware(InvokeModelStage, timing)
```

An async generator cannot return a value, so the stage result is an event in the stream: a [`ModelStopReason`](/docs/api/python/strands.types.events#ModelStopReason) for a model call, a [`ToolResultEvent`](/docs/api/python/strands.types.events#ToolResultEvent) for a tool call. The agent picks it out by type, so a handler may yield its own events before or after it.
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, InvokeModelStage } from '@strands-agents/sdk'

const agent = new Agent()

agent.addMiddleware(InvokeModelStage, async function* (context, next) {
  const start = Date.now()
  const result = yield* next(context)
  console.log(`model call took ${Date.now() - start}ms`)
  return result
})
```

The result is the value the generator returns via `yield* next(context)`. Registration returns a cleanup function; call it to remove the handler.
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use std::time::Instant;

use strands::Agent;
use strands::middleware::InvokeModelStage;

fn agent() -> strands::Result<Agent> {
    let agent = Agent::builder().build()?;
    agent.add_middleware(InvokeModelStage::wrap(
        |context, next| {
            let started = Instant::now();
            next.call(context).map_result(move |result| async move {
                println!("model call took {:?}", started.elapsed());
                result
            })
        },
    ));
    Ok(agent)
}
```

`StageStream::map_result()` forwards every stream event and transforms only the final stage result. Registration returns a `MiddlewareCleanup`; call `remove()` to unregister the handler.
(( /tab "Rust" ))

## Retrying, caching, and short-circuiting

The Wrap phase controls how often the stage runs, which is what makes retries, caches, and short-circuits possible. Call `next` again to retry:

(( tab "Python" ))
```python
import asyncio
from strands import Agent
from strands.middleware import InvokeModelStage
from strands.types.exceptions import ModelThrottledException

agent = Agent()

async def retry_on_throttle(context, next_fn):
    for attempt in range(3):
        try:
            async for event in next_fn(context):
                yield event
            return
        except ModelThrottledException:
            if attempt == 2:
                raise
            await asyncio.sleep(2 ** attempt)

agent.add_middleware(InvokeModelStage, retry_on_throttle)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, InvokeModelStage, ModelThrottledError } from '@strands-agents/sdk'

const agent = new Agent()

agent.addMiddleware(InvokeModelStage, async function* (context, next) {
  for (let attempt = 0; ; attempt++) {
    try {
      return yield* next(context)
    } catch (error) {
      if (!(error instanceof ModelThrottledError) || attempt >= 2) throw error
      await new Promise((resolve) => setTimeout(resolve, 2 ** attempt * 1000))
    }
  }
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use std::time::Duration;

use futures::StreamExt;
use strands::{Agent, Error};
use strands::middleware::{
    InvokeModelStage,
    MiddlewareError,
    StageItem,
    StageStream,
};

fn agent() -> strands::Result<Agent> {
    let agent = Agent::builder()
        .retry_strategy(Vec::new())
        .build()?;
    agent.add_middleware(InvokeModelStage::wrap(
        |context, next| {
            let stream = next.call(context.clone());
            let state = (0_u32, context, next, stream);
            StageStream::new(futures::stream::unfold(
                state,
                |(
                    mut attempt,
                    context,
                    next,
                    mut stream,
                )| async move {
                    loop {
                        let item = stream.next().await?;
                        let throttled = matches!(
                            &item,
                            StageItem::Done(Err(
                                MiddlewareError::Error(
                                    Error::ModelThrottled(_),
                                ),
                            ))
                        );
                        if throttled && attempt < 2 {
                            let delay =
                                Duration::from_secs(2_u64.pow(attempt));
                            tokio::time::sleep(delay).await;
                            attempt += 1;
                            stream = next.call(context.clone());
                            continue;
                        }
                        let state =
                            (attempt, context, next, stream);
                        return Some((item, state));
                    }
                },
            ))
        },
    ));
    Ok(agent)
}
```
(( /tab "Rust" ))

This is an alternative to the agent’s [retry strategy](/docs/user-guide/sdk/agents/retry-strategies/index.md), which already retries throttled model calls with exponential backoff by default. If you use retry middleware instead, disable the strategy so the two don’t stack: the strategy runs outside the middleware chain, so each of its retries runs your middleware again.

To short-circuit, produce a result without calling `next`. A response cache does this: return the stored result on a hit, and only call the model on a miss.

(( tab "Python" ))
```python
import json
from strands import Agent
from strands.middleware import InvokeModelStage, ModelStopReason

agent = Agent()
response_cache = {}

async def cache_responses(context, next_fn):
    key = json.dumps(context.messages, default=str)
    if key in response_cache:
        yield response_cache[key]
        return

    async for event in next_fn(context):
        if isinstance(event, ModelStopReason):
            response_cache[key] = event
        yield event

agent.add_middleware(InvokeModelStage, cache_responses)
```

The `ModelStopReason` event is the model call’s result, so the cache stores that event and yields it back on a hit.
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, InvokeModelStage } from '@strands-agents/sdk'
import type { InvokeModelResult } from '@strands-agents/sdk'

const agent = new Agent()
const responseCache = new Map<string, InvokeModelResult>()

agent.addMiddleware(InvokeModelStage, async function* (context, next) {
  const key = JSON.stringify(context.messages)
  const cached = responseCache.get(key)
  if (cached) return cached

  const result = yield* next(context)
  responseCache.set(key, result)
  return result
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use strands::Agent;
use strands::middleware::{
    InvokeModelResult,
    InvokeModelStage,
    StageStream,
};

fn agent() -> strands::Result<Agent> {
    let cache: Arc<Mutex<HashMap<String, InvokeModelResult>>> =
        Arc::default();
    let agent = Agent::builder().build()?;
    agent.add_middleware(InvokeModelStage::wrap(
        move |context, next| {
            let key = serde_json::to_string(&context.messages)
                .unwrap_or_default();
            if let Some(result) = cache
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .get(&key)
                .cloned()
            {
                return StageStream::from_result(Ok(result));
            }
            let cache = Arc::clone(&cache);
            next.call(context).map_result(move |result| async move {
                if let Ok(value) = &result {
                    cache
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .insert(key, value.clone());
                }
                result
            })
        },
    ));
    Ok(agent)
}
```
(( /tab "Rust" ))

## Routing a call to a different model

The model on the context is per-call and replaceable. Swap it in an Input handler to route a single call to a different model without touching agent state. The model you set also drives the model ID recorded on the call’s trace span. This routes oversized requests to a larger-context model:

(( tab "Python" ))
```python
from strands import Agent
from strands.middleware import InvokeModelStage
from strands.models import BedrockModel

agent = Agent()
large_context_model = BedrockModel(
    model_id="global.anthropic.claude-sonnet-4-6"
)

def route_by_size(context):
    if (context.projected_input_tokens or 0) > 50_000:
        return context.replace(model=large_context_model)
    return context

agent.add_middleware(InvokeModelStage.Input, route_by_size)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, InvokeModelStage, BedrockModel } from '@strands-agents/sdk'

const agent = new Agent()
const largeContextModel = new BedrockModel({
  modelId: 'global.anthropic.claude-sonnet-4-6',
})

agent.addMiddleware(InvokeModelStage.Input, (context) =>
  (context.projectedInputTokens ?? 0) > 50_000
    ? { ...context, model: largeContextModel }
    : context
)
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use std::sync::Arc;

use strands::models::Model;
use strands::models::bedrock::BedrockModel;
use strands::Agent;
use strands::middleware::InvokeModelStage;

fn agent() -> strands::Result<Agent> {
    let large: Arc<dyn Model> = Arc::new(
        BedrockModel::builder()
            .model_id("global.anthropic.claude-sonnet-4-6")
            .build(),
    );
    let agent = Agent::builder().build()?;
    agent.add_middleware(InvokeModelStage::input(
        move |mut context| {
            let large = Arc::clone(&large);
            async move {
                if context.projected_input_tokens.unwrap_or_default()
                    > 50_000
                {
                    context.model = large;
                }
                Ok(context)
            }
        },
    ));
    Ok(agent)
}
```
(( /tab "Rust" ))

## Gating tool execution on human approval

Tool-execution middleware can pause a run and wait for a person, using the context’s `interrupt` method. The first call halts the agent with an [interrupt](/docs/user-guide/sdk/interrupts/index.md); when the caller resumes with a response, the same call returns it. Deny the call by returning an error result, or approve it by passing through to `next`.

(( tab "Python" ))
```python
from strands import Agent
from strands.middleware import ExecuteToolStage, ToolResultEvent

agent = Agent()

async def approval_gate(context, next_fn):
    approval = context.interrupt(
        "approve_tool", reason=f"Run {context.tool_use['name']}?"
    )
    if approval.response != "approved":
        yield ToolResultEvent({
            "toolUseId": context.tool_use["toolUseId"],
            "status": "error",
            "content": [{"text": "Denied by reviewer"}],
        })
        return
    async for event in next_fn(context):
        yield event

agent.add_middleware(ExecuteToolStage, approval_gate)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent, ExecuteToolStage, ToolResultBlock, TextBlock } from '@strands-agents/sdk'

const agent = new Agent()

agent.addMiddleware(ExecuteToolStage, async function* (context, next) {
  const { response } = context.interrupt<string>({
    name: 'approve_tool',
    reason: `Run ${context.toolUse.name}?`,
  })

  if (response !== 'approved') {
    return {
      result: new ToolResultBlock({
        toolUseId: context.toolUse.toolUseId,
        status: 'error',
        content: [new TextBlock('Denied by reviewer')],
      }),
    }
  }
  return yield* next(context)
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
use serde_json::json;
use strands::Agent;
use strands::middleware::{
    ExecuteToolResult,
    ExecuteToolStage,
    StageStream,
};
use strands::{
    InterruptParams,
    ToolResultBlock,
    ToolResultContent,
};

fn agent() -> strands::Result<Agent> {
    let agent = Agent::builder().build()?;
    agent.add_middleware(ExecuteToolStage::wrap(
        |context, next| {
            let reason =
                format!("Run {}?", context.tool_use.name);
            let approval = context.interrupt(
                InterruptParams::new("approve_tool")
                    .with_reason(reason),
            );
            match approval {
                Ok(answer)
                    if answer.response == json!("approved") =>
                {
                    next.call(context)
                }
                Ok(_) => {
                    let result = ToolResultBlock::error(
                        context.tool_use.tool_use_id,
                        vec![ToolResultContent::text(
                            "Denied by reviewer",
                        )],
                    );
                    StageStream::from_result(Ok(
                        ExecuteToolResult::new(result),
                    ))
                }
                Err(error) => {
                    StageStream::from_result(Err(error.into()))
                }
            }
        },
    ));
    Ok(agent)
}
```
(( /tab "Rust" ))

## How middleware relates to hooks

Middleware and [hooks](/docs/user-guide/sdk/agents/hooks/index.md) both extend a running agent, and both can fire on the same stage. The difference is where they sit: hooks fire outside the middleware chain, wrapping it, and they work differently:

-   **Hooks always fire, even when middleware short-circuits.** A cache that returns without calling `next` still triggers the Before and After hooks for that stage, so anything counting calls sees the attempt.
-   **A retry produces one hook pair, not many.** Middleware that calls `next` three times is invisible to hooks, which only see the outermost call and result. If you need per-attempt observability, put that logic in middleware, not a hook.
-   **Hooks change agent state; middleware changes the call.** To give one model call a different system prompt from a hook, you set `agent.system_prompt``agent.systemPrompt``agent.set_system_prompt()` and restore it afterward. Middleware passes a modified context to `next`, and the agent’s own state is never touched.

Trace spans record post-middleware state: the model-invoke span captures the messages, system prompt, and model the call actually used, reflecting every transformation middleware applied on the way in.

## Related pages

- [Tool Executors](/docs/user-guide/sdk/tools/executors/index.md) (2 shared tags)
- [Agent Loop](/docs/user-guide/sdk/agents/agent-loop/index.md) (2 shared tags)
- [Hook events](/docs/user-guide/sdk/agents/hooks-events/index.md) (2 shared tags)
- [Hooks](/docs/user-guide/sdk/agents/hooks/index.md) (2 shared tags)
- [Interrupts](/docs/user-guide/sdk/interrupts/index.md) (2 shared tags)
- [Creating a Custom Model Provider](/docs/user-guide/sdk/model-providers/custom_model_provider/index.md) (1 shared tag)
- [Run tools in the background](/docs/user-guide/sdk/tools/background-tasks/index.md) (1 shared tag)
- [Steering](/docs/user-guide/sdk/agents/interventions/steering/index.md) (2 shared tags)
- [Interventions](/docs/user-guide/sdk/agents/interventions/index.md) (2 shared tags)
- [Production Lifecycle Controls](/docs/user-guide/sdk/agents/lifecycle-controls/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/middleware/stages.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/middleware/stages.py)
- [harness-sdk/strands-py/src/strands/middleware/_registry.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/middleware/_registry.py)
- [harness-sdk/strands-py/src/strands/types/events.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/types/events.py)

### TypeScript

- [harness-sdk/strands-ts/src/middleware/stages.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/middleware/stages.ts)
- [harness-sdk/strands-ts/src/middleware/registry.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/middleware/registry.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/middleware/stages.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/middleware/stages.rs)
- [harness-sdk/strands-rs/strands/src/middleware/registry.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/middleware/registry.rs)
- [harness-sdk/strands-rs/strands/src/middleware/types.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/middleware/types.rs)
