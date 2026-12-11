/**
 * Shared telemetry utilities.
 */

const DEFAULT_SERVICE_NAME = 'strands-agents'

/**
 * Get the service name, respecting the OTEL_SERVICE_NAME environment variable.
 *
 * @returns The service name from OTEL_SERVICE_NAME or the default 'strands-agents'
 */
export function getServiceName(): string {
  return globalThis.process?.env?.OTEL_SERVICE_NAME || DEFAULT_SERVICE_NAME
}

/**
 * Environment variables that, when set to the (case-insensitive) string `"true"`, silence
 * Strands' own telemetry. `OTEL_SDK_DISABLED` is the OpenTelemetry-standard flag.
 * `STRANDS_OTEL_DISABLED` is Strands-specific so a host that owns its own OpenTelemetry
 * setup can silence just Strands' spans and metrics (#1059). Consumed at the instance level
 * by `Tracer` and `Meter`, which fall back to no-op implementations when disabled.
 */
const DISABLE_ENV_VARS = ['OTEL_SDK_DISABLED', 'STRANDS_OTEL_DISABLED']

/**
 * Whether a Strands telemetry disable env var is set to `"true"`.
 *
 * @returns True when any disable env var is set to "true" (case-insensitive, trimmed)
 * @internal
 */
export function telemetryDisabled(): boolean {
  return DISABLE_ENV_VARS.some((name) => (globalThis.process?.env?.[name] ?? '').trim().toLowerCase() === 'true')
}
