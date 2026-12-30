/**
 * Scoring of Cards against the turn's question, for `Offload.graph` to rank what to demote first.
 */

import { queryTokensOf } from '../retrieval-query.js'
import { tokenOverlapScore } from '../../storage/search/keyword.js'
import type { GraphView } from './types.js'

/** Share of a neighbor's score a Card takes on, for the strongest link into it. */
const PROPAGATION = 0.5

/**
 * What a {@link GraphScorer} sees of one pass.
 *
 * @experimental
 */
export interface GraphScoreInput {
  graph: GraphView
  /** The turn's question: the prompt that opened the turn and the latest assistant message. */
  question: string
  /** The original text of each Card by id, as it was before any demotion. A Card without text has no entry. */
  contents: ReadonlyMap<string, string>
}

/**
 * Scores Cards for `Offload.graph`: the higher the score, the later a Card is demoted. Implementations are
 * replaceable through the `scorer` key of `ContextManagerConfig.graph`.
 *
 * @experimental
 */
export interface GraphScorer {
  /**
   * @param input - The Cards, links, question and original contents of this pass
   * @returns One score per Card id; a Card left out scores 0
   */
  score(input: GraphScoreInput): Promise<ReadonlyMap<string, number>> | ReadonlyMap<string, number>
}

/**
 * The default scorer: the share of the question's stemmed terms found in a Card's original content, plus half of the
 * strongest score among the Cards linked to it. It makes no model call.
 *
 * @experimental
 */
export class LexicalScorer implements GraphScorer {
  score({ graph, question, contents }: GraphScoreInput): ReadonlyMap<string, number> {
    const terms = queryTokensOf(question)
    const own = new Map<string, number>()
    for (const card of graph.cards) {
      const text = contents.get(card.id)
      own.set(card.id, text && terms.size > 0 ? tokenOverlapScore(terms, text) / terms.size : 0)
    }
    const boost = new Map<string, number>()
    for (const { from, to, weight } of graph.links) {
      boost.set(to, Math.max(boost.get(to) ?? 0, weight * (own.get(from) ?? 0)))
      boost.set(from, Math.max(boost.get(from) ?? 0, weight * (own.get(to) ?? 0)))
    }
    return new Map([...own].map(([id, score]) => [id, score + PROPAGATION * (boost.get(id) ?? 0)]))
  }
}
