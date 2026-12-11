OpenTelemetry configuration and setup utilities for Strands agents.

This module provides centralized configuration and initialization functionality for OpenTelemetry components and other telemetry infrastructure shared across Strands applications.

#### get\_otel\_resource

```python
def get_otel_resource() -> Resource
```

Defined in: [src/strands/telemetry/config.py:31](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/telemetry/config.py#L31)

Create a standard OpenTelemetry resource with service information.

**Returns**:

Resource object with standard service information.

## StrandsTelemetry

```python
class StrandsTelemetry()
```

Defined in: [src/strands/telemetry/config.py:65](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/telemetry/config.py#L65)

OpenTelemetry configuration and setup for Strands applications.

Automatically initializes a tracer provider with text map propagators. Trace exporters (console, OTLP) can be set up individually using dedicated methods that support method chaining for convenient configuration.

**Arguments**:

-   `tracer_provider` - Optional pre-configured SDKTracerProvider. If None, a new one will be created and set as the global tracer provider.
    
    Environment Variables: Environment variables are handled by the underlying OpenTelemetry SDK:
    
    -   OTEL\_EXPORTER\_OTLP\_ENDPOINT: OTLP endpoint URL
    -   OTEL\_EXPORTER\_OTLP\_HEADERS: Headers for OTLP requests
    -   OTEL\_SERVICE\_NAME: Overrides resource service name
    
    Either of the following, set to “true”, silences Strands’ own spans and metrics. They differ in blast radius:
    
    -   OTEL\_SDK\_DISABLED: the OpenTelemetry-standard flag. The OTel SDK no-ops process-wide, so telemetry the host application emits through its own instrumentation is suppressed alongside Strands’.
    -   STRANDS\_OTEL\_DISABLED: Strands-specific. Strands’ tracer and metrics client fall back to no-op providers, while the host application’s own OpenTelemetry pipeline keeps recording. Use this one to keep your own instrumentation (e.g. a Bedrock instrumentor calling an agent as a tool) while silencing Strands.
    
    Both are read once, when the tracer and the metrics client are first constructed. Those are process-lifetime singletons, so the variable has to be set before the first agent / tracer / metrics call — changing it afterwards has no effect for the remainder of the process.
    

**Examples**:

Quick setup with method chaining:

> > > StrandsTelemetry().setup\_console\_exporter().setup\_otlp\_exporter()

Using a custom tracer provider:

> > > StrandsTelemetry(tracer\_provider=my\_provider).setup\_console\_exporter()

Step-by-step configuration:

> > > telemetry = StrandsTelemetry() telemetry.setup\_console\_exporter() telemetry.setup\_otlp\_exporter()

To setup global meter provider

> > > telemetry.setup\_meter(enable\_console\_exporter=True, enable\_otlp\_exporter=True) # default are False

**Notes**:

-   The tracer provider is automatically initialized upon instantiation
-   When no tracer\_provider is provided, the instance sets itself as the global provider
-   Exporters must be explicitly configured using the setup methods
-   Failed exporter configurations are logged but do not raise exceptions
-   All setup methods return self to enable method chaining

#### \_\_init\_\_

```python
def __init__(tracer_provider: SDKTracerProvider | None = None) -> None
```

Defined in: [src/strands/telemetry/config.py:121](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/telemetry/config.py#L121)

Initialize the StrandsTelemetry instance.

**Arguments**:

-   `tracer_provider` - Optional pre-configured tracer provider. If None, a new one will be created and set as global.
    
    The instance is ready to use immediately after initialization, though trace exporters must be configured separately using the setup methods.
    

#### setup\_console\_exporter

```python
def setup_console_exporter(**kwargs: Any) -> "StrandsTelemetry"
```

Defined in: [src/strands/telemetry/config.py:157](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/telemetry/config.py#L157)

Set up console exporter for the tracer provider.

**Arguments**:

-   `**kwargs` - Optional keyword arguments passed directly to OpenTelemetry’s ConsoleSpanExporter initializer.

**Returns**:

-   `self` - Enables method chaining.
    
    This method configures a SimpleSpanProcessor with a ConsoleSpanExporter, allowing trace data to be output to the console. Any additional keyword arguments provided will be forwarded to the ConsoleSpanExporter.
    

#### setup\_otlp\_exporter

```python
def setup_otlp_exporter(**kwargs: Any) -> "StrandsTelemetry"
```

Defined in: [src/strands/telemetry/config.py:179](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/telemetry/config.py#L179)

Set up OTLP exporter for the tracer provider.

**Arguments**:

-   `**kwargs` - Optional keyword arguments passed directly to OpenTelemetry’s OTLPSpanExporter initializer.

**Returns**:

-   `self` - Enables method chaining.
    
    This method configures a BatchSpanProcessor with an OTLPSpanExporter, allowing trace data to be exported to an OTLP endpoint. Any additional keyword arguments provided will be forwarded to the OTLPSpanExporter.
    

#### setup\_baggage\_processor

```python
def setup_baggage_processor(
    baggage_key_predicate: BaggageKeyPredicates | None = None
) -> "StrandsTelemetry"
```

Defined in: [src/strands/telemetry/config.py:204](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/telemetry/config.py#L204)

Set up a baggage span processor for the tracer provider.

**Arguments**:

-   `baggage_key_predicate` - A predicate, or sequence of predicates, that receives a baggage key and returns True if the entry should be stamped onto spans. If None, every baggage key is recorded.

**Returns**:

-   `self` - Enables method chaining.
    
    This method registers a BaggageSpanProcessor that stamps OTel baggage entries onto spans as attributes when they start.
    

#### setup\_meter

```python
def setup_meter(
        enable_console_exporter: bool = False,
        enable_otlp_exporter: bool = False,
        *,
        meter_provider_kwargs: dict[str, Any] | None = None
) -> "StrandsTelemetry"
```

Defined in: [src/strands/telemetry/config.py:227](https://github.com/strands-agents/harness-sdk/blob/main/strands-py/src/strands/telemetry/config.py#L227)

Initialize the OpenTelemetry Meter.

**Arguments**:

-   `enable_console_exporter` - When True, attach a console metrics exporter.
-   `enable_otlp_exporter` - When True, attach an OTLP metrics exporter.
-   `meter_provider_kwargs` - Additional keyword arguments to pass to OpenTelemetry’s MeterProvider initializer (e.g., views, shutdown\_on\_exit). Passing resource or metric\_readers raises TypeError because this method supplies them.

**Returns**:

-   `self` - Enables method chaining.

**Raises**:

-   `TypeError` - If resource or metric\_readers is passed in meter\_provider\_kwargs.