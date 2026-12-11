The support service should not depend on one model endpoint remaining available forever. Put multiple configured candidates behind one model router while keeping the support tools and application contract unchanged.

**In this lesson**

-   Named model candidates
-   Routing strategies
-   Bounded failover

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Create named primary and fallback model candidates, choose a routing strategy, and limit how many times one invocation may switch models. Give the router to the same support agent so tools and response handling remain independent of the selected provider. Use Decider only for bounded choices inside an allowed route set.

```rust
use std::sync::Arc;

use strands::testing::{MockModel, MockTurn};
use strands::{Agent, Error, ModelRouter, ModelRouterOptions, RetryStrategy};

#[tokio::main]
async fn main() -> strands::Result<()> {
    let primary = Arc::new(
        MockModel::new().with_turn(MockTurn::error(|| Error::other("primary unavailable"))),
    );
    let backup =
        Arc::new(MockModel::new().with_turn("The backup model completed the support turn."));
    let router = ModelRouter::new(
        [primary.clone(), backup.clone()],
        ModelRouterOptions::default(),
    )?;
    let mut agent = Agent::builder()
        .model(router)
        .retry_strategy(Vec::<RetryStrategy>::new())
        .printer(false)
        .build()?;

    let result = agent.invoke("Give Riley a concise support update.").await?;
    println!("{result}");
    println!(
        "primary_calls={} backup_calls={}",
        primary.requests().len(),
        backup.requests().len()
    );

    agent.shutdown().await
}
```

## Run and verify

```bash
cargo run --example route_models
```

Run the request with both candidates configured, then point the primary at an unavailable model and inspect the bounded fallback behavior.

**Checkpoint:** The support agent uses a model router with named candidates and a bounded fallback path.

**Take it further:** Add another candidate and exclude models unavailable in the selected region.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/route_models.rs)
