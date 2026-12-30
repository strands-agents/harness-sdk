/**
 * Data model of the context graph: Cards, the links between them, and the sources that add to them.
 *
 * The graph holds addresses and derived text, never copies of messages. Originals stay in `agent.messages` and the
 * archive; a Card names them by `trackingId` and archive reference.
 */

import type { LocalAgent } from '../../types/agent.js'
import type { JSONValue } from '../../types/json.js'

/**
 * What a Card stands for: a turn of dialogue (`subject`), one tool result (`artifact`), or old Title-only Cards merged
 * past `maxCards` (`span`).
 *
 * @experimental
 */
export type CardKind = 'subject' | 'artifact' | 'span'

/**
 * How much of a Card reaches the model, highest first. Demotion goes one rung at a time.
 *
 * @experimental
 */
export type Resolution = 'full' | 'description' | 'title'

/**
 * Edge kinds. `follows`, `tool` and `artifact` come from the scan, `similar` from a scorer, `code` from a
 * {@link GraphSource} that supplies code relationships.
 *
 * @experimental
 */
export type LinkKind = 'follows' | 'tool' | 'artifact' | 'similar' | 'code'

/**
 * A node of the graph.
 *
 * @experimental
 */
export interface Card {
  /** Card ref: `t-<turn>` for a subject, `a-<turn>.<n>` for an artifact, `s-<n>` for a span. */
  id: string
  kind: CardKind
  /** One-based turn the Card belongs to; a span Card carries its first turn. */
  turn: number
  /** SDK-templated: tool name, path, size and ref. Never free text from content. */
  title: string
  /** Rule-built, or written by a {@link GraphSource}. Shown to the model only after demotion; never scored. */
  description: string
  /** `trackingId`s of the messages the Card covers, in order. An artifact names the message holding its result. */
  messageIds: string[]
  /** Archive references of the Card's content: tool use ids for artifacts, the refs a span Card kept. */
  refs: string[]
  /** Tool use id of an artifact's result. */
  toolUseId?: string
  /** Tool names the Card touches. */
  toolNames: string[]
  /** File paths the Card touches, from tool inputs. */
  paths: string[]
  /** Size of the Card's content at full resolution, in tokens. */
  tokens: number
  /** Ids of the Cards a span Card replaced. */
  merged?: string[]
}

/**
 * A directed edge between two Cards.
 *
 * @experimental
 */
export interface Link {
  kind: LinkKind
  from: string
  to: string
  /** Edge weight in [0, 1]. 1 for structural links. */
  weight: number
  /** What the link is about, such as `'imports TaxCalculator'` on a `code` link. */
  label?: string
}

/**
 * Something that adds to the graph as Cards arrive: links, a better description, or both. A source that fails or is
 * slow on a Card adds nothing for that call, and the Card keeps its rule-built description. When either `describe` or
 * `observe` failed or timed out on a Card, the source is asked again about that Card on a later sync, up to three asks
 * in all; both calls run again, so a source that returns the same link twice adds it once. A failed `describe` does not
 * stop `observe` from running in the same ask. A source that answered is not asked again about that Card. After the
 * last ask the graph logs a warning and stops asking.
 *
 * @experimental
 */
export interface GraphSource {
  /** Called once with the agent the graph belongs to, before any Card is observed. */
  init?(agent: LocalAgent): void
  /**
   * Links from `card` to other Cards. Called once per Card, after it is built. Asked again on a later sync when this
   * source failed or timed out on the Card, in `observe` or in `describe`.
   */
  observe?(card: Card, graph: GraphView): Promise<Omit<Link, 'from'>[]> | Omit<Link, 'from'>[]
  /**
   * A description of `card` to use instead of the rule-built one, or undefined to keep it. Throwing, or not answering
   * in time, keeps the rule-built one. Asked again on a later sync when this source failed or timed out on the Card,
   * in `describe` or in `observe`.
   */
  describe?(card: Card, content: CardContent): Promise<string | undefined> | string | undefined
  /**
   * What the source needs to keep across a session restore, saved with the graph. Called on every save. Return
   * undefined when there is nothing to keep.
   */
  saveState?(): JSONValue | undefined
  /**
   * Gets back what {@link GraphSource.saveState} returned, before any Card is observed. Not called when nothing was
   * saved.
   */
  loadState?(state: JSONValue): void
}

/**
 * The original content of a Card, as a source sees it: the texts of its blocks and the tool call behind an artifact.
 *
 * @experimental
 */
export interface CardContent {
  text: string
  /** The call whose result an artifact holds. */
  call?: { name: string; input: unknown }
}

/**
 * Read access to the graph for sources and scorers.
 *
 * @experimental
 */
export interface GraphView {
  /** Every Card, in turn order. */
  readonly cards: readonly Card[]
  /** Every link. */
  readonly links: readonly Link[]
  /** The Card with this id. */
  card(id: string): Card | undefined
}
