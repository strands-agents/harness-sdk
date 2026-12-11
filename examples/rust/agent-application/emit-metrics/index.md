A lifecycle trace explains one request, but the support team also needs stable measurements it can aggregate across many requests. Inspect the metrics that the SDK records for the same support turn.

**In this lesson**

-   Invocation cycles and token usage
-   Tool and trace measurements
-   Structured metric snapshots

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Read the invocation metrics returned with the agent result and print a structured snapshot of cycles, usage, traces, and tool measurements that the selected SDK exposes. Leave the final transport to an OpenTelemetry collector or the platform’s metric client. This focused lesson does not add an exporter to the HTTP server; connect the chosen transport before treating the service as observable.

```rust
use strands::testing::{MockModel, MockTurn};
use strands::{Agent, Usage};

#[tokio::main]
async fn main() -> strands::Result<()> {
    let model = MockModel::new()
        .with_turn(MockTurn::text("ORD-123 is in transit.").with_usage(Usage::new(42, 8, 50)));
    let mut agent = Agent::builder().model(model).printer(false).build()?;

    let result = agent.invoke("Summarize the order status.").await?;
    let metrics = result.metrics().expect("the agent records loop metrics");
    println!("{result}");
    println!(
        "cycles={} input_tokens={} output_tokens={} total_tokens={}",
        metrics.cycle_count,
        metrics.accumulated_usage.input_tokens,
        metrics.accumulated_usage.output_tokens,
        metrics.accumulated_usage.total_tokens
    );
    println!(
        "context_size={:?} projected_context_size={:?}",
        result.context_size(),
        result.projected_context_size()
    );

    agent.shutdown().await
}
```

## Run and verify

```bash
cargo run --example emit_metrics
```

Run a known-order request and inspect the available counters and traces. Confirm that order IDs, messages, and other high-cardinality values do not become metric labels.

**Checkpoint:** The lesson exposes a bounded operational metric snapshot for one support turn.

**Take it further:** Add a percentile calculation for recent invocation latency and alert when the sample crosses a fixed objective.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/emit_metrics.rs)
