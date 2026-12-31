import type { JSONValue } from '../../types/json.js'
import type { StateStore } from '../../state-store.js'
import type { Storage } from '../../storage/storage.js'

/**
 * A {@link Storage} view over an agent's `appState`, so a construct that persists through `Storage`
 * gets session persistence without configuring a backend.
 *
 * Values are stored parsed rather than as bytes: `appState` holds `JSONValue`, and both session
 * snapshots and the CLI read these keys as structured state rather than an encoded blob.
 *
 * @internal
 */
export class AppStateStorage implements Storage {
  private readonly _state: StateStore

  /**
   * @param state - The agent state to read and write through
   */
  constructor(state: StateStore) {
    this._state = state
  }

  /**
   * Stores `data`, parsed, under `key`.
   *
   * @param key - State key to write
   * @param data - JSON-encoded bytes
   * @throws Error if `data` is not valid JSON
   */
  async write(key: string, data: Uint8Array): Promise<void> {
    this._state.set(key, JSON.parse(new TextDecoder().decode(data)) as JSONValue)
  }

  /**
   * Reads the value at `key`, re-encoded as JSON bytes.
   *
   * @param key - State key to read
   * @returns The encoded value, or `null` if the key is unset
   */
  async read(key: string): Promise<Uint8Array | null> {
    const value = this._state.get(key)
    return value === undefined ? null : new TextEncoder().encode(JSON.stringify(value))
  }

  /**
   * Removes `key` from state.
   *
   * @param key - State key to delete
   */
  async delete(key: string): Promise<void> {
    this._state.delete(key)
  }

  /**
   * Lists state keys beginning with `prefix`.
   *
   * @param prefix - Key prefix; an empty string lists every key
   * @returns The matching keys, sorted ascending
   */
  async list(prefix: string): Promise<string[]> {
    return this._state
      .keys()
      .filter((key) => key.startsWith(prefix))
      .sort()
  }
}
