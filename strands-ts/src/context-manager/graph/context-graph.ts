/**
 * `ContextGraph`: the per-agent index of Cards and links, kept next to the archive.
 *
 * It is rebuilt from `agent.messages` by {@link scan} on every sync, so it cannot drift from the conversation. The
 * only state a scan cannot recover is kept here and persisted: the Card ids already shown to the model, Cards whose
 * messages a strategy removed, span Cards, source output, and committed resolutions.
 *
 * @internal
 */

import { logger } from '../../logging/logger.js'
import type { Message } from '../../types/messages.js'
import type { JSONValue } from '../../types/json.js'
import {
  artifactTitle,
  composeDescription,
  DEFAULT_DESCRIPTION_TOKENS,
  DEFAULT_TAGS_PER_CARD,
  numericLines,
  selectTags,
  subjectTitle,
  tagCandidates,
} from './describe.js'
import { RETRIEVAL_TOOL_NAME } from '../retrieval-tool.js'
import { scan, type ScannedCard } from './scan.js'
import type { Card, CardContent, GraphSource, GraphView, Link, Resolution } from './types.js'

/** Version of the persisted state. A state of another version is ignored and the graph rebuilt by scan. */
export const GRAPH_STATE_VERSION = 1

/** Default cap on Cards before old Title-only Cards merge into span Cards. */
export const DEFAULT_MAX_CARDS = 500

/**
 * Default time a source may take on one Card before the Card keeps its rule-built text. Long enough for one call to a
 * small model, such as the one `EntityLinker` makes.
 */
export const DEFAULT_SOURCE_TIMEOUT_MS = 15_000

/** How often sources are asked about a Card whose source call failed or timed out, the first ask included. */
const MAX_SOURCE_ATTEMPTS = 3

/**
 * Options of a {@link ContextGraph}.
 *
 * @internal
 */
export interface ContextGraphOptions {
  sources?: readonly GraphSource[]
  maxCards?: number
  descriptionTokens?: number
  tagsPerCard?: number
  /** How long a source may take on one Card, in milliseconds. Defaults to {@link DEFAULT_SOURCE_TIMEOUT_MS}. */
  sourceTimeoutMs?: number
}

/** Persisted form of a graph. */
interface GraphStateData {
  version: number
  turns: number
  ids: Record<string, string>
  spans: number
  /** Cards no longer in the messages, and span Cards. */
  detached: Card[]
  sourceLinks: Link[]
  sourceDescriptions: Record<string, string>
  committed: Record<string, Resolution>
  /** Cards sources were asked about. Absent in state saved before it was kept: derived from source output then. */
  observed?: string[]
  /** What sources saved with `saveState`, by source index. Absent in state saved before sources could save. */
  sourceState?: Record<string, JSONValue>
}

/**
 * The graph index.
 *
 * @internal
 */
export class ContextGraph implements GraphView {
  private readonly _sources: readonly GraphSource[]
  private readonly _maxCards: number
  private readonly _descriptionTokens: number
  private readonly _tagsPerCard: number
  private readonly _sourceTimeoutMs: number

  private _turns = 0
  private _spans = 0
  private _ids = new Map<string, string>()
  private _live: Card[] = []
  private _detached: Card[] = []
  private _scanLinks: Link[] = []
  private _sourceLinks: Link[] = []
  private _sourceDescriptions = new Map<string, string>()
  private _observed = new Set<string>()
  /** Cards a source call failed on: the sources still to answer and the asks made so far. */
  private _retries = new Map<string, { sources: readonly GraphSource[]; attempts: number }>()
  private _committed = new Map<string, Resolution>()
  private _contents = new Map<string, CardContent>()

  constructor(options: ContextGraphOptions = {}) {
    this._sources = options.sources ?? []
    this._maxCards = options.maxCards ?? DEFAULT_MAX_CARDS
    this._descriptionTokens = options.descriptionTokens ?? DEFAULT_DESCRIPTION_TOKENS
    this._tagsPerCard = options.tagsPerCard ?? DEFAULT_TAGS_PER_CARD
    this._sourceTimeoutMs = options.sourceTimeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS
    if (!(this._maxCards >= 2)) throw new Error(`graph maxCards must be at least 2, got ${this._maxCards}`)
  }

  get cards(): readonly Card[] {
    return [...this._detached, ...this._live].sort(
      (left, right) => left.turn - right.turn || order(left) - order(right)
    )
  }

  get links(): readonly Link[] {
    return [...this._scanLinks, ...this._sourceLinks]
  }

  card(id: string): Card | undefined {
    return this._live.find((card) => card.id === id) ?? this._detached.find((card) => card.id === id)
  }

  /**
   * The Card a reference names: a Card id, an artifact's tool use id or archive key, or a ref a span Card kept.
   *
   * @param reference - What the model passed
   * @returns The Card, or undefined
   */
  resolve(reference: string): Card | undefined {
    const direct = this.card(reference)
    if (direct) return direct
    const base = reference.replace(/_\d+$/, '')
    return this.cards.find((card) => card.refs.includes(reference) || card.refs.includes(base))
  }

  /** The original content of a live Card, as the last sync saw it. */
  contentOf(id: string): CardContent | undefined {
    return this._contents.get(id)
  }

  /** Resolution a commit pass wrote for this Card; `'full'` when none did. */
  committedResolution(id: string): Resolution {
    return this._committed.get(id) ?? 'full'
  }

  /**
   * Records a committed resolution. Commit demotion only goes down, so a higher rung is ignored. The Card's
   * description is kept as it is: a rescan reads the placeholder in its place, and would otherwise describe that.
   */
  commit(id: string, resolution: Resolution): void {
    if (RANK[resolution] <= RANK[this.committedResolution(id)]) return
    const card = this.card(id)
    if (card && !this._sourceDescriptions.has(id)) this._sourceDescriptions.set(id, card.description)
    this._committed.set(id, resolution)
  }

  /**
   * Brings the graph in line with `messages`: rescans them, keeps the ids of Cards it has seen, numbers new ones, keeps
   * Cards whose messages are gone as detached, merges past `maxCards`, and asks sources about new Cards. A source that
   * failed or timed out on a Card is asked again on a later sync, up to three asks in all.
   *
   * @param messages - The agent's messages
   */
  async sync(messages: readonly Message[]): Promise<void> {
    const scanned = scan(messages)
    const live: Card[] = []
    const keyToId = new Map<string, string>()
    const artifactsPerTurn = new Map<string, number>()
    const documentFrequency = new Map<string, number>()
    const candidates = new Map<string, Map<string, number>>()

    for (const card of scanned.cards) {
      const tags = tagCandidates(card.texts.join('\n'))
      candidates.set(card.key, tags)
      for (const tag of tags.keys()) documentFrequency.set(tag, (documentFrequency.get(tag) ?? 0) + 1)
    }

    for (const scannedCard of scanned.cards) {
      const id = this._idFor(scannedCard, keyToId, artifactsPerTurn)
      keyToId.set(scannedCard.key, id)
      const turn = Number(/^[ta]-(\d+)/.exec(id)![1])
      const refs = scannedCard.toolUseId ? [scannedCard.toolUseId] : []
      const base = {
        kind: scannedCard.kind,
        turn,
        toolNames: unique(scannedCard.toolNames),
        refs,
        paths: scannedCard.paths,
      }
      const tags = selectTags(
        candidates.get(scannedCard.key)!,
        documentFrequency,
        scanned.cards.length,
        this._tagsPerCard
      )
      const ruleDescription = composeDescription(base, tags, numericLines(scannedCard.texts), this._descriptionTokens)
      const card: Card = {
        id,
        ...base,
        title: titleOf(scannedCard),
        description: this._sourceDescriptions.get(id) ?? ruleDescription,
        messageIds: scannedCard.messageIds,
        tokens: scannedCard.tokens,
        ...(scannedCard.toolUseId && { toolUseId: scannedCard.toolUseId }),
      }
      live.push(card)
      this._contents.set(id, {
        text: scannedCard.texts.join('\n'),
        ...(scannedCard.call && { call: scannedCard.call }),
      })
    }

    const liveIds = new Set(live.map((card) => card.id))
    const gone = this._live.filter((card) => !liveIds.has(card.id))
    for (const card of gone) {
      this._contents.delete(card.id)
      this._retries.delete(card.id)
    }
    this._detached = [...this._detached.filter((card) => !liveIds.has(card.id)), ...gone]
    this._live = live
    this._scanLinks = [
      ...scanned.links.flatMap((link) => {
        const from = keyToId.get(link.from)
        const to = keyToId.get(link.to)
        return from && to ? [{ ...link, from, to }] : []
      }),
      ...retrievalLinks(scanned.cards, keyToId),
    ]
    this._mergeOverflow()
    await this._observe(live.filter((card) => !this._observed.has(card.id)))
  }

  /** Serializes what a scan cannot recover. */
  toJSON(): JSONValue {
    const data: GraphStateData = {
      version: GRAPH_STATE_VERSION,
      turns: this._turns,
      ids: Object.fromEntries(this._ids),
      spans: this._spans,
      detached: this._detached,
      sourceLinks: this._sourceLinks,
      sourceDescriptions: Object.fromEntries(this._sourceDescriptions),
      committed: Object.fromEntries(this._committed),
      observed: [...this._observed],
      sourceState: this._sourceState(),
    }
    return data as unknown as JSONValue
  }

  /**
   * Loads persisted state. A missing state, or one of another version or shape, is ignored: the next {@link sync}
   * rebuilds the graph by scan.
   *
   * @param value - What {@link toJSON} returned, from `agent.appState`
   * @returns True when the state was loaded
   */
  load(value: unknown): boolean {
    if (!isGraphState(value)) {
      if (value !== undefined)
        logger.warn(
          `version=<${(value as { version?: unknown })?.version}> | context graph state unreadable, rebuilding by scan`
        )
      return false
    }
    this._turns = value.turns
    this._ids = new Map(Object.entries(value.ids))
    this._spans = value.spans
    this._detached = value.detached
    this._sourceLinks = value.sourceLinks
    this._sourceDescriptions = new Map(Object.entries(value.sourceDescriptions))
    this._committed = new Map(Object.entries(value.committed))
    this._observed = new Set(
      isStringArray(value.observed)
        ? value.observed
        : [...this._sourceDescriptions.keys(), ...this._sourceLinks.map((link) => link.from)]
    )
    if (isRecord(value.sourceState))
      for (const [index, state] of Object.entries(value.sourceState)) this._sources[Number(index)]?.loadState?.(state)
    return true
  }

  private _sourceState(): Record<string, JSONValue> {
    const state: Record<string, JSONValue> = {}
    for (const [index, source] of this._sources.entries()) {
      const saved = source.saveState?.()
      if (saved !== undefined) state[index] = saved
    }
    return state
  }

  private _idFor(card: ScannedCard, keyToId: Map<string, string>, artifactsPerTurn: Map<string, number>): string {
    const known = this._ids.get(card.key)
    if (card.kind === 'subject') {
      const id = known ?? `t-${++this._turns}`
      this._ids.set(card.key, id)
      return id
    }
    const subjectId = keyToId.get(card.turnKey)!
    const count = (artifactsPerTurn.get(card.turnKey) ?? 0) + 1
    artifactsPerTurn.set(card.turnKey, count)
    if (known) return known
    const used = new Set(this._ids.values())
    let n = count
    let id = `a-${subjectId.slice(2)}${n > 1 ? `.${n}` : ''}`
    while (used.has(id)) id = `a-${subjectId.slice(2)}.${++n}`
    this._ids.set(card.key, id)
    return id
  }

  /** Past `maxCards`, the oldest Title-only Cards (detached, or committed to title) merge into one span Card. */
  private _mergeOverflow(): void {
    const total = this._live.length + this._detached.length
    if (total <= this._maxCards) return
    const titleOnly = this.cards.filter(
      (card) => card.kind !== 'span' && (this._detached.includes(card) || this.committedResolution(card.id) === 'title')
    )
    const merging = titleOnly.slice(0, total - this._maxCards + 1)
    if (merging.length < 2) return
    const ids = new Set(merging.map((card) => card.id))
    const span: Card = {
      id: `s-${++this._spans}`,
      kind: 'span',
      turn: merging[0]!.turn,
      title: `turns ${merging[0]!.turn}-${merging.at(-1)!.turn}: ${merging.length} earlier cards`,
      description: '',
      messageIds: [],
      refs: unique(merging.flatMap((card) => card.refs)),
      toolNames: unique(merging.flatMap((card) => card.toolNames)),
      paths: unique(merging.flatMap((card) => card.paths)),
      tokens: merging.reduce((sum, card) => sum + card.tokens, 0),
      merged: merging.map((card) => card.id),
    }
    this._detached = [...this._detached.filter((card) => !ids.has(card.id)), span]
    this._live = this._live.filter((card) => !ids.has(card.id))
    for (const id of ids) this._committed.delete(id)
    logger.debug(`span=<${span.id}>, merged=<${merging.length}> | context graph merged old cards past maxCards`)
  }

  private async _observe(cards: readonly Card[]): Promise<void> {
    if (this._sources.length === 0) return
    for (const card of cards) {
      const { sources, attempts } = this._retries.get(card.id) ?? { sources: this._sources, attempts: 0 }
      const content = this._contents.get(card.id) ?? { text: '' }
      const failed: GraphSource[] = []
      for (const source of sources) if (!(await this._ask(source, card, content))) failed.push(source)
      if (failed.length > 0 && attempts + 1 < MAX_SOURCE_ATTEMPTS) {
        this._retries.set(card.id, { sources: failed, attempts: attempts + 1 })
        continue
      }
      if (failed.length > 0)
        logger.warn(
          `card=<${card.id}>, attempts=<${MAX_SOURCE_ATTEMPTS}> | context graph source kept failing, giving up on the card`
        )
      this._retries.delete(card.id)
      this._observed.add(card.id)
    }
  }

  /**
   * Asks one source about a Card, and keeps its description and links. A failed `describe` does not skip `observe`.
   * Returns false when either failed or timed out.
   */
  private async _ask(source: GraphSource, card: Card, content: CardContent): Promise<boolean> {
    const described = await this._attempt(card, 'describe', async () => {
      const description = await withTimeout(source.describe?.(card, content), this._sourceTimeoutMs)
      if (description) {
        this._sourceDescriptions.set(card.id, description)
        card.description = description
      }
    })
    const observed = await this._attempt(card, 'observe', async () => {
      const links = await withTimeout(source.observe?.(card, this), this._sourceTimeoutMs)
      for (const link of links ?? []) this._addSourceLink({ ...link, from: card.id })
    })
    return described && observed
  }

  private async _attempt(card: Card, call: 'describe' | 'observe', run: () => Promise<void>): Promise<boolean> {
    try {
      await run()
      return true
    } catch (error) {
      logger.debug(
        `card=<${card.id}>, call=<${call}>, error=<${error}> | context graph source failed, keeping the rule-built card`
      )
      return false
    }
  }

  /** Keeps a source link to a Card that exists, once: a source asked again may answer with the same link. */
  private _addSourceLink(link: Link): void {
    if (!this.card(link.to)) return
    const same = (other: Link): boolean =>
      other.kind === link.kind && other.from === link.from && other.to === link.to && other.label === link.label
    if (!this._sourceLinks.some(same)) this._sourceLinks.push(link)
  }
}

export const RANK: Record<Resolution, number> = { full: 0, description: 1, title: 2 }

function order(card: Card): number {
  return card.kind === 'subject' ? 0 : card.kind === 'span' ? -1 : 1
}

function titleOf(card: ScannedCard): string {
  if (card.kind === 'subject') return subjectTitle(card.prompt, card.toolNames, card.tokens)
  return artifactTitle(card.call?.name ?? 'tool', card.call?.input, card.tokens)
}

/**
 * `artifact` links from each `retrieve_context` result to the Card its `reference` names, a Card id or a tool use id.
 * Scan keys are tool use ids, so the scan alone cannot resolve a Card id.
 */
function retrievalLinks(cards: readonly ScannedCard[], keyToId: ReadonlyMap<string, string>): Link[] {
  const ids = new Set(keyToId.values())
  return cards.flatMap((card) => {
    if (card.call?.name !== RETRIEVAL_TOOL_NAME) return []
    const reference = (card.call.input as { reference?: unknown } | null)?.reference
    if (typeof reference !== 'string') return []
    const from = keyToId.get(card.key)
    const to = ids.has(reference) ? reference : (keyToId.get(reference) ?? keyToId.get(reference.replace(/_\d+$/, '')))
    return from && to && from !== to ? [{ kind: 'artifact' as const, from, to, weight: 1 }] : []
  })
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

async function withTimeout<T>(value: Promise<T> | T | undefined, timeoutMs: number): Promise<T | undefined> {
  if (!(value instanceof Promise)) return value
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      value,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`source did not answer within ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function isRecord(value: unknown): value is Record<string, JSONValue> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isGraphState(value: unknown): value is GraphStateData {
  if (value === null || typeof value !== 'object') return false
  const data = value as Partial<GraphStateData>
  return (
    data.version === GRAPH_STATE_VERSION &&
    typeof data.turns === 'number' &&
    typeof data.spans === 'number' &&
    typeof data.ids === 'object' &&
    Array.isArray(data.detached) &&
    Array.isArray(data.sourceLinks) &&
    typeof data.sourceDescriptions === 'object' &&
    typeof data.committed === 'object'
  )
}
