/**
 * What `retrieve_context` reads from the context graph: Card refs, Cards as query candidates, and `related`.
 *
 * @internal
 */

import type { ContextGraph } from './context-graph.js'
import type { QueryCandidate } from '../retrieval-query.js'
import { RETRIEVAL_TOOL_NAME } from '../retrieval-tool.js'
import type { Card } from './types.js'

/** Neighbors listed by `related`. */
const MAX_RELATED = 10
const CHARS_PER_TOKEN = 4
/** Budget of a `related` result, in tokens. */
export const DEFAULT_RELATED_TOKENS = 1_200

/**
 * One line naming a Card for the model: its ref, title, and where to read it.
 *
 * @param card - The Card
 * @returns `[card <id>] <title> [ref: <ref>]`
 */
export function cardLine(card: Card): string {
  const refs = card.kind === 'span' ? card.refs : card.refs.slice(0, 1)
  return `[card ${card.id}] ${card.title}${refs.length > 0 ? ` [ref: ${refs.join(', ')}]` : ''}`
}

/**
 * The content of a Card ref, for `retrieve_context({ reference })` when the ref is no archive key. An artifact Card
 * reads through to its archived tool result; this covers the rest: a live Card's content as the conversation holds
 * it, and the refs of a detached or span Card.
 *
 * @param graph - The agent's graph
 * @param card - The Card the ref named
 * @param maxChars - Budget of the result
 * @returns The text to return
 */
export function cardContent(graph: ContextGraph, card: Card, maxChars: number): string {
  const content = graph.contentOf(card.id)
  if (content && content.text) {
    const header = `${cardLine(card)}\n\n`
    const room = maxChars - header.length
    return content.text.length <= room
      ? header + content.text
      : `${header}${content.text.slice(0, room)}\n\n[truncated]`
  }
  const lines = [cardLine(card)]
  if (card.description) lines.push(card.description)
  if (card.merged) lines.push(`merged cards: ${card.merged.join(', ')}`)
  if (card.refs.length > 0) lines.push('Pass one of the refs as reference to read the original.')
  else lines.push('This card is no longer in the conversation and kept no archived original.')
  return clip(lines.join('\n'), maxChars)
}

/**
 * Live Cards as query candidates, so `query` finds a turn whose content is still in the conversation. Artifacts that
 * the archive holds are left to the archive's own candidates, so a result is listed once. A `retrieve_context` result
 * is left out too: it copies the source it read (or, for a `query`, quotes several), and the source is a candidate itself.
 *
 * @param graph - The agent's graph
 * @param archived - Refs the archive already offers
 * @returns The candidates
 */
export function cardCandidates(graph: ContextGraph, archived: ReadonlySet<string>): QueryCandidate[] {
  return graph.cards.flatMap((card) => {
    if (card.toolUseId && archived.has(card.toolUseId)) return []
    const content = graph.contentOf(card.id)
    if (card.kind === 'artifact' && content?.call?.name === RETRIEVAL_TOOL_NAME) return []
    const text = content?.text
    return text
      ? [{ reference: card.id, text, label: card.title, ...(card.kind === 'subject' && { messageText: true }) }]
      : []
  })
}

/**
 * A Card's nearest neighbors over its links, in both directions, by link weight then recency.
 *
 * @param graph - The agent's graph
 * @param reference - A Card ref or archive ref
 * @param maxTokens - Budget of the result
 * @returns The neighbors as one line each
 * @throws Error when the reference names no Card
 */
export function relatedCards(graph: ContextGraph, reference: string, maxTokens = DEFAULT_RELATED_TOKENS): string {
  const card = graph.resolve(reference)
  if (!card) {
    throw new Error(`no card for ${reference}. Pass a card id such as "t-3" or a ref from "[ref: <id>]".`)
  }
  const weights = new Map<string, { weight: number; kinds: Set<string> }>()
  for (const link of graph.links) {
    const other = link.from === card.id ? link.to : link.to === card.id ? link.from : undefined
    if (!other || other === card.id) continue
    const entry = weights.get(other) ?? { weight: 0, kinds: new Set<string>() }
    entry.weight = Math.max(entry.weight, link.weight)
    entry.kinds.add(link.label ? `${link.kind}: ${link.label}` : link.kind)
    weights.set(other, entry)
  }
  const neighbors = [...weights]
    .flatMap(([id, entry]) => {
      const neighbor = graph.card(id)
      return neighbor ? [{ neighbor, ...entry }] : []
    })
    .sort((left, right) => right.weight - left.weight || right.neighbor.turn - left.neighbor.turn)
    .slice(0, MAX_RELATED)
  if (neighbors.length === 0) return `${cardLine(card)}\n\nNo related cards.`
  const lines = neighbors.map(({ neighbor, kinds }) => `- ${cardLine(neighbor)} (${[...kinds].join(', ')})`)
  return clip(`Cards related to ${cardLine(card)}:\n${lines.join('\n')}`, maxTokens * CHARS_PER_TOKEN)
}

function clip(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n\n[truncated]`
}
