Once an agent leaves your laptop, the loop you watched in the terminal runs where you cannot see it. Observability is how you get that view back: the SDK emits traces of model and tool calls, performance metrics for each run, and logs from its own operation. The exact setup varies by SDK. You reach for these signals to debug why a run went wrong, measure how fast and how expensive it is, and watch for regressions as you ship changes.

## Instrument your agent

[Observability foundations](observability/index.md)How traces, metrics, and logs fit together, and the practices that keep them useful.

[Trace agent execution](traces/index.md)Capture the full path of a run: model interactions, tool calls, and token usage.

[Read agent metrics](metrics/index.md)Track token usage, latency, tool call counts, and event loop cycles per run.

[Capture logs](logs/index.md)Set log levels and handlers to surface what the SDK does under the hood.

## Turn on tracing

The smallest step is to export traces. Configure an exporter before you create the agent, and every model and tool call it makes is captured as a span. Sending spans to the console needs no collector, so it is the fastest way to confirm tracing works before you point it at a production backend.

(( tab "Python" ))
```python
from strands import Agent
from strands.telemetry import StrandsTelemetry

# Print every span to the console; add setup_otlp_exporter() to ship to a collector
StrandsTelemetry().setup_console_exporter()

agent = Agent()
agent("What is agent observability?")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'
import { setupTracer } from '@strands-agents/sdk/telemetry'

// Print every span to the console; swap console for otlp to ship to a collector
setupTracer({ exporters: { console: true } })

const agent = new Agent()
await agent.invoke('What is agent observability?')
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
This example uses the default Amazon Bedrock model. Complete the [Rust quickstart](/docs/user-guide/sdk/quickstart/rust/index.md) first, or configure another model.

```bash
cargo add strands --features otel
cargo add tokio --features macros,rt-multi-thread
```

```rust
use strands::Agent;
use strands::telemetry::{TelemetryExporters, TracerConfig, setup_tracer};

#[tokio::main]
async fn main() -> strands::Result<()> {
    let tracer = setup_tracer(TracerConfig {
        exporters: TelemetryExporters {
            otlp: false,
            console: true,
        },
        ..TracerConfig::default()
    })?;
    tracer.try_init_subscriber()?;

    let mut agent = Agent::builder().build()?;
    agent.invoke("What is agent observability?").await?;
    agent.shutdown().await
}
```

The standalone example installs a `tracing` subscriber. If your application already owns the subscriber, add the guard’s layer to it instead of calling `try_init_subscriber()`.

Tracing and metrics use separate OpenTelemetry configuration. SDK logs use `tracing`.
(( /tab "Rust" ))

Swap the console exporter for an OTLP exporter to send the same spans to an OpenTelemetry collector, which can forward them to Jaeger, Grafana Tempo, AWS X-Ray, Datadog, or any OpenTelemetry backend.

## Where to go next

New to agent observability? Start with [Observability foundations](/docs/user-guide/sdk/observability-evaluation/observability/index.md) for the primitives and the framework, then [turn on tracing](/docs/user-guide/sdk/observability-evaluation/traces/index.md) to see a real run end to end. From there, add [metrics](/docs/user-guide/sdk/observability-evaluation/metrics/index.md) for performance and cost and [logs](/docs/user-guide/sdk/observability-evaluation/logs/index.md) for SDK-level detail.

Watching an agent tells you what it did; measuring quality tells you whether it did the right thing. When you are ready to score behavior against a dataset, move on to [evaluation](/docs/user-guide/evals-sdk/quickstart/index.md).

## Related pages

- [Evaluating remote traces](/docs/user-guide/evals-sdk/how-to/trace_providers/index.md) (1 shared tag)
- [Metrics](/docs/user-guide/sdk/observability-evaluation/metrics/index.md) (1 shared tag)
- [Observability](/docs/user-guide/sdk/observability-evaluation/observability/index.md) (1 shared tag)
- [Task decorator](/docs/user-guide/evals-sdk/how-to/eval_task/index.md) (1 shared tag)
- [Traces](/docs/user-guide/sdk/observability-evaluation/traces/index.md) (1 shared tag)
- [Bidirectional Streaming Observability](/docs/user-guide/sdk/bidi/observability/index.md) (1 shared tag)
- [Decision model observability](/docs/user-guide/sdk/decision-models/observability/index.md) (1 shared tag)
- [Logging](/docs/user-guide/sdk/observability-evaluation/logs/index.md) (1 shared tag)
- [Operating Agents in Production](/docs/user-guide/sdk/deploy/operating-agents-in-production/index.md) (1 shared tag)
- [Root cause analysis](/docs/user-guide/evals-sdk/detectors/root_cause_analysis/index.md) (1 shared tag)


## Implementation

### Python

- [harness-sdk/strands-py/src/strands/telemetry/tracer.py](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/telemetry/tracer.py)

### TypeScript

- [harness-sdk/strands-ts/src/telemetry/tracer.ts](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/telemetry/tracer.ts)

### Rust

- [harness-sdk/strands-rs/strands/src/telemetry/tracer.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/telemetry/tracer.rs)
