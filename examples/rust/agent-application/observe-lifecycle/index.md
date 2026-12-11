The deployed application can serve Riley, but an operator cannot yet explain what happened inside a slow or failed turn. Capture the agent lifecycle without adding logging code to every tool.

**In this lesson**

-   Hooks and lifecycle events
-   Event ordering
-   Safe operational logging

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Register hooks around invocation and tool events, then record the event names and outcomes produced by one support turn. Keep prompts, credentials, and customer-provided values out of the operational log. This focused lesson does not modify the HTTP server; register the selected hooks in the shared agent factory when you operationalize the pattern.

```rust
use strands::testing::{HookRecorder, MockModel, MockTurn};
use strands::{Agent, ContentBlock, ToolUseBlock};
use strands_rust_agent_application::LookupOrder;

#[tokio::main]
async fn main() -> strands::Result<()> {
    let model = MockModel::from_turns([
        MockTurn::content([ContentBlock::from(ToolUseBlock::new(
            "lookup_order",
            "tool-use-1",
            serde_json::json!({"order_id": "ORD-123"}),
        ))]),
        MockTurn::text("ORD-123 is in transit and expected Friday."),
    ]);
    let recorder = HookRecorder::new();
    let mut agent = Agent::builder()
        .model(model)
        .tools([LookupOrder])
        .plugins([recorder.clone()])
        .printer(false)
        .build()?;

    let result = agent.invoke("Check ORD-123.").await?;
    println!("{result}\n");
    println!("Observed lifecycle events:");
    for event in recorder.events() {
        println!("- {event}");
    }

    agent.shutdown().await
}
```

## Run and verify

```bash
cargo run --example observe_lifecycle
```

Run one known-order request and inspect the event sequence. Model and tool choices can vary, but the trace should preserve the order of the lifecycle events that occurred.

**Checkpoint:** One support turn produces an ordered lifecycle trace without logging sensitive content.

**Take it further:** Carry a request correlation identifier into each event without placing it in the model prompt.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/observe_lifecycle.rs)
