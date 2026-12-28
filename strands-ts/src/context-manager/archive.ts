/**
 * L1 archive: durable storage for offloaded context content.
 *
 * When the ContextManager offloads content from the context window, the
 * original is persisted here so the agent can retrieve it on demand via the
 * retrieval tool.
 *
 * @internal
 */

import { EPHEMERAL, HOST_INDEXED, NAMESPACED, namespace as namespaceStorage, type Storage } from '../storage/storage.js'
import type { StorageSearchResult } from '../storage/storage.js'
import { Message, ToolResultBlock } from '../types/messages.js'
import type { ContentBlock } from '../types/messages.js'
import type { JSONValue } from '../types/json.js'
import { logger } from '../logging/logger.js'
import { isProtocolBlock } from './strategies/offload/target.js'
import { isOffloaded } from './placeholder.js'

/** @internal */
export const ARCHIVE_PREFIX = 'context'

function encode(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value))
}

function decode(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder().decode(bytes))
}

/**
 * An archive key, `<id>_<index>`. The id is a tool result's `toolUseId`, a message's `trackingId`,
 * or `removed-<uuid>` for messages removed together.
 *
 * @internal
 */
export interface ArchiveKey {
  /** Owner of the entry. */
  id: string
  /** Position of the entry among the owner's items. */
  index: number
}

/** @internal */
export function formatArchiveKey(key: ArchiveKey): string {
  return `${key.id}_${key.index}`
}

/**
 * Parses an archive key. The id may itself contain `_`, so the index is whatever follows the last one.
 *
 * @returns The key, or `null` when the text after the last `_` is not an index
 * @internal
 */
export function parseArchiveKey(key: string): ArchiveKey | null {
  const separator = key.lastIndexOf('_')
  if (separator <= 0) return null
  const index = key.slice(separator + 1)
  if (!/^\d+$/.test(index)) return null
  return { id: key.slice(0, separator), index: Number(index) }
}

/** The archive root for one agent's slice of one session. */
function archivePrefix(sessionId: string, agentId: string): string {
  return `${ARCHIVE_PREFIX}/${sessionId}/scopes/agent/${agentId}`
}

/**
 * Use a caller-scoped view as the exact archive root when allowed; otherwise namespace per session and agent.
 *
 * Only views from the built-in `namespace()` carry {@link NAMESPACED}, so a custom backend's own
 * `namespace()` view gets the per-agent prefix. Mirrors `strands-py`, where `_NamespacedStorage` is private.
 */
function resolveArchiveNamespace(
  storage: Storage,
  sessionId: string,
  agentId: string,
  customArchiveNamespace: boolean
): Storage {
  if (customArchiveNamespace && NAMESPACED in storage) return storage
  return namespaceStorage(storage, archivePrefix(sessionId, agentId))
}

/**
 * The archive root as the backend's own namespaced instance, or null when no instance can be scoped to
 * this archive without the strategy paying for it.
 *
 * Only {@link Archive.search} uses this. A search strategy is written against a concrete backend and
 * scopes itself to the instance it is handed — `S3Storage.prefix`, `LocalFileStorage.baseDir` — which the
 * built-in view, a plain object carrying neither, cannot express; its `search` asks the whole backend and
 * filters after, so the archive's hits have to be found in a result set already capped at the backend's
 * top-K. Reads and writes gain nothing from the concrete type and keep the built-in view, whose
 * delegation stays live against the storage the caller passed.
 *
 * A strategy holding its own index ({@link HOST_INDEXED}) is the case no instance answers: it keys the
 * index by where the storage points, so a per-archive instance opens one index per (session, agent) and
 * a strategy bound to a single index path fails on the second. Searching the backend root instead only
 * moves the binding to the root, where it collides with the stores sharing it. Null leaves the caller a
 * scan over this archive's own entries, which needs no index at all; scoping such a strategy wants a
 * prefix on the search contract rather than an instance per scope.
 */
function resolveSearchNamespace(
  storage: Storage,
  sessionId: string,
  agentId: string,
  customArchiveNamespace: boolean
): Storage | null {
  if (HOST_INDEXED in storage) return null
  if (customArchiveNamespace && NAMESPACED in storage) return storage
  return storage.namespace?.(archivePrefix(sessionId, agentId)) ?? null
}

/**
 * Wraps a Storage backend with key management and content framing for the
 * ContextManager's L1 archive.
 *
 * @internal
 */
export class Archive {
  private readonly _storage: Storage
  private readonly _searchStorage: Storage | null
  private readonly _baseStorage: Storage
  private readonly _sessionId: string

  /** Name of the base storage constructor, for diagnostic logging. */
  readonly storageTypeName: string

  constructor(storage: Storage, sessionId: string, agentId: string, options?: { customArchiveNamespace?: boolean }) {
    this._baseStorage = storage
    this._sessionId = sessionId
    const custom = options?.customArchiveNamespace ?? false
    this._storage = resolveArchiveNamespace(storage, sessionId, agentId, custom)
    this._searchStorage = resolveSearchNamespace(storage, sessionId, agentId, custom)
    this.storageTypeName = storage.constructor.name || 'unknown'
  }

  /**
   * Whether the backing storage survives process restarts, so a session snapshot can point at it
   * instead of embedding its entries.
   *
   * @returns true when the storage is not ephemeral
   */
  get isDurable(): boolean {
    return !(EPHEMERAL in this._baseStorage)
  }

  /**
   * Store a serialized block and return a deterministic reference key.
   *
   * Keys are deterministic (`<id>_<blockIndex>`) so they can be recomputed
   * from a block's position after a process restart or snapshot restore.
   *
   * @param id - Identifier component for the key (e.g. toolUseId)
   * @param blockIndex - Index of the block within the tool result
   * @param data - Serialized bytes to persist
   * @returns Reference key for retrieval
   */
  async store(id: string, blockIndex: number, data: Uint8Array): Promise<string> {
    const key = formatArchiveKey({ id, index: blockIndex })
    await this._storage.write(key, data)
    return key
  }

  /**
   * The reference an offload placeholder carries for the block it replaces, with the block stored
   * under that reference if it is not already.
   *
   * A {@link ToolResultBlock} is referenced by its `toolUseId`; the retrieval tool resolves it to
   * every stored item (`<toolUseId>_<i>`). Any other block is referenced by its position
   * (`<trackingId>_<blockIndex>`). History edits move blocks between messages and positions, so the
   * key a block was stored under on arrival can differ from its key now; storing here keeps every
   * emitted reference resolvable.
   *
   * @param block - The block about to be replaced
   * @param message - The message containing the block
   * @param blockIndex - Index of the block within the message
   * @returns The reference
   */
  async ensureArchived(block: ContentBlock, message: Message, blockIndex: number): Promise<string> {
    if (block instanceof ToolResultBlock) {
      // A result that already holds a placeholder is not the original; its items were stored before it was offloaded.
      if (block.content.some(isOffloaded)) return block.toolUseId
      if ((await this.keysOf(block.toolUseId)).length < block.content.length) await this._storeToolResult(block)
      return block.toolUseId
    }
    const key = formatArchiveKey({ id: message.trackingId, index: blockIndex })
    if (!(await this.list(key)).includes(key)) {
      await this.store(message.trackingId, blockIndex, encode(block.toJSON()))
    }
    return key
  }

  /**
   * Store messages removed from the context window as one entry.
   *
   * The reference is fresh for every removal rather than derived from the messages, because two removals can begin
   * at the same message: a later pass removes the message an earlier marker was folded into, and a server-side
   * summary always stands for the messages after message 0. Deriving it would have the second removal overwrite the
   * first, leaving the earlier content unretrievable.
   *
   * @param removed - The removed messages, in conversation order
   * @returns The reference the placeholder left in their place carries
   */
  async storeRemoved(removed: Message[]): Promise<string> {
    const reference = `removed-${globalThis.crypto.randomUUID()}`
    await this.store(reference, 0, encode(removed.map((message) => message.toJSON())))
    return reference
  }

  /**
   * Eagerly archive all content from a message on arrival.
   * Called via MessageAddedEvent so content is persisted before any strategy runs.
   * Offload placeholders are never stored: their keys belong to the originals they replaced.
   *
   * @param message - The message whose content should be persisted
   * @param skipToolUseIds - Tool results to leave out, such as the retrieval tool's own
   * @param storedKeys - Keys already in the archive; a block stored under one keeps its entry, since a
   *   restored history can hold a placeholder where the stored original was
   */
  async storeMessage(
    message: Message,
    skipToolUseIds?: ReadonlySet<string>,
    storedKeys?: ReadonlySet<string>
  ): Promise<void> {
    for (let blockIndex = 0; blockIndex < message.content.length; blockIndex++) {
      const block = message.content[blockIndex]!
      if (this._isSkipped(block, message, blockIndex, skipToolUseIds, storedKeys)) continue
      if (block instanceof ToolResultBlock) {
        await this._storeToolResult(block)
        continue
      }
      try {
        await this.store(message.trackingId, blockIndex, encode(block.toJSON()))
      } catch (error) {
        logger.warn(`trackingId=<${message.trackingId}>, error=<${error}> | failed to archive block`)
      }
    }
  }

  /**
   * The ids a message's archived blocks are keyed under: its tool result ids and its tracking id.
   * Redaction rewrites the content these ids come from, so read them before redacting.
   *
   * @param message - The message about to be redacted
   * @returns The owner ids
   */
  ownerIdsOf(message: Message): string[] {
    const toolUseIds = message.content
      .filter((block): block is ToolResultBlock => block instanceof ToolResultBlock)
      .map((block) => block.toolUseId)
    return [...toolUseIds, message.trackingId]
  }

  /**
   * Replace the blocks archived under `ownerIds` with the message's redacted content.
   * Best-effort: a storage failure is logged, not thrown, so the caller can still redact elsewhere.
   *
   * @param message - The redacted message
   * @param ownerIds - Ids from {@link ownerIdsOf}, read before redaction
   */
  async redactMessage(message: Message, ownerIds: readonly string[]): Promise<void> {
    for (const ownerId of ownerIds) {
      await this._deleteOwnedBy(ownerId)
    }
    await this.storeMessage(message)
  }

  private async _deleteOwnedBy(ownerId: string): Promise<void> {
    try {
      for (const key of await this.keysOf(ownerId)) {
        await this.delete(key)
      }
    } catch (error) {
      logger.warn(`ownerId=<${ownerId}>, error=<${error}> | failed to delete archived blocks`)
    }
  }

  private _isSkipped(
    block: ContentBlock,
    message: Message,
    blockIndex: number,
    skipToolUseIds?: ReadonlySet<string>,
    storedKeys?: ReadonlySet<string>
  ): boolean {
    if (isProtocolBlock(block)) return true
    if (block instanceof ToolResultBlock) {
      if (skipToolUseIds?.has(block.toolUseId) || block.content.some(isOffloaded)) return true
      return storedKeys !== undefined && [...storedKeys].some((key) => parseArchiveKey(key)?.id === block.toolUseId)
    }
    if (isOffloaded(block)) return true
    return storedKeys?.has(formatArchiveKey({ id: message.trackingId, index: blockIndex })) ?? false
  }

  /**
   * Retrieve previously archived content as its serialized JSON form.
   *
   * @param reference - Key returned by a previous store call
   * @returns The deserialized block data (from `toJSON()`), or null if not found
   */
  async retrieve(reference: string): Promise<{ data: unknown } | null> {
    const bytes = await this._storage.read(reference)
    if (bytes === null) return null
    return { data: decode(bytes) }
  }

  /**
   * List archived references, optionally only those starting with `prefix`.
   */
  async list(prefix = ''): Promise<string[]> {
    return this._storage.list(prefix)
  }

  /**
   * The archive keys the backing storage's search strategy ranks for `query`, best-first, or null when
   * there is no strategy to ask, none that scopes to this archive, or it could not answer.
   *
   * Scored by whichever strategy the storage is configured with — BM25, vector similarity — over the
   * archive alone, because the archive root is the backend's own namespaced view and a strategy scopes
   * itself to the instance it is given; {@link resolveSearchNamespace} covers the strategies no instance
   * scopes. Returns null rather than throwing so a strategy that cannot index this view leaves the
   * caller a complete, if lexically scored, scan to fall back to; an empty array means the strategy
   * answered and nothing matched.
   */
  async search(query: string): Promise<StorageSearchResult[] | null> {
    const storage = this._searchStorage
    if (!storage?.search) return null
    try {
      return await storage.search(query)
    } catch (error) {
      logger.warn(`storage=<${this.storageTypeName}>, error=<${error}> | archive search strategy failed`)
      return null
    }
  }

  /**
   * The keys stored under `id`, in index order. A prefix list alone also returns ids that extend this one.
   */
  async keysOf(id: string): Promise<string[]> {
    return (await this.list(`${id}_`))
      .map((key) => ({ key, parsed: parseArchiveKey(key) }))
      .filter(({ parsed }) => parsed?.id === id)
      .sort((left, right) => left.parsed!.index - right.parsed!.index)
      .map(({ key }) => key)
  }

  /**
   * Delete an archived entry.
   */
  async delete(reference: string): Promise<void> {
    await this._storage.delete(reference)
    logger.debug(`reference=<${reference}> | archive entry deleted`)
  }

  /**
   * Delete all entries in this archive instance.
   *
   * On a caller-scoped archive this deletes the whole view, including other agents' entries.
   * Not called during session deletion; kept for parity with `strands-py`.
   */
  async clear(): Promise<void> {
    const keys = await this.list()
    await Promise.all(keys.map((key) => this.delete(key)))
  }

  /**
   * Delete all archive data for this session across all agents.
   *
   * Scans `context/<sessionId>/` on the base storage to catch data from every
   * agent that wrote to the session. This covers every key {@link clear}
   * would delete for the default per-agent root. An archive rooted at a
   * caller-scoped view may be shared beyond this session, so its data is left
   * to the caller, including keys written under the pre-sharing
   * `context/...` layout.
   */
  async clearSession(): Promise<void> {
    // resolveArchiveNamespace returns the view itself only when it is the caller-scoped root.
    // Same identity check as `strands-py` (`self._storage is self._base_storage`).
    if (this._storage === this._baseStorage) {
      logger.debug(`session_id=<${this._sessionId}> | skipping archive deletion, archive is caller-scoped`)
      return
    }
    const prefix = `${ARCHIVE_PREFIX}/${this._sessionId}/`
    const keys = await this._baseStorage.list(prefix)
    await Promise.all(keys.map((key) => this._baseStorage.delete(key)))
  }

  /**
   * Serialize all archive entries into a plain object for snapshot persistence.
   *
   * On a caller-scoped archive this captures every entry in the shared view, not only this
   * agent's, and {@link loadSnapshot} writes them all back. Same as `strands-py`.
   *
   * @returns Map of reference keys to their stored JSON values
   */
  async takeSnapshot(): Promise<Record<string, JSONValue>> {
    const keys = await this.list()
    const results = await Promise.all(keys.map((key) => this.retrieve(key).then((result) => [key, result] as const)))
    const entries: Record<string, JSONValue> = {}
    for (const [key, result] of results) {
      if (result) {
        entries[key] = result.data as JSONValue
      }
    }
    return entries
  }

  /**
   * Restore archive entries from a previously captured snapshot.
   *
   * @param entries - Map of reference keys to their JSON values (from {@link takeSnapshot})
   */
  async loadSnapshot(entries: Record<string, JSONValue>): Promise<void> {
    await Promise.all(Object.entries(entries).map(([key, data]) => this._storage.write(key, encode(data))))
  }

  private async _storeToolResult(block: ToolResultBlock): Promise<void> {
    for (let blockIndex = 0; blockIndex < block.content.length; blockIndex++) {
      const item = block.content[blockIndex]!
      try {
        await this.store(block.toolUseId, blockIndex, encode(item.toJSON()))
      } catch (error) {
        logger.warn(
          `toolUseId=<${block.toolUseId}>, blockIndex=<${blockIndex}>, error=<${error}> | failed to archive sub-block`
        )
      }
    }
  }
}
