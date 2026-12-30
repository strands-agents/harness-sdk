/**
 * Search across everything `retrieve_context` can reach, for `retrieve_context({ query })`.
 *
 * Main's {@link KeywordSearchStrategy} scores whole storage entries, so it can rank archived content but cannot say
 * which lines matched. This module ranks by the same stemmed token overlap and then returns the matching lines of each
 * hit, so a result stays useful under a small budget.
 *
 * @internal
 */

import { STOP_WORDS, stem, tokenize, tokenOverlapScore } from '../storage/search/keyword.js'

/** Default budget of a query result, in tokens. Matches #6317's `DEFAULT_QUERY_TOKENS`. */
export const DEFAULT_QUERY_TOKENS = 2_400

const CHARS_PER_TOKEN = 4
/** Lines kept from one hit, so one long match cannot use the whole budget. */
const MAX_LINES_PER_HIT = 12
/** Hits listed in one result. */
const MAX_HITS = 8

/** Something a query can find: an archive entry, or (once the graph lands) a Card. */
export interface QueryCandidate {
  /** What to pass to `retrieve_context({ reference })` to read it in full. */
  reference: string
  /** The text scored and quoted. */
  text: string
  /** A short label shown before the matching lines, such as a Card title. */
  label?: string
  /** Only the text of a conversation message, which repeats the query's own words; ranked below any other match. */
  messageText?: boolean
}

/** A ranked candidate and the lines of it that matched. */
export interface QueryHit {
  reference: string
  label?: string
  messageText?: boolean
  score: number
  lines: Array<{ line: number; text: string }>
}

/** The stemmed, stop-word-free tokens of `query`. Empty when the query has nothing to match on. */
export function queryTokensOf(query: string): Set<string> {
  return new Set([...tokenize(query)].filter((token) => !STOP_WORDS.has(token)).map(stem))
}

/**
 * Ranks candidates by stemmed token overlap with `query`, highest first, ties in candidate order. Message text ranks
 * below every other match, whatever its score.
 *
 * @param candidates - What to search
 * @param query - The model's query
 * @returns The candidates with at least one matching token, with their matching lines
 */
export function rankCandidates(candidates: readonly QueryCandidate[], query: string): QueryHit[] {
  const tokens = queryTokensOf(query)
  if (tokens.size === 0) return []
  const hits: QueryHit[] = []
  for (const candidate of candidates) {
    const score = tokenOverlapScore(tokens, candidate.text)
    if (score === 0) continue
    const lines = candidate.text
      .split('\n')
      .map((text, index) => ({ line: index + 1, text, score: tokenOverlapScore(tokens, text) }))
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score || left.line - right.line)
      .slice(0, MAX_LINES_PER_HIT)
      .sort((left, right) => left.line - right.line)
      .map(({ line, text }) => ({ line, text }))
    hits.push({
      reference: candidate.reference,
      ...(candidate.label && { label: candidate.label }),
      ...(candidate.messageText && { messageText: true }),
      score,
      lines,
    })
  }
  return hits
    .sort(
      (left, right) =>
        Number(left.messageText ?? false) - Number(right.messageText ?? false) || right.score - left.score
    )
    .slice(0, MAX_HITS)
}

/**
 * Renders query hits as text the model can act on, cut to `maxTokens`. Each hit names its reference, so the model can
 * follow up with `retrieve_context({ reference })` or `{ reference, pattern }`.
 *
 * @param hits - Ranked hits from {@link rankCandidates}
 * @param query - The query, echoed in the header
 * @param maxTokens - Budget of the result
 * @returns The rendered result
 */
export function formatQueryHits(hits: readonly QueryHit[], query: string, maxTokens = DEFAULT_QUERY_TOKENS): string {
  if (hits.length === 0) return `No offloaded content matches '${query}'.`
  const maxChars = maxTokens * CHARS_PER_TOKEN
  const header = `${hits.length} match${hits.length === 1 ? '' : 'es'} for '${query}'. Pass a [ref: <id>] as reference to read one in full.`
  let output = header
  for (const hit of hits) {
    const lines = hit.lines.map(({ line, text }) => `  L${line}: ${clipLine(text)}`)
    const section = `\n\n[ref: ${hit.reference}]${hit.label ? ` ${hit.label}` : ''}\n${lines.join('\n')}`
    if (output.length + section.length > maxChars) {
      const room = maxChars - output.length
      if (room > 80) output += `${section.slice(0, room)}\n[truncated]`
      break
    }
    output += section
  }
  return output
}

function clipLine(text: string): string {
  const trimmed = text.trim()
  return trimmed.length <= 240 ? trimmed : `${trimmed.slice(0, 240)}…`
}
