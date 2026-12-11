Riley’s wording may vary from turn to turn, but order normalization, known status, and escalation rules must not. Draw a test boundary around the business behavior the support team is promising.

**In this lesson**

-   Probabilistic versus deterministic behavior
-   Offline contract tests
-   Stable fixtures and normalization

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Exercise the shared support functions without credentials, network access, or a model call. Verify friendly order IDs normalize correctly, ORD-123 resolves to the known fixture, and the stable checkpoint summary contains the promised status and delivery.

```rust
use strands_rust_agent_application::{
    ORDER_ID, checkpoint_summary, lookup_order, normalize_order_id,
};

#[tokio::main]
async fn main() {
    assert_eq!(normalize_order_id("ord 123"), ORDER_ID);
    assert_eq!(
        lookup_order(ORDER_ID.to_owned())
            .await
            .expect("the workshop order should exist")
            .status,
        "in transit"
    );
    assert_eq!(
        checkpoint_summary(ORDER_ID)
            .await
            .expect("the workshop checkpoint should use known order data"),
        "ORD-123 is in transit and is expected Friday."
    );
    println!("All deterministic Build a Support Agent, End to End checks passed.");
}
```

## Run and verify

```bash
cargo run --example test_your_agent
```

Run the lesson and the language’s full test command with network access disabled. Change the fixture status temporarily and observe which assertion catches the contract change.

**Checkpoint:** The deterministic support contract passes without a model or network.

**Take it further:** Add tests for an unknown order and a blank support-case reason so the failure paths are as explicit as the happy path.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/test_your_agent.rs)
