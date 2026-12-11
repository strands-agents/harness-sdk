A model endpoint can fail briefly, while invalid input and denied operations should fail immediately. Bound model retries so a transient outage does not turn into an unending request.

**In this lesson**

-   Transient and terminal failures
-   Bounded backoff
-   Safe retry boundaries

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Apply a bounded retry policy to transient model failures. Stop immediately for validation and authorization errors, and keep write-capable tools outside any application retry loop unless the operation has its own idempotency contract. This focused lesson demonstrates the policy in isolation; attach it to the server’s model client before deployment.

```rust
use std::sync::Arc;
use std::time::Duration;

use strands::testing::{MockModel, MockTurn};
use strands::{
    Agent, ConstantBackoff, ConstantBackoffOptions, DefaultModelRetryStrategy,
    DefaultModelRetryStrategyOptions, RetryStrategy,
};

#[tokio::main]
async fn main() -> strands::Result<()> {
    let model = MockModel::new()
        .with_turn(MockTurn::throttled("temporary provider throttle"))
        .with_turn("The retry succeeded. ORD-123 is still in transit.");
    let observed_model = model.clone();
    let retry = DefaultModelRetryStrategy::new(DefaultModelRetryStrategyOptions {
        max_attempts: 2,
        backoff: Some(Arc::new(ConstantBackoff::new(ConstantBackoffOptions {
            delay: Duration::from_millis(10),
        }))),
        ..DefaultModelRetryStrategyOptions::default()
    })?;
    let mut agent = Agent::builder()
        .model(model)
        .retry_strategy(vec![RetryStrategy::model(retry)])
        .printer(false)
        .build()?;

    let result = agent.invoke("Check the order status.").await?;
    println!("{result}");
    println!("model attempts: {}", observed_model.call_count());
    println!("Only retry errors classified as transient, and keep an attempt limit.");

    agent.shutdown().await
}
```

## Run and verify

```bash
cargo run --example handle_failures
```

Run the normal request, then point the model configuration at an unavailable target and inspect the exhausted retry budget. Confirm the script surfaces the final error instead of retrying forever.

**Checkpoint:** Transient model work has a finite recovery budget, while terminal and unsafe operations are not retried blindly.

**Take it further:** Add deterministic jitter and expose retry exhaustion through the metric contract from the previous lesson.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/handle_failures.rs)
