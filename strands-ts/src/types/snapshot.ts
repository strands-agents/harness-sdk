/**
 * Shared snapshot types for agent and multi-agent snapshots.
 */

import type { JSONValue } from './json.js'

/**
 * Current schema version of the snapshot format.
 */
export const SNAPSHOT_SCHEMA_VERSION = '1.0'

/**
 * Scope defines the context for snapshot data.
 */
export type Scope = 'agent' | 'multiAgent'

/**
 * Point-in-time capture of agent or orchestrator state.
 */
export interface Snapshot {
  /** Scope identifying the snapshot context (agent or multi-agent). */
  scope: Scope
  /** Schema version string for forward compatibility. */
  schemaVersion: string
  /** ISO 8601 timestamp of when snapshot was created. */
  createdAt: string
  /** Framework-owned state data. */
  data: Record<string, JSONValue>
  /** Application-owned data. Strands does not read or modify this. */
  appData: Record<string, JSONValue>
}

/**
 * A snapshot as it comes off storage, carrying either SDK's spelling of the envelope.
 *
 * @internal
 */
export interface StoredSnapshot {
  /** Scope identifying the snapshot context (agent or multi-agent). */
  scope: Scope
  /** Schema version string. */
  schemaVersion?: string
  /** Schema version string, as strands-py spells it. */
  schema_version?: string
  /** ISO 8601 creation timestamp. */
  createdAt?: string
  /** ISO 8601 creation timestamp, as strands-py spells it. */
  created_at?: string
  /** Framework-owned state data. */
  data: Record<string, JSONValue>
  /** Application-owned data. */
  appData?: Record<string, JSONValue>
  /** Application-owned data, as strands-py spells it. */
  app_data?: Record<string, JSONValue>
}

const AGENT_SCOPE_PYTHON_KEYS: Record<string, string> = {
  system_prompt: 'systemPrompt',
  model_state: 'modelState',
  interrupt_state: 'interrupts',
}

/**
 * Returns `data` with this SDK's spelling added beside each snake_case key it carries.
 *
 * A null value carries over, since `loadSnapshot` reads a present null `systemPrompt` as "clear it".
 */
function addCamelCaseDataKeys(data: Record<string, JSONValue>): Record<string, JSONValue> {
  const spelled = { ...data }
  for (const [pythonKey, key] of Object.entries(AGENT_SCOPE_PYTHON_KEYS)) {
    const value = spelled[pythonKey]
    if (value !== undefined && !(key in spelled)) {
      spelled[key] = value
    }
  }
  return spelled
}

/**
 * Reads a snapshot written by any Strands SDK into this SDK's keys.
 *
 * Python's envelope spellings are dropped rather than kept beside this SDK's, because a snapshot
 * carrying both is one `serde` rejects as a duplicate field, so re-saving a loaded snapshot would
 * write a file strands-rs cannot read. Every other key survives, including unrecognized ones from a
 * future schema version. A snapshot carrying neither spelling of the version stays unversioned,
 * which `loadSnapshot` reports as it does any version it does not support.
 *
 * @param stored - A snapshot parsed from storage
 * @returns The snapshot under this SDK's keys, re-saveable by any Strands SDK
 * @internal
 */
export function normalizeSnapshot(stored: StoredSnapshot): Snapshot {
  const { schema_version, created_at, app_data, ...rest } = stored
  return {
    ...rest,
    schemaVersion: stored.schemaVersion ?? schema_version,
    createdAt: stored.createdAt ?? created_at,
    data: addCamelCaseDataKeys(stored.data),
    appData: stored.appData ?? app_data ?? {},
  } as Snapshot
}
