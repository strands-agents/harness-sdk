To see exactly what your agent did on a request, trace its execution end to end: every model interaction, retriever call, tool call, and event loop cycle. Strands builds these traces on the OpenTelemetry standard, so they capture the full path of a request through your agent.

## Understanding Traces in Strands

Traces in Strands provide a hierarchical view of your agent’s execution, allowing you to:

1.  **Track the entire agent lifecycle**: From initial prompt to final response
2.  **Monitor individual LLM calls**: Examine prompts, completions, and token usage
3.  **Analyze tool execution**: Understand which tools were called, with what parameters, and their results
4.  **Measure performance**: Identify bottlenecks and optimization opportunities
5.  **Debug complex workflows**: Follow the exact path of execution through multiple cycles

Each trace consists of multiple spans that represent different operations in your agent’s execution flow. The following diagram shows the common hierarchy and attributes:

```plaintext
+-------------------------------------------------------------------------------------+
| Strands Agent                                                                       |
| - gen_ai.system: <system name>                                                      |
| - gen_ai.agent.name: <agent name>                                                   |
| - gen_ai.operation.name: <operation>                                                |
| - gen_ai.request.model: <model identifier>                                          |
| - gen_ai.event.start_time: <timestamp>                                              |
| - gen_ai.event.end_time: <timestamp>                                                |
| - gen_ai.user.message: <user query>                                                 |
| - gen_ai.choice: <agent response>                                                   |
| - gen_ai.usage.prompt_tokens: <number>                                              |
| - gen_ai.usage.input_tokens: <number>                                               |
| - gen_ai.usage.completion_tokens: <number>                                          |
| - gen_ai.usage.output_tokens: <number>                                              |
| - gen_ai.usage.total_tokens: <number>                                               |
| - gen_ai.usage.cache_read.input_tokens: <number>                                    |
| - gen_ai.usage.cache_creation.input_tokens: <number>                                |
|                                                                                     |
|  +-------------------------------------------------------------------------------+  |
|  | Cycle <cycle-id>                                                              |  |
|  | - gen_ai.user.message: <formatted prompt>                                     |  |
|  | - gen_ai.assistant.message: <formatted prompt>                                |  |
|  | - cycle identifier attribute (SDK-specific): <cycle identifier>               |  |
|  | - gen_ai.event.end_time: <timestamp>                                          |  |
|  | - gen_ai.choice                                                               |  |
|  |   - tool.result: <tool result data>                                           |  |
|  |   - message: <formatted completion>                                           |  |
|  |                                                                               |  |
|  |  +-----------------------------------------------------------------------+    |  |
|  |  | Model invoke                                                          |    |  |
|  |  | - gen_ai.system: <system name>                                        |    |  |
|  |  | - gen_ai.operation.name: <operation>                                  |    |  |
|  |  | - gen_ai.user.message: <formatted prompt>                             |    |  |
|  |  | - gen_ai.assistant.message: <formatted prompt>                        |    |  |
|  |  | - gen_ai.request.model: <model identifier>                            |    |  |
|  |  | - gen_ai.event.start_time: <timestamp>                                |    |  |
|  |  | - gen_ai.event.end_time: <timestamp>                                  |    |  |
|  |  | - gen_ai.choice: <model response with tool use>                       |    |  |
|  |  | - gen_ai.usage.prompt_tokens: <number>                                |    |  |
|  |  | - gen_ai.usage.input_tokens: <number>                                 |    |  |
|  |  | - gen_ai.usage.completion_tokens: <number>                            |    |  |
|  |  | - gen_ai.usage.output_tokens: <number>                                |    |  |
|  |  | - gen_ai.usage.total_tokens: <number>                                 |    |  |
|  |  | - gen_ai.usage.cache_read.input_tokens: <number>                      |    |  |
|  |  | - gen_ai.usage.cache_creation.input_tokens: <number>                  |    |  |
|  |  +-----------------------------------------------------------------------+    |  |
|  |                                                                               |  |
|  |  +-----------------------------------------------------------------------+    |  |
|  |  | Tool: <tool name>                                                     |    |  |
|  |  | - gen_ai.event.start_time: <timestamp>                                |    |  |
|  |  | - gen_ai.operation.name: <operation>                                  |    |  |
|  |  | - gen_ai.tool.name: <tool name>                                       |    |  |
|  |  | - gen_ai.tool.call.id: <tool use identifier>                          |    |  |
|  |  | - gen_ai.event.end_time: <timestamp>                                  |    |  |
|  |  | - gen_ai.choice: <tool execution result>                              |    |  |
|  |  | - gen_ai.tool.status: <execution status>                              |    |  |
|  |  +-----------------------------------------------------------------------+    |  |
|  +-------------------------------------------------------------------------------+  |
+-------------------------------------------------------------------------------------+
```

(( tab "Python" ))
The [captured attributes](#captured-attributes) tables list the exact exporter fields.
(( /tab "Python" ))

(( tab "TypeScript" ))
The [captured attributes](#captured-attributes) tables list the exact exporter fields.
(( /tab "TypeScript" ))

(( tab "Rust" ))
The exporter uses these span names and attributes:

```text
invoke_agent <name>
  gen_ai.operation.name = invoke_agent
  gen_ai.agent.name, gen_ai.agent.id, gen_ai.request.model
  execute_agent_loop_cycle
    agent_loop.cycle_id
    chat
      gen_ai.operation.name = chat
      gen_ai.request.model and token-usage attributes
    execute_tool <tool>
      gen_ai.operation.name = execute_tool
      gen_ai.tool.name, gen_ai.tool.call.id, gen_ai.tool.status
```

`chat` spans do not include `gen_ai.agent.name`, and loop spans do not include `gen_ai.choice.*` fields. Prompt, message, and result content is recorded as OpenTelemetry events or operation-detail attributes on the corresponding agent, model, and tool spans, depending on the selected semantic conventions.
(( /tab "Rust" ))

## OpenTelemetry Integration

Strands natively integrates with OpenTelemetry, an industry standard for distributed tracing. This integration provides:

1.  **Compatibility with existing observability tools**: Send traces to platforms like Jaeger, Grafana Tempo, AWS X-Ray, Datadog, and more
2.  **Standardized attribute naming**: Using the OpenTelemetry semantic conventions
3.  **Flexible export options**: Console output for development, OTLP endpoint for production
4.  **Auto-instrumentation**: Trace creation is handled automatically when you enable tracing

## Enabling Tracing

(( tab "Python" ))
Install OpenTelemetry Dependencies

To enable OTEL exporting, install Strands Agents with `otel` optional dependency:

```shell
pip install 'strands-agents[otel]'
```
(( /tab "Python" ))

(( tab "TypeScript" ))
Install OpenTelemetry Dependencies

To enable OTEL exporting, install the OpenTelemetry peer dependencies:

```shell
npm install @opentelemetry/api @opentelemetry/sdk-trace-node @opentelemetry/sdk-trace-base @opentelemetry/resources @opentelemetry/exporter-trace-otlp-http
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Enable the `otel` feature, which includes the SDK’s OpenTelemetry providers and exporters:

```shell
cargo add strands --features otel
```
(( /tab "Rust" ))

### Environment Variables

```bash
# Specify custom OTLP endpoint
export OTEL_EXPORTER_OTLP_ENDPOINT="http://collector.example.com:4318"

# Set Default OTLP Headers
export OTEL_EXPORTER_OTLP_HEADERS="key1=value1,key2=value2"

# Opt into the latest OTEL semantic conventions, and send tool definitions as spans.
# Setting gen_ai_latest_experimental also drops the deprecated cache-token aliases
# (see Captured Attributes below).
export OTEL_SEMCONV_STABILITY_OPT_IN="gen_ai_latest_experimental,gen_ai_tool_definitions"

# Values combine, comma-separated. Adding gen_ai_usage_on_model_spans_only records token usage
# only on model invocation spans, for backends that total usage by summing every span
# (see "Token usage across spans" below):
# export OTEL_SEMCONV_STABILITY_OPT_IN="gen_ai_latest_experimental,gen_ai_usage_on_model_spans_only"
```

### Code Configuration

(( tab "Python" ))
```python
from strands import Agent

# Option 1: Skip StrandsTelemetry if global tracer provider and/or meter provider are already configured
# (your existing OpenTelemetry setup will be used automatically)
agent = Agent(
    model="global.anthropic.claude-sonnet-5",
    system_prompt="You are a helpful AI assistant"
)

# Option 2: Use StrandsTelemetry to handle complete OpenTelemetry setup
# (Creates new tracer provider and sets it as global)
from strands.telemetry import StrandsTelemetry

strands_telemetry = StrandsTelemetry()
strands_telemetry.setup_otlp_exporter()     # Send traces to OTLP endpoint
strands_telemetry.setup_console_exporter()  # Print traces to console
strands_telemetry.setup_meter(
    enable_console_exporter=True,
    enable_otlp_exporter=True)       # Setup new meter provider and sets it as global

# Option 3: Use StrandsTelemetry with your own tracer provider
# (Keeps your tracer provider, adds Strands exporters without setting global)
from strands.telemetry import StrandsTelemetry

strands_telemetry = StrandsTelemetry(tracer_provider=user_tracer_provider)
strands_telemetry.setup_meter(enable_otlp_exporter=True)
strands_telemetry.setup_otlp_exporter().setup_console_exporter()  # Chaining supported

# Create agent (tracing will be enabled automatically)
agent = Agent(
    model="global.anthropic.claude-sonnet-5",
    system_prompt="You are a helpful AI assistant"
)

# Use agent normally
response = agent("What can you help me with?")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'

// Option 1: Skip setupTracer() if a global tracer provider is already configured
// (your existing OpenTelemetry setup will be used automatically)
const agent = new Agent({
  systemPrompt: 'You are a helpful AI assistant',
})

import { Agent } from '@strands-agents/sdk'
import { setupTracer } from '@strands-agents/sdk/telemetry'

// Option 2: Use setupTracer() to handle complete OpenTelemetry setup
// (creates a new tracer provider and registers it as global)
setupTracer({
  exporters: { otlp: true, console: true }, // Send traces to OTLP endpoint and console debug
})

import { Agent } from '@strands-agents/sdk'
import { setupTracer } from '@strands-agents/sdk/telemetry'
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node'

// Option 3: Use setupTracer() with your own tracer provider
const provider = new NodeTracerProvider()
setupTracer({
  provider,
  exporters: { otlp: true, console: true },
})

// Create agent (tracing will be enabled automatically)
const agent = new Agent({
  systemPrompt: 'You are a helpful AI assistant',
})

// Use agent normally
const result = await agent.invoke('What can you help me with?')
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Create tracer and meter providers, then install the tracer’s `tracing` layer:

```rust
use strands::telemetry::{
    MeterConfig, TelemetryExporters, TracerConfig, setup_meter,
    setup_tracer,
};

let exporters = TelemetryExporters {
    otlp: true,
    console: false,
};
let tracer = setup_tracer(TracerConfig {
    exporters,
    ..Default::default()
})?;
let meter = setup_meter(MeterConfig {
    exporters,
    ..Default::default()
})?;
tracer.try_init_subscriber()?;
```

Keep both guards for the lifetime of the program. They flush their providers when dropped.
(( /tab "Rust" ))

## Trace Structure

Strands creates a hierarchical trace structure that mirrors the execution of your agent:

-   **Agent Span**: The top-level span representing the entire agent invocation
    
    -   Contains overall metrics like total token usage and cycle count
    -   Captures the user prompt and final response
-   **Cycle Spans**: Child spans for each event loop cycle
    
    -   Tracks the progression of thought and reasoning
    -   Shows the transformation from prompt to response
-   **LLM Spans**: Model invocation spans
    
    -   Contains prompt, completion, and token usage
    -   Includes model-specific parameters
-   **Tool Spans**: Tool execution spans
    
    -   Captures tool name, parameters, and results
    -   Measures tool execution time

## Captured Attributes

Strands traces include rich attributes that provide context for each operation.

(( tab "Python" ))
The tables below list the exported attributes. Python uses `event_loop.cycle_id` for loop spans and `gen_ai.tool.status` for tool spans.
(( /tab "Python" ))

(( tab "TypeScript" ))
The tables below list the exported attributes. TypeScript uses `agent_loop.cycle_id` for loop spans and `gen_ai.tool.status` for tool spans.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Use the span and attribute summary above. In particular, the cycle key is `agent_loop.cycle_id` and the tool status key is `gen_ai.tool.status`.
(( /tab "Rust" ))

Cache-token attribute names

Strands emits cache-token counts under the OpenTelemetry semantic-convention names `gen_ai.usage.cache_read.input_tokens` and `gen_ai.usage.cache_creation.input_tokens`. For backward compatibility it also emits the older aliases `gen_ai.usage.cache_read_input_tokens` and `gen_ai.usage.cache_write_input_tokens`. Opting into the latest conventions with `OTEL_SEMCONV_STABILITY_OPT_IN="gen_ai_latest_experimental"` drops the aliases and emits only the semantic-convention names.

Token usage across spans

By default the agent span carries the total `gen_ai.usage.*` of the model calls under it, and in TypeScript so do the multi-agent and node spans. That matches the OpenTelemetry GenAI semantic conventions, but a backend that totals a trace’s usage by summing every span (such as Opik or Datadog) then counts each model call more than once. Set `OTEL_SEMCONV_STABILITY_OPT_IN="gen_ai_usage_on_model_spans_only"` to record usage only on the model invocation spans, so each call is counted once; for agent-level totals, sum the model invocation spans. With this set, `gen_ai_use_latest_invocation_tokens` has no effect.

Errors

When an operation fails, its span gets an `ERROR` status, the recorded exception, and `error.type` set to the exception’s class name.

### Agent-Level Attributes

| Attribute | Description |
| --- | --- |
| `gen_ai.system` | The agent system identifier (“strands-agents”) |
| `gen_ai.agent.name` | Name of the agent |
| `gen_ai.user.message` | The user’s initial prompt |
| `gen_ai.choice` | The agent’s final response |
| `system_prompt` | System instructions for the agent |
| `gen_ai.request.model` | Model ID used by the agent |
| `gen_ai.event.start_time` | When agent processing began |
| `gen_ai.event.end_time` | When agent processing completed |
| `gen_ai.usage.prompt_tokens` | Total prompt tokens the model processed. For providers that report cache tokens separately (such as Amazon Bedrock and Anthropic), this count includes the cached tokens |
| `gen_ai.usage.input_tokens` | Same value as `gen_ai.usage.prompt_tokens`, under the semantic-convention name |
| `gen_ai.usage.completion_tokens` | Total tokens used for completions |
| `gen_ai.usage.output_tokens` | Same value as `gen_ai.usage.completion_tokens`, under the semantic-convention name |
| `gen_ai.usage.total_tokens` | Total token usage |
| `gen_ai.usage.cache_read.input_tokens` | Number of input tokens read from cache (Note: Not all model providers support cache tokens. This defaults to 0 in that case) |
| `gen_ai.usage.cache_creation.input_tokens` | Number of input tokens written to cache (Note: Not all model providers support cache tokens. This defaults to 0 in that case) |
| `gen_ai.usage.cache_read_input_tokens` | Deprecated alias for `gen_ai.usage.cache_read.input_tokens`, omitted when `gen_ai_latest_experimental` is set |
| `gen_ai.usage.cache_write_input_tokens` | Deprecated alias for `gen_ai.usage.cache_creation.input_tokens`, omitted when `gen_ai_latest_experimental` is set |

### Cycle-Level Attributes

| Attribute | Description |
| --- | --- |
| `event_loop.cycle_id``agent_loop.cycle_id``agent_loop.cycle_id` | Unique identifier for the event loop cycle |
| `gen_ai.user.message` | The user’s initial prompt |
| `gen_ai.assistant.message` | Formatted prompt for this event loop cycle |
| `gen_ai.event.end_time` | When the cycle completed |
| `gen_ai.choice.message` | Model’s response for this cycle |
| `gen_ai.choice.tool.result` | Results from tool calls (if any) |

### Model Invoke Attributes

| Attribute | Description |
| --- | --- |
| `gen_ai.system` | The agent system identifier |
| `gen_ai.operation.name` | Gen-AI operation name |
| `gen_ai.agent.name` | Name of the agent |
| `gen_ai.user.message` | Formatted prompt sent to the model |
| `gen_ai.assistant.message` | Formatted assistant prompt sent to the model |
| `gen_ai.request.model` | Model ID (e.g., “global.anthropic.claude-sonnet-5”) |
| `gen_ai.event.start_time` | When model invocation began |
| `gen_ai.event.end_time` | When model invocation completed |
| `gen_ai.choice` | Response from the model (may include tool calls) |
| `gen_ai.response.finish_reasons` | Why the model stopped generating, as a one-item array (e.g. `["end_turn"]`) |
| `gen_ai.usage.prompt_tokens` | Total prompt tokens the model processed. For providers that report cache tokens separately (such as Amazon Bedrock and Anthropic), this count includes the cached tokens |
| `gen_ai.usage.input_tokens` | Same value as `gen_ai.usage.prompt_tokens`, under the semantic-convention name |
| `gen_ai.usage.completion_tokens` | Total tokens used for completions |
| `gen_ai.usage.output_tokens` | Same value as `gen_ai.usage.completion_tokens`, under the semantic-convention name |
| `gen_ai.usage.total_tokens` | Total token usage |
| `gen_ai.usage.cache_read.input_tokens` | Number of input tokens read from cache (Note: Not all model providers support cache tokens. This defaults to 0 in that case) |
| `gen_ai.usage.cache_creation.input_tokens` | Number of input tokens written to cache (Note: Not all model providers support cache tokens. This defaults to 0 in that case) |
| `gen_ai.usage.cache_read_input_tokens` | Deprecated alias for `gen_ai.usage.cache_read.input_tokens`, omitted when `gen_ai_latest_experimental` is set |
| `gen_ai.usage.cache_write_input_tokens` | Deprecated alias for `gen_ai.usage.cache_creation.input_tokens`, omitted when `gen_ai_latest_experimental` is set |

### Tool-Level Attributes

| Attribute | Description |
| --- | --- |
| `gen_ai.tool.status` | Execution status (success/error) |
| `gen_ai.tool.name` | Name of the tool called |
| `gen_ai.tool.call.id` | Unique identifier for the tool call |
| `gen_ai.operation.name` | Gen-AI operation name |
| `gen_ai.event.start_time` | When tool execution began |
| `gen_ai.event.end_time` | When tool execution completed |
| `gen_ai.choice` | Formatted tool result |

## Visualization and Analysis

Traces can be visualized and analyzed using any OpenTelemetry-compatible tool:

![Trace Visualization](/_astro/trace_visualization.BIlWqod9_DcbQ.webp)

Common visualization options include:

1.  **Jaeger**: Open-source, end-to-end distributed tracing
2.  **Langfuse**: For Traces, evals, prompt management, and metrics
3.  **AWS X-Ray**: For AWS-based applications
4.  **Zipkin**: Lightweight distributed tracing
5.  **Opik**: For evaluating and optimizing multi-agent systems
6.  **Confident AI**: For tracing, online evals, and annotation queues
7.  **cetra**: Open-source LLM observability and evaluation platform that ingests OTLP traces

## Local Development Setup

For development environments, you can quickly set up a local collector and visualization:

```bash
# Pull and run Jaeger all-in-one container
docker run -d --name jaeger \
  -e COLLECTOR_ZIPKIN_HOST_PORT=:9411 \
  -e COLLECTOR_OTLP_ENABLED=true \
  -p 6831:6831/udp \
  -p 6832:6832/udp \
  -p 5778:5778 \
  -p 16686:16686 \
  -p 4317:4317 \
  -p 4318:4318 \
  -p 14250:14250 \
  -p 14268:14268 \
  -p 14269:14269 \
  -p 9411:9411 \
  jaegertracing/all-in-one:latest
```

Then access the Jaeger UI at [http://localhost:16686](http://localhost:16686) to view your traces.

You can also setup console export to inspect the spans:

(( tab "Python" ))
```python
from strands.telemetry import StrandsTelemetry

StrandsTelemetry().setup_console_exporter()
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { setupTracer } from '@strands-agents/sdk/telemetry'

setupTracer({
  exporters: { console: true },
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Enable the console exporter while developing:

```rust
use strands::telemetry::{
    TelemetryExporters, TracerConfig, setup_tracer,
};

let tracer = setup_tracer(TracerConfig {
    exporters: TelemetryExporters {
        otlp: false,
        console: true,
    },
    ..Default::default()
})?;
tracer.try_init_subscriber()?;
```
(( /tab "Rust" ))

## Advanced Configuration

### Sampling Control

For high-volume applications, sample traces to reduce the volume of exported data. The default [OpenTelemetry environment](https://opentelemetry.io/docs/specs/otel/configuration/sdk-environment-variables/) variables control sampling:

```bash
# Example: Sample 50% of traces
export OTEL_TRACES_SAMPLER="traceidratio"
export OTEL_TRACES_SAMPLER_ARG="0.5"
```

### Custom Attribute Tracking

You can add custom attributes to any span:

(( tab "Python" ))
```python
agent = Agent(
    system_prompt="You are a helpful assistant that provides concise responses.",
    tools=[http_request, calculator],
    trace_attributes={
        "session.id": "abc-1234",
        "user.id": "user-email-example@domain.com",
        "tags": [
            "Agent-SDK",
            "Okatank-Project",
            "Observability-Tags",
        ]
    },
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'

const agent = new Agent({
  systemPrompt: 'You are a helpful assistant that provides concise responses.',
  traceAttributes: {
    'session.id': 'abc-1234',
    'user.id': 'user-email-example@domain.com',
    tags: ['Agent-SDK', 'Okatank-Project', 'Observability-Tags'],
  },
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Pass custom attributes through the agent builder:

```rust
let agent = strands::Agent::builder()
    .trace_attributes([
        ("session.id", "abc-1234"),
        ("deployment.environment", "production"),
    ])
    .build()?;
```
(( /tab "Rust" ))

### Baggage Propagation

Baggage attributes propagate key-value pairs across process boundaries via the W3C `baggage` header. Unlike trace attributes, baggage is not stamped onto spans by default. It travels through the OTel context and is available to downstream services.

(( tab "Python" ))
Pass `baggage_attributes` to the `Agent`:

```python
agent = Agent(
    system_prompt="You are a helpful assistant.",
    baggage_attributes={
        "tenant.id": "acme",
        "env": "production",
    },
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
Pass `baggageAttributes` to the `Agent`:

```typescript
import { Agent } from '@strands-agents/sdk'

const agent = new Agent({
  systemPrompt: 'You are a helpful assistant.',
  baggageAttributes: {
    'tenant.id': 'acme',
    env: 'production',
  },
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Pass baggage values through the agent builder:

```rust
let agent = strands::Agent::builder()
    .baggage_attributes([
        ("tenant.id", "acme"),
        ("deployment.environment", "production"),
    ])
    .build()?;
```
(( /tab "Rust" ))

If you also want baggage recorded on spans, enable the baggage span processor. Pass a predicate (or a list of predicates) that takes a baggage key and returns true to record only matching entries.

(( tab "Python" ))
Call `setup_baggage_processor()` on `StrandsTelemetry`:

```python
from strands.telemetry import StrandsTelemetry

strands_telemetry = StrandsTelemetry()
strands_telemetry.setup_otlp_exporter()
strands_telemetry.setup_baggage_processor(lambda key: key in {"tenant.id", "env"})
```

Requires the `strands-agents[otel]` extra.
(( /tab "Python" ))

(( tab "TypeScript" ))
Pass `baggageProcessor` to `setupTracer()`:

```typescript
import { setupTracer } from '@strands-agents/sdk/telemetry'

setupTracer({
  exporters: { otlp: true },
  baggageProcessor: (key) => key.startsWith('tenant.'),
})
```

Requires `npm install @opentelemetry/baggage-span-processor`. `baggageProcessor` is ignored when you pass your own `provider`.
(( /tab "TypeScript" ))

(( tab "Rust" ))
Set a `BaggageProcessor` on `TracerConfig` and select the keys to copy:

```rust
use strands::telemetry::{
    BaggageProcessor, TelemetryExporters, TracerConfig,
    setup_tracer,
};

let tracer = setup_tracer(TracerConfig {
    exporters: TelemetryExporters {
        otlp: true,
        console: false,
    },
    baggage_processor: Some(BaggageProcessor::predicate(|key| {
        matches!(key, "tenant.id" | "deployment.environment")
    })),
    ..Default::default()
})?;
tracer.try_init_subscriber()?;
```

The processor is ignored when you provide your own tracer provider.
(( /tab "Rust" ))

Caution

Without a predicate, *every* baggage entry is stamped onto every span, including values extracted from inbound `baggage` request headers.

### Custom Spans

You can access the configured tracer to create your own custom spans alongside the auto-instrumented ones:

(( tab "Python" ))
```python
from opentelemetry import trace

# Get your configured tracer to optionally create your own custom spans
tracer = trace.get_tracer(__name__)
with tracer.start_as_current_span("my-custom-operation") as span:
    span.set_attribute("custom.key", "value")
    # ... do work ...
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { setupTracer, getTracer } from '@strands-agents/sdk/telemetry'

// Set up telemetry first (or register your own NodeTracerProvider)
setupTracer({ exporters: { otlp: true } })

// Get a tracer and create custom spans
const tracer = getTracer()
const span = tracer.startSpan('my-custom-operation')
span.setAttribute('custom.key', 'value')
// ... do work ...
span.end()
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Use the OpenTelemetry types re-exported by `strands` so their versions match the SDK:

```rust
use strands::telemetry::opentelemetry::KeyValue;
use strands::telemetry::opentelemetry::trace::{
    Span, Tracer,
};

let tracer = strands::telemetry::get_tracer();
let mut span = tracer.start("my-custom-operation");
span.set_attribute(KeyValue::new("custom.key", "value"));
span.end();
```
(( /tab "Rust" ))

Tip

The `trace.get_tracer()``getTracer()``get_tracer()` helper uses the global tracer provider. When you use `StrandsTelemetry()``setupTracer()``setup_tracer()` without a custom provider, it is registered globally, so custom spans use the same provider as the agent’s auto-instrumented spans.

### Configuring the exporters from source code

(( tab "Python" ))
The `StrandsTelemetry().setup_console_exporter()` and `StrandsTelemetry().setup_otlp_exporter()` methods pass keyword arguments to OpenTelemetry’s [`ConsoleSpanExporter`](https://opentelemetry-python.readthedocs.io/en/latest/sdk/trace.export.html#opentelemetry.sdk.trace.export.ConsoleSpanExporter) and [`OTLPSpanExporter`](https://opentelemetry-python.readthedocs.io/en/latest/exporter/otlp/otlp.html#opentelemetry.exporter.otlp.proto.http.trace_exporter.OTLPSpanExporter) initializers. Use them to save log lines to a file or configure OTLP endpoints:

```python
from os import linesep
from strands.telemetry import StrandsTelemetry

strands_telemetry = StrandsTelemetry()

# Save telemetry to a local file and configure the serialization format
logfile = open("my_log.jsonl", "wt")
strands_telemetry.setup_console_exporter(
    out=logfile,
    formatter=lambda span: span.to_json() + linesep,
)
# ... your agent-running code goes here ...
logfile.close()

# Configure OTLP endpoints programmatically
strands_telemetry.setup_otlp_exporter(
    endpoint="http://collector.example.com:4318",
    headers={"key1": "value1", "key2": "value2"},
)
```

For more information about the accepted arguments, refer to `ConsoleSpanExporter` and `OTLPSpanExporter` in the [OpenTelemetry API documentation](https://opentelemetry-python.readthedocs.io).
(( /tab "Python" ))

(( tab "TypeScript" ))
The `telemetry.setupTracer()` function reads OTLP configuration from standard OpenTelemetry environment variables (`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`). For full control over exporter configuration, provide your own `NodeTracerProvider`:

```typescript
import { setupTracer } from '@strands-agents/sdk/telemetry'
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node'
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  ConsoleSpanExporter,
} from '@opentelemetry/sdk-trace-base'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'

const provider = new NodeTracerProvider({
  spanProcessors: [
    // Configure OTLP endpoint programmatically
    new BatchSpanProcessor(
      new OTLPTraceExporter({
        url: 'http://collector.example.com:4318/v1/traces',
        headers: { key1: 'value1', key2: 'value2' },
      })
    ),
    // Add console exporter for debugging
    new SimpleSpanProcessor(new ConsoleSpanExporter()),
  ],
})

// Register the provider with Strands
setupTracer({ provider })
```

For more information about the accepted arguments, refer to the [OpenTelemetry JS documentation](https://opentelemetry.io/docs/languages/js/).
(( /tab "TypeScript" ))

(( tab "Rust" ))
`setup_tracer` reads the standard `OTEL_EXPORTER_OTLP_*` environment variables. Choose OTLP, console, or both in `TelemetryExporters`:

```rust
use strands::telemetry::{
    TelemetryExporters, TracerConfig, setup_tracer,
};

let tracer = setup_tracer(TracerConfig {
    exporters: TelemetryExporters {
        otlp: true,
        console: true,
    },
    ..Default::default()
})?;
tracer.try_init_subscriber()?;
```

For a custom exporter or endpoint configured entirely in code, build an OpenTelemetry `SdkTracerProvider` and pass it in `TracerConfig::provider`.
(( /tab "Rust" ))

## Best Practices

1.  **Use appropriate detail level**: Balance between capturing enough information and avoiding excessive data
2.  **Add business context**: Include business-relevant attributes like customer IDs or transaction values
3.  **Implement sampling**: For high-volume applications, use sampling to reduce data volume
4.  **Secure sensitive data**: Avoid capturing PII or sensitive information in traces
5.  **Correlate with logs and metrics**: Use trace IDs to link traces with corresponding logs
6.  **Monitor storage costs**: Be aware of the data volume generated by traces

## Common Issues and Solutions

| Issue | Solution |
| --- | --- |
| Missing traces | Check that your collector endpoint is correct and accessible |
| Excessive data volume | Implement sampling or filter specific span types |
| Incomplete traces | Ensure all services in your workflow are properly instrumented |
| High latency | Consider using batching and asynchronous export |
| Missing context | Use context propagation to maintain trace context across services |

## Example: End-to-End Tracing

This example demonstrates capturing a complete trace of an agent interaction:

(( tab "Python" ))
```python
from strands import Agent
from strands.telemetry import StrandsTelemetry
import os

os.environ["OTEL_EXPORTER_OTLP_ENDPOINT"] = "http://localhost:4318"
strands_telemetry = StrandsTelemetry()
strands_telemetry.setup_otlp_exporter()      # Send traces to OTLP endpoint
strands_telemetry.setup_console_exporter()   # Print traces to console

# Create agent
agent = Agent(
    model="global.anthropic.claude-sonnet-5",
    system_prompt="You are a helpful AI assistant"
)

# Execute a series of interactions that will be traced
response = agent("Find me information about Mars. What is its atmosphere like?")
print(response)

# Ask a follow-up that uses tools
response = agent("Calculate how long it would take to travel from Earth to Mars at 100,000 km/h")
print(response)

# Each interaction creates a complete trace that can be visualized in your tracing tool
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Agent } from '@strands-agents/sdk'
import { setupTracer } from '@strands-agents/sdk/telemetry'

// Set environment variables for OTLP endpoint
process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://localhost:4318'

// Configure telemetry
setupTracer({
  exporters: { otlp: true, console: true },
})

// Create agent
const agent = new Agent({
  systemPrompt: 'You are a helpful AI assistant',
})

// Execute interactions that will be traced
const response = await agent.invoke(
  'Find me information about Mars. What is its atmosphere like?'
)
console.log(response)

// Each interaction creates a complete trace that can be visualized in your tracing tool
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
This example exports spans to both OTLP and the console, records metrics, and keeps the guards alive until the agent shuts down:

```rust
use strands::telemetry::{
    MeterConfig, TelemetryExporters, TracerConfig, setup_meter,
    setup_tracer,
};

let exporters = TelemetryExporters {
    otlp: true,
    console: true,
};
let tracer = setup_tracer(TracerConfig {
    exporters,
    ..Default::default()
})?;
let _meter = setup_meter(MeterConfig {
    exporters,
    ..Default::default()
})?;
tracer.try_init_subscriber()?;

let mut agent = strands::Agent::builder()
    .name("researcher")
    .trace_attributes([("application", "mars-research")])
    .printer(false)
    .build()?;
let result = agent
    .invoke("What is the atmosphere of Mars like?")
    .await?;
println!("{result}");
agent.shutdown().await?;
```
(( /tab "Rust" ))

## Sending traces to CloudWatch X-ray

There are several ways to send traces, metrics, and logs to CloudWatch. Please visit the following pages for more details and configurations:

1.  [AWS Distro for OpenTelemetry Collector](https://aws-otel.github.io/docs/getting-started/x-ray#configuring-the-aws-x-ray-exporter)
2.  [AWS CloudWatch OpenTelemetry User Guide](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch-OpenTelemetry-Sections.html)

-   Please ensure Transaction Search is enabled in CloudWatch.

## Third-party observability backends

Because Strands emits standard OpenTelemetry spans, you can point them at whichever observability backend you already use. Set the OTLP endpoint and headers (see [Environment Variables](#environment-variables)) to your provider, or follow the provider’s own Strands guide.

See the [Observability section of the integrations page](/integrations/?type=observability/index.md) for backends with a Strands integration, such as Langfuse, Arize Phoenix, Braintrust, LangSmith, and Confident AI, with language support and a link to each provider’s guide.

Any OpenTelemetry-compatible backend works the same way: Strands does not require a specific provider, so you keep your existing tracing setup when you adopt it.

## Related pages

- [Evaluating remote traces](/docs/user-guide/evals-sdk/how-to/trace_providers/index.md) (1 shared tag)
- [Metrics](/docs/user-guide/sdk/observability-evaluation/metrics/index.md) (1 shared tag)
- [Observability](/docs/user-guide/sdk/observability-evaluation/observability/index.md) (1 shared tag)
- [Observe your agent](/docs/user-guide/sdk/observability-evaluation/index.md) (1 shared tag)
- [Task decorator](/docs/user-guide/evals-sdk/how-to/eval_task/index.md) (1 shared tag)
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

- [harness-sdk/strands-rs/strands/src/telemetry/mod.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/telemetry/mod.rs)
- [harness-sdk/strands-rs/strands/src/telemetry/config.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/telemetry/config.rs)
- [harness-sdk/strands-rs/strands/src/telemetry/tracer.rs](https://github.com/strands-agents/harness-sdk/blob/main/strands-rs/strands/src/telemetry/tracer.rs)
