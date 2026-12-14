Model providers occasionally encounter errors such as rate limits, service unavailability, or network timeouts. By default, the agent retries provider errors automatically with exponential backoff. The `Agent.retry_strategy``Agent.retryStrategy``Agent::builder().retry_strategy()` parameter lets you customize this behavior.

## Default Behavior

Without configuration, agents retry up to 5 times (6 total attempts) with exponential backoff starting at 4 seconds. The sequence below shows the exponential schedule before any configured jitter:

```plaintext
Attempt 1: fails → wait 4s
Attempt 2: fails → wait 8s
Attempt 3: fails → wait 16s
Attempt 4: fails → wait 32s
Attempt 5: fails → wait 64s
Attempt 6: fails → exception raised
```

## Customizing Retry Behavior

To adjust retry parameters, pass a configured strategy to the agent constructor.

(( tab "Python" ))
```python
from strands import Agent, ModelRetryStrategy

agent = Agent(
    retry_strategy=ModelRetryStrategy(
        max_attempts=3,      # Total attempts (including first try)
        initial_delay=2,     # Seconds before first retry
        max_delay=60         # Cap on backoff delay
    )
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
`ModelRetryStrategy` is the abstract base class. Use `DefaultModelRetryStrategy` for the standard configurable strategy:

```typescript
import { Agent, DefaultModelRetryStrategy } from '@strands-agents/sdk'

const agent = new Agent({
  retryStrategy: new DefaultModelRetryStrategy({ maxAttempts: 3 }),
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
The hook example later on this page uses Tokio’s timer API:

```bash
cargo add tokio --features time
```

```rust
use strands::{
    Agent,
    DefaultModelRetryStrategy,
    DefaultModelRetryStrategyOptions,
    RetryStrategy,
};

fn agent() -> strands::Result<Agent> {
    let strategy = DefaultModelRetryStrategy::new(
        DefaultModelRetryStrategyOptions::builder()
            .max_attempts(3)
            .build(),
    )?;
    Agent::builder()
        .retry_strategy(vec![RetryStrategy::model(strategy)])
        .build()
}
```
(( /tab "Rust" ))

### Parameters

(( tab "Python" ))
| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `max_attempts` | `int` | `6` | Total number of attempts including the initial call. Set to `1` to disable retries. |
| `initial_delay` | `float` | `4` | Seconds to wait before the first retry. Subsequent retries double this value. |
| `max_delay` | `float` | `240` | Maximum seconds to wait between retries. Caps the exponential growth. |
| `backoff` | `BackoffStrategy` | `ExponentialBackoff(base_delay=initial_delay, max_delay=max_delay, jitter="none")` | Computes delay between retries. Cannot be combined with `initial_delay` or `max_delay`. See [Backoff Strategies](#backoff-strategies). |
(( /tab "Python" ))

(( tab "TypeScript" ))
`DefaultModelRetryStrategy` accepts:

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `maxAttempts` | `number` | `6` | Total number of attempts including the initial call. Must be `>= 1`. |
| `backoff` | `BackoffStrategy` | `new ExponentialBackoff({ baseMs: 4000, maxMs: 240000 })` | Computes delay between retries. See [Backoff Strategies](#backoff-strategies). |
(( /tab "TypeScript" ))

(( tab "Rust" ))
`DefaultModelRetryStrategyOptions` accepts:

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `max_attempts` | `u32` | `6` | Total attempts, including the initial call. |
| `backoff` | `Arc<dyn BackoffStrategy>` | 4–240s exponential, full jitter | Computes delay. |
| `is_retryable` | `IsRetryable` | Throttling and network errors | Replaces the default error classifier; call the default to extend it. |
(( /tab "Rust" ))

### Backoff Strategies

The delay between retries is delegated to a `BackoffStrategy` passed via the `backoff` parameter. Each SDK ships three built-in strategies:

-   `ExponentialBackoff`: delay grows exponentially with each attempt, capped at a maximum.
-   `LinearBackoff`: delay grows linearly with each attempt, capped at a maximum.
-   `ConstantBackoff`: same delay for every retry.

`ExponentialBackoff` and `LinearBackoff` accept a `jitter` option (`none`, `full`, `equal`, `decorrelated`). Their default is `full` jitter, which spreads concurrent clients across the wait window. `ConstantBackoff` returns the configured delay unchanged.

(( tab "Python" ))
Python backoff strategies take delays in seconds. The default strategy uses `ExponentialBackoff` without jitter, so pass a backoff explicitly to enable jitter. A backoff you construct yourself defaults to `jitter="full"`; pass `jitter="none"` to keep the deterministic default schedule:

```python
from strands import Agent, ExponentialBackoff, ModelRetryStrategy

agent = Agent(
    retry_strategy=ModelRetryStrategy(
        max_attempts=4,
        backoff=ExponentialBackoff(base_delay=2, max_delay=60, jitter="equal"),
    )
)
```

For delay math outside the built-in strategies, implement the `BackoffStrategy` protocol. `next_delay` receives a `BackoffContext` with the 1-based `attempt`, the seconds `elapsed` since the first retryable failure, and the `last_delay`. Unlike TypeScript, `attempt` counts only the failures the strategy itself retries, so retries requested by other hooks do not advance it:

```python
from strands.retry import BackoffContext

class StepBackoff:
    def next_delay(self, context: BackoffContext) -> float:
        return 1 if context.attempt < 3 else 10
```
(( /tab "Python" ))

(( tab "TypeScript" ))
TypeScript backoff strategies take delays in milliseconds. `ExponentialBackoff` is the default.

```typescript
import { Agent, DefaultModelRetryStrategy, ExponentialBackoff } from '@strands-agents/sdk'

const agent = new Agent({
  retryStrategy: new DefaultModelRetryStrategy({
    maxAttempts: 4,
    backoff: new ExponentialBackoff({
      baseMs: 2_000,
      maxMs: 60_000,
      multiplier: 2,
      jitter: 'full',
    }),
  }),
})
```

For delay math outside the built-in strategies, implement the `BackoffStrategy` interface. `nextDelay` receives a `BackoffContext` with the 1-based `attempt`, the `elapsedMs` since the first retryable failure, and the `lastDelayMs`:

```typescript
import {
  Agent,
  DefaultModelRetryStrategy,
  type BackoffContext,
  type BackoffStrategy,
} from '@strands-agents/sdk'

class StepBackoff implements BackoffStrategy {
  nextDelay(ctx: BackoffContext): number {
    return ctx.attempt < 3 ? 1_000 : 10_000
  }
}

const agent = new Agent({
  retryStrategy: new DefaultModelRetryStrategy({ backoff: new StepBackoff() }),
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
The SDK ships `ExponentialBackoff`, `LinearBackoff`, and `ConstantBackoff`. Exponential and linear backoff support `None`, `Full`, `Equal`, and `Decorrelated` jitter through `JitterKind`.

```rust
use std::sync::Arc;
use std::time::Duration;

use strands::{
    Agent,
    DefaultModelRetryStrategy,
    DefaultModelRetryStrategyOptions,
    ExponentialBackoff,
    ExponentialBackoffOptions,
    JitterKind,
    RetryStrategy,
};

fn agent() -> strands::Result<Agent> {
    let backoff = ExponentialBackoff::new(
        ExponentialBackoffOptions::builder()
            .base(Duration::from_secs(2))
            .max(Duration::from_secs(60))
            .multiplier(2.0)
            .jitter(JitterKind::Full)
            .build(),
    );
    let strategy = DefaultModelRetryStrategy::new(
        DefaultModelRetryStrategyOptions::builder()
            .max_attempts(4)
            .backoff(Arc::new(backoff))
            .build(),
    )?;
    Agent::builder()
        .retry_strategy(vec![RetryStrategy::model(strategy)])
        .build()
}
```
(( /tab "Rust" ))

## Disabling Retries

To disable automatic retries entirely:

(( tab "Python" ))
```python
from strands import Agent

agent = Agent(
    retry_strategy=None
)
```

The agent loop still re-asks the model when a response stops for tool use but contains no tool use block. That retry is part of the loop, not the retry strategy.
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'

const agent = new Agent({
  retryStrategy: null,
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```rust
fn agent() -> strands::Result<strands::Agent> {
    strands::Agent::builder()
        .retry_strategy(Vec::new())
        .build()
}
```
(( /tab "Rust" ))

## When Retries Occur

The default strategy retries provider errors that are safe to repeat:

(( tab "Python" ))
The default strategy retries `ModelThrottledException` and `ModelNetworkException`. Other errors propagate immediately unless you expand the retryable set.
(( /tab "Python" ))

(( tab "TypeScript" ))
The default strategy retries `ModelThrottledError` and `ModelNetworkError`. Other errors propagate immediately unless you expand the retryable set.
(( /tab "TypeScript" ))

(( tab "Rust" ))
The default strategy retries `ModelThrottledError` and `ModelNetworkError`. Other errors propagate immediately unless you expand the retryable set.
(( /tab "Rust" ))

To extend or narrow the retryable set, see [Custom Retry Logic](#custom-retry-logic).

## Custom Retry Logic

For more control over retry decisions, such as validating model responses or handling additional error types, you have two options:

1.  Customize or implement a retry strategy to own the full decision shape.
2.  Use a hook on `AfterModelCallEvent` and request a retry with `event.retry = True``event.retry = true``event.set_retry(true)`.

### Subclassing the Retry Strategy

(( tab "Python" ))
To extend or narrow which errors are retryable, subclass `ModelRetryStrategy` and override `is_retryable`. The default implementation retries `ModelThrottledException` and `ModelNetworkException`; `super().is_retryable(exception)` preserves that base behavior so you can opt additional error types in (or specific ones out) without reimplementing the rest of the retry policy.

```python
from strands import Agent, ModelRetryStrategy
from strands.types.exceptions import ModelThrottledException

class MyRetryStrategy(ModelRetryStrategy):
    def is_retryable(self, exception: Exception) -> bool:
        return super().is_retryable(exception) or isinstance(exception, TimeoutError)

agent = Agent(
    retry_strategy=MyRetryStrategy(max_attempts=4, initial_delay=2, max_delay=60)
)
```

For full control over the retry decision, override `compute_retry_decision` and return a `RetryDecision`. It is called only for failed model calls that no other hook has already marked for retry. The override is `async`; the strategy sleeps for the returned `wait` (in seconds) before retrying. The base implementation consumes one attempt from the `max_attempts` budget per retryable failure; an override that returns its own `RetryDecision` without calling `super()` is not bounded by `max_attempts`, so it must enforce its own limit.

```python
from strands import Agent, ModelRetryStrategy
from strands.hooks import AfterModelCallEvent
from strands.retry import RetryDecision

class TimeoutRetryStrategy(ModelRetryStrategy):
    async def compute_retry_decision(self, event: AfterModelCallEvent) -> RetryDecision:
        if isinstance(event.exception, TimeoutError) and event.attempt_count < 3:
            return RetryDecision(retry=True, wait=1)
        return await super().compute_retry_decision(event)

agent = Agent(retry_strategy=TimeoutRetryStrategy())
```

The default policy counts only the failures it retries, so retries requested by other hooks do not consume its `max_attempts` budget.

A retry-strategy instance carries per-turn state and must not be shared across agents. Create a new instance per agent.
(( /tab "Python" ))

(( tab "TypeScript" ))
To extend or narrow which errors are retryable, subclass `DefaultModelRetryStrategy` and override `isRetryable`. The default implementation retries `ModelThrottledError` and `ModelNetworkError`; `super.isRetryable(error)` preserves that behavior while you add or remove specific error types.

```typescript
import { Agent, DefaultModelRetryStrategy } from '@strands-agents/sdk'

class TransientServiceError extends Error {
  readonly name = 'TransientServiceError'
}

// Retry throttles (the default retryable set) plus our own transient error class.
class WiderRetryStrategy extends DefaultModelRetryStrategy {
  protected override isRetryable(error: Error): boolean {
    return super.isRetryable(error) || error instanceof TransientServiceError
  }
}

const agent = new Agent({
  retryStrategy: new WiderRetryStrategy({ maxAttempts: 5 }),
})
```

For full control over the retry decision (custom backoff state, attempt-aware logic), subclass the abstract `ModelRetryStrategy` directly and implement `computeRetryDecision`. The base class handles short-circuits, per-turn state reset, and sleeping between attempts.

A retry-strategy instance carries per-turn state and must not be shared across agents. Create a new instance per agent.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Pass an `IsRetryable` classifier to extend or replace the default retryable set. Call `DefaultModelRetryStrategy::is_default_retryable()` inside the classifier to preserve throttling and network retries:

```rust
use strands::{
    Agent,
    DefaultModelRetryStrategy,
    DefaultModelRetryStrategyOptions,
    Error,
    IsRetryable,
    RetryStrategy,
};

fn agent() -> strands::Result<Agent> {
    let classifier = IsRetryable::new(|error: &Error| {
        DefaultModelRetryStrategy::is_default_retryable(error)
            || error.to_string().contains("transient service error")
    });
    let strategy = DefaultModelRetryStrategy::new(
        DefaultModelRetryStrategyOptions::builder()
            .max_attempts(5)
            .is_retryable(classifier)
            .build(),
    )?;
    Agent::builder()
        .retry_strategy(vec![RetryStrategy::model(strategy)])
        .build()
}
```

A retry-strategy instance carries per-turn state and must not be shared across agents. Create a new instance per agent.
(( /tab "Rust" ))

### Using a Hook

Hooks are simpler when you only need to inspect a model error and request a retry. From an `AfterModelCallEvent` callback, use `event.retry = True``event.retry = true``event.set_retry(true)`. Hooks do not introduce delays automatically; the example below adds a 2-second wait.

(( tab "Python" ))
The `AfterModelCallEvent` exposes `attempt_count` (1-indexed). Use it to bound retry counts without tracking state outside the hook.

```python
import asyncio
from strands import Agent
from strands.hooks import AfterModelCallEvent

MAX_ATTEMPTS = 4

async def maybe_retry(event: AfterModelCallEvent) -> None:
    # Skip if another hook already requested a retry, so delays don't stack.
    if event.retry:
        return
    if event.exception and event.attempt_count < MAX_ATTEMPTS:
        await asyncio.sleep(2.0)
        event.retry = True

agent = Agent(hooks=[maybe_retry])
```
(( /tab "Python" ))

(( tab "TypeScript" ))
The `AfterModelCallEvent` exposes `attemptCount` (1-indexed). Use it to bound retry counts without tracking state outside the hook.

```typescript
import { Agent, AfterModelCallEvent } from '@strands-agents/sdk'

const agent = new Agent({})

let attempts = 0
agent.addHook(AfterModelCallEvent, async (event) => {
  // Skip if another hook already requested a retry, so delays don't stack.
  if (event.retry) return
  if (event.error && attempts < 3) {
    attempts += 1
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    event.retry = true
  }
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
`AfterModelCallEvent::attempt_count()` is 1-indexed. Disable the built-in strategy when the hook should own all retries:

```rust
use std::time::Duration;

use strands::Agent;
use strands::hooks::AfterModelCallEvent;

fn agent() -> strands::Result<Agent> {
    let agent = Agent::builder().retry_strategy(Vec::new()).build()?;
    agent.add_async_hook::<AfterModelCallEvent<'_>>(|event| {
        Box::pin(async move {
            if event.error().is_some() && event.attempt_count() <= 3 {
                tokio::time::sleep(Duration::from_secs(2)).await;
                event.set_retry(true);
            }
            Ok::<(), strands::Error>(())
        })
    });
    Ok(agent)
}
```
(( /tab "Rust" ))

See [Hooks](/docs/user-guide/sdk/agents/hooks/index.md#model-call-retry) for more examples.

## Related pages

- [Production Lifecycle Controls](/docs/user-guide/sdk/agents/lifecycle-controls/index.md) (2 shared tags)
- [Interrupts](/docs/user-guide/sdk/interrupts/index.md) (2 shared tags)
- [Interrupts in Multi-Agent Systems](/docs/user-guide/sdk/interrupts-multi-agent/index.md) (2 shared tags)
- [Middleware](/docs/user-guide/sdk/agents/middleware/index.md) (1 shared tag)
- [Tool Executors](/docs/user-guide/sdk/tools/executors/index.md) (1 shared tag)
- [Build a custom plugin](/docs/user-guide/sdk/plugins/custom-plugins/index.md) (1 shared tag)
- [Plugins](/docs/user-guide/sdk/plugins/index.md) (1 shared tag)
- [Model Routing](/docs/user-guide/sdk/model-providers/model-routing/index.md) (1 shared tag)
- [Chaos testing](/docs/user-guide/evals-sdk/chaos_testing/index.md) (1 shared tag)
- [Structured output](/docs/user-guide/sdk/agents/structured-output-behavior/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/retry/model_retry_strategy.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/model_retry_strategy.py)
- [harness-sdk/strands-py/src/strands/retry/backoff_strategy.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/retry/backoff_strategy.py)

### TypeScript

- [harness-sdk/strands-ts/src/retry/model-retry-strategy.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/retry/model-retry-strategy.ts)
- [harness-sdk/strands-ts/src/retry/default-model-retry-strategy.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/retry/default-model-retry-strategy.ts)
- [harness-sdk/strands-ts/src/retry/backoff-strategy.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/retry/backoff-strategy.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/retry/default_model_retry_strategy.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/retry/default_model_retry_strategy.rs)
- [harness-sdk/strands-rs/strands/src/retry/backoff_strategy.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/retry/backoff_strategy.rs)
