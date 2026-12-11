/**
 * Context offloading plugin for Strands Agents.
 *
 * `ContextOffloader` is deprecated and is removed in v2.0.0. Use the Agent's `contextManager`
 * parameter with `Offload.truncate` strategies instead. See
 * {@link https://strandsagents.com/docs/user-guide/sdk/context-management/#migrating-to-the-strategy-api | the migration guide}.
 *
 * This module provides the ContextOffloader plugin and Storage backends for
 * automatically offloading oversized tool results to external storage, replacing
 * them with truncated previews and actionable storage references.
 *
 * @example
 * ```typescript
 * import { Agent } from '@strands-agents/sdk'
 * import { ContextOffloader, InMemoryStorage } from '@strands-agents/sdk/vended-plugins/context-offloader'
 *
 * const agent = new Agent({
 *   model,
 *   plugins: [new ContextOffloader({ storage: new InMemoryStorage() })],
 * })
 * ```
 */

export { ContextOffloader } from './plugin.js'
export type { ContextOffloaderConfig } from './plugin.js'
export type { Storage, FileStorageOptions } from './storage.js'
export { InMemoryStorage, FileStorage, S3Storage } from './storage.js'
