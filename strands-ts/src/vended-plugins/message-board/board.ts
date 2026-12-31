/**
 * The team's shared board: what one member learned, written once and readable by every member.
 *
 * This is the channel direct mail cannot be. A post is addressed to a subject rather than a
 * recipient, so a broadcast costs one call instead of one message per peer, and reading is
 * non-destructive — a teammate spawned an hour later still finds what was posted before it existed.
 *
 * The author is stamped by the tool that posts it, never supplied, so no member can post as another.
 * The `body` is never interpreted: the board records who said something, about what, and when, and
 * takes no position on whether it is true.
 */

import type { Storage } from '../../storage/storage.js'

/** Shown by `render()` when the board holds nothing. */
const EMPTY_MESSAGE = 'Nothing has been posted to the board yet.'

/**
 * How many entries an index renders before it starts costing more than it tells anyone.
 *
 * @internal
 */
export const BOARD_INDEX_LIMIT = 12

/** What a member posts to the board. */
export interface BoardPost {
  /** Name of the member posting it. Stamped by the tool, never taken from the model. */
  author: string
  /** What the post is about — a file path, a module, a task id. Peers query by this. */
  subject: string
  /** The one-line point, which is what peers see in their index. */
  claim: string
  /** Optional detail, read only by a member that asks for this subject. */
  body?: string
}

/** A post as the board stores it. */
export interface BoardEntry extends BoardPost {
  /** Id peers cite this entry by. */
  id: string
}

/** Which entries to read back. An omitted field does not narrow the result. */
export interface BoardQuery {
  /** Only entries whose subject contains this, case-insensitively. */
  subject?: string
  /** Only entries posted by this member. */
  author?: string
  /** At most this many entries, taking the most recent. */
  limit?: number
}

/** Configuration for {@link Board}. */
export interface BoardConfig {
  /** Backend the board is persisted to. */
  storage: Storage
  /** Key the board is stored under. */
  key: string
}

/**
 * An append-only board over a {@link Storage} backend.
 *
 * Entries are never removed or edited: a correction is another post on the same subject, so the
 * record of who thought what, when stays intact.
 *
 * @internal
 */
export class Board {
  private readonly _storage: Storage
  private readonly _key: string
  private _writes: Promise<unknown> = Promise.resolve()

  /**
   * @param config - Backend and key. See {@link BoardConfig}.
   */
  constructor(config: BoardConfig) {
    this._storage = config.storage
    this._key = config.key
  }

  /**
   * Reads the whole board.
   *
   * @returns Every entry, oldest first
   */
  async entries(): Promise<BoardEntry[]> {
    const bytes = await this._storage.read(this._key)
    if (bytes === null) {
      return []
    }
    const stored: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return Array.isArray(stored) ? stored.map((entry, index) => toStoredEntry(entry, index)) : []
  }

  /**
   * Appends an entry.
   *
   * Appends are serialized per instance, so two members posting at the same time cannot overwrite
   * each other with a stale snapshot of the board.
   *
   * @param post - What to record, with its author already stamped
   * @returns The stored entry, with the id assigned to it
   * @throws Error if the subject or claim is empty
   */
  async post(post: BoardPost): Promise<BoardEntry> {
    const append = this._writes.then(async () => {
      const entries = await this.entries()
      const entry = toEntry(post, `note-${entries.length + 1}`)
      await this._store([...entries, entry])
      return entry
    })
    // A rejected append must not poison the queue for the appends behind it.
    this._writes = append.catch(() => undefined)
    return append
  }

  /**
   * Reads the entries matching a query.
   *
   * @param query - Which entries to return. Omit to read the whole board.
   * @returns The matching entries, oldest first
   */
  async read(query: BoardQuery = {}): Promise<BoardEntry[]> {
    const matched = (await this.entries()).filter((entry) => matches(entry, query))
    return query.limit !== undefined ? matched.slice(-query.limit) : matched
  }

  /**
   * Renders the most recent entries as an index: enough for a member to tell whether a subject is
   * worth asking about, without paying for every body on every turn.
   *
   * @param limit - How many of the most recent entries to show. Defaults to `12`.
   * @returns One line per entry, or a note that the board is empty
   */
  async render(limit: number = BOARD_INDEX_LIMIT): Promise<string> {
    return renderIndex(await this.read({ limit }))
  }

  private async _store(entries: BoardEntry[]): Promise<void> {
    await this._storage.write(this._key, new TextEncoder().encode(JSON.stringify(entries)))
  }
}

/**
 * Renders entries as one index line each: the subject, who posted it, and the claim.
 *
 * @internal
 * @param entries - The entries to render, as returned by `read()`
 * @returns One line per entry, or a note that the board is empty
 */
export function renderIndex(entries: BoardEntry[]): string {
  if (entries.length === 0) {
    return EMPTY_MESSAGE
  }
  return entries.map((entry) => `  ${entry.id} [${entry.subject}] @${entry.author}: ${entry.claim}`).join('\n')
}

/**
 * Renders entries in full, for the member that asked about a subject.
 *
 * @internal
 * @param entries - The entries to render, as returned by `read()`
 * @returns The index line for each entry, followed by its body where it has one
 */
export function renderEntries(entries: BoardEntry[]): string {
  if (entries.length === 0) {
    return EMPTY_MESSAGE
  }
  return entries
    .map((entry) => {
      const head = `  ${entry.id} [${entry.subject}] @${entry.author}: ${entry.claim}`
      return entry.body ? `${head}\n${indent(entry.body)}` : head
    })
    .join('\n\n')
}

/** Whether an entry satisfies every field the query names. */
function matches(entry: BoardEntry, query: BoardQuery): boolean {
  if (query.author !== undefined && entry.author !== query.author) {
    return false
  }
  if (query.subject === undefined) {
    return true
  }
  return entry.subject.toLowerCase().includes(query.subject.toLowerCase())
}

/** Builds a stored entry from a post, rejecting what the board cannot record. */
function toEntry(post: BoardPost, id: string): BoardEntry {
  const subject = post.subject.trim()
  const claim = post.claim.trim()
  if (!subject) {
    throw new Error('subject | must be a non-empty string')
  }
  if (!claim) {
    throw new Error('claim | must be a non-empty string')
  }
  return {
    id,
    author: post.author,
    subject,
    claim,
    ...(post.body !== undefined && { body: post.body }),
  }
}

/** Reads back one stored entry, filling in fields a board written by an older version lacks. */
function toStoredEntry(stored: unknown, index: number): BoardEntry {
  const entry = (stored ?? {}) as Partial<BoardEntry>
  return {
    id: entry.id ?? `note-${index + 1}`,
    author: entry.author ?? 'unknown',
    subject: entry.subject ?? '',
    claim: entry.claim ?? '',
    ...(entry.body !== undefined && { body: entry.body }),
  }
}

/** Indents a body so it reads as part of its entry rather than as a new one. */
function indent(body: string): string {
  return body
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n')
}
