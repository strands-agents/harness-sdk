/**
 * Spec plumbing for first-party packages that build their own spawning tools. Import from
 * `@strands-agents/sdk/internal` only when building on the SDK's internals — nothing here is
 * covered by the public API's compatibility guarantees.
 *
 * @internal
 */

export { _resolveSpecs, _toSchemaProperties } from './multiagent/spec.js'
