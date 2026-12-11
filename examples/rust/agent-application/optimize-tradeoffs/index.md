The router works, but choosing names such as fast and quality does not prove that the policy serves Riley well. Measure each candidate against the support contract and select the route that meets quality within the operating budget.

**In this lesson**

-   Scenario-based quality checks
-   Latency and cost budgets
-   Policy selection from measured results

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Evaluate candidate results against deterministic support requirements, record observed latency and estimated usage cost, and reject any route below the quality threshold. The SDK supplies results and metrics. A custom Strands Evals task can call the shared HTTP contract across all three language services.

```rust
use strands::testing::{MockModel, MockTurn};
use strands::{Agent, Usage};
use strands_rust_agent_application::production::{
    ModelProfile, ProfileCriteria, choose_qualified_profile, evaluate_profile,
};

#[tokio::main]
async fn main() -> strands::Result<()> {
    let profiles = [
        ModelProfile {
            name: "fast",
            quality: 7,
            latency_ms: 350,
            input_cost_per_million: 0.25,
            output_cost_per_million: 1.25,
        },
        ModelProfile {
            name: "balanced",
            quality: 9,
            latency_ms: 700,
            input_cost_per_million: 3.0,
            output_cost_per_million: 15.0,
        },
        ModelProfile {
            name: "premium",
            quality: 10,
            latency_ms: 500,
            input_cost_per_million: 8.0,
            output_cost_per_million: 24.0,
        },
    ];
    let model = MockModel::new().with_turn(
        MockTurn::text("The support response is complete.")
            .with_usage(Usage::new(1_200, 180, 1_380)),
    );
    let mut agent = Agent::builder().model(model).printer(false).build()?;
    let result = agent.invoke("Draft the support response.").await?;
    let usage = result
        .metrics()
        .expect("the agent records metrics")
        .accumulated_usage;
    let criteria = ProfileCriteria {
        minimum_quality: 8,
        maximum_latency_ms: 750,
        maximum_estimated_cost: 0.007,
    };

    println!(
        "mock SDK usage: input_tokens={} output_tokens={}",
        usage.input_tokens, usage.output_tokens
    );
    println!(
        "benchmark criteria: quality>={} latency<={}ms estimated_cost<=${:.3}",
        criteria.minimum_quality, criteria.maximum_latency_ms, criteria.maximum_estimated_cost
    );
    for profile in &profiles {
        let evaluation =
            evaluate_profile(profile, criteria, usage.input_tokens, usage.output_tokens);
        println!(
            "fixture={} quality={} latency_ms={} estimated_cost=${:.6} qualifies={}",
            profile.name,
            profile.quality,
            profile.latency_ms,
            evaluation.estimated_cost,
            evaluation.qualifies()
        );
    }
    let selected =
        choose_qualified_profile(&profiles, criteria, usage.input_tokens, usage.output_tokens)
            .expect("at least one benchmark profile meets every criterion");
    println!("selected profile: {}", selected.name);
    println!("Quality, latency, and price fixtures in this lesson are illustrative.");
    println!(
        "Replace them with measured evaluation, latency, and provider pricing data before changing production routing."
    );

    agent.shutdown().await
}
```

## Run and verify

```bash
cargo run --example optimize_tradeoffs
```

Run the supplied candidate measurements and inspect why one route wins. Treat the result as a workshop measurement, not a production benchmark.

**Checkpoint:** The final routing policy selects only candidates that satisfy explicit quality, latency, and cost objectives.

**Take it further:** Replace the fixed fixture with a versioned evaluation set, run it against all three language services through the shared API, and persist the evidence used for the release decision.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/optimize_tradeoffs.rs)
