/**
 * OpenTelemetry telemetry support for Strands Agents SDK.
 *
 * This module provides `setupTracer()` to configure a NodeTracerProvider
 * with OTLP or console exporters, and `setupMeter()` to configure a
 * MeterProvider for OTEL metrics export. The Agent class handles tracing
 * and metrics internally once telemetry is configured.
 *
 * Either of the following environment variables, set to `"true"`, silences
 * Strands' own spans and metrics. They differ in blast radius:
 *
 * - `OTEL_SDK_DISABLED`: the OpenTelemetry-standard flag. OTel distributions
 *   that honor it (such as `@opentelemetry/sdk-node`) suppress the host
 *   application's own telemetry as well.
 * - `STRANDS_OTEL_DISABLED`: Strands-specific. The host application's own
 *   OpenTelemetry pipeline keeps recording; only Strands' spans and metrics
 *   are silenced. Use this one to keep your own instrumentation while
 *   silencing Strands.
 *
 * Both are read when an agent's tracer and meter are constructed, so set them
 * before creating the `Agent`.
 *
 * @example Basic setup with OTLP exporter
 * ```typescript
 * import { Agent } from '@strands-agents/sdk'
 * import { setupTracer, setupMeter } from '@strands-agents/sdk/telemetry'
 *
 * // Configure telemetry with OTLP exporter
 * setupTracer({ exporters: { otlp: true } })
 * setupMeter({ exporters: { otlp: true } })
 *
 * // Agent automatically traces invocations and emits metrics
 * const agent = new Agent()
 * ```
 *
 * @example Using your own OpenTelemetry provider
 * ```typescript
 * import { Agent } from '@strands-agents/sdk'
 * import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node'
 *
 * // Set up your own provider
 * const provider = new NodeTracerProvider()
 * provider.register()
 *
 * // Agent automatically uses your provider via the global OTel API
 * const agent = new Agent()
 * ```
 */

export { setupTracer, getTracer, setupMeter, getMeter } from './config.js'
export type { TracerConfig, MeterConfig, BaggageKeyPredicate, BaggageKeyPredicates } from './config.js'
