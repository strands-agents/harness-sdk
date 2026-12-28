/**
 * Rule-built titles and descriptions. No model call: the same messages give the same text, character for character.
 *
 * Titles are SDK templates over structure (tool name, path, size). The only content in them is the user's prompt or a
 * command, quoted and capped. Descriptions add rare identifiers ("tags") and numeric lines copied verbatim. Everything
 * taken from content passes through {@link redact}.
 */

import { containsSecret, redact } from './redact.js'
import type { Card } from './types.js'

const CHARS_PER_TOKEN = 4
/** Characters of a prompt or command quoted in a title. */
const TITLE_QUOTE_CHARS = 60
/** Characters of one numeric line quoted in a description. */
const LINE_CHARS = 160
/** Default budget of a description, in tokens. */
export const DEFAULT_DESCRIPTION_TOKENS = 120
/** Default number of tags per Card. */
export const DEFAULT_TAGS_PER_CARD = 6

const NUMERIC = /(?<![A-Za-z0-9.,])[-+]?\d+(?:[.,\u00a0\u202f\u2009]\d+)*(?:[eE][-+]?\d+)?(?![A-Za-z])/
const MONETARY =
  /(?:R\$|US\$|[$\u20ac\u00a3\u00a5\u20b9]|\b(?:BRL|USD|EUR|GBP|JPY))\s*\d|\d\s*(?:[$\u20ac\u00a3\u00a5\u20b9]|\b(?:BRL|USD|EUR|GBP|JPY)\b)/
const IDENTIFIER = /[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g
const TAG_STOP_WORDS = new Set([
  'this',
  'that',
  'with',
  'from',
  'true',
  'false',
  'null',
  'undefined',
  'return',
  'const',
])

/**
 * The size of `tokens` as a title shows it: `850 tok`, `11.8k tok`.
 *
 * @param tokens - A token count
 * @returns The formatted size
 */
export function formatSize(tokens: number): string {
  if (tokens < 1000) return `${Math.round(tokens)} tok`
  return `${(tokens / 1000).toFixed(1)}k tok`
}

/**
 * Quotes content for a title or description: one line, redacted, capped.
 *
 * @param text - Content-derived text
 * @param maxChars - Cap on the quoted text
 * @returns The quoted text, without surrounding quote marks
 */
export function quote(text: string, maxChars = TITLE_QUOTE_CHARS): string {
  const line = redact(text.replace(/\s+/g, ' ').trim())
  return line.length <= maxChars ? line : `${line.slice(0, maxChars - 1)}…`
}

/**
 * Title of a subject Card: who spoke, the prompt quoted, and the tools the turn used.
 *
 * @param prompt - The user's text that opened the turn, if any
 * @param toolNames - Tools called during the turn, in call order, repeats included
 * @param tokens - Size of the turn
 * @returns The title
 */
export function subjectTitle(prompt: string | undefined, toolNames: readonly string[], tokens: number): string {
  const head = prompt ? `user: "${quote(prompt)}"` : 'agent turn'
  const tools = toolCounts(toolNames)
  return `${head}${tools ? ` · ${tools}` : ''} (${formatSize(tokens)})`
}

/**
 * Title of an artifact Card: the tool, what it read or ran, and the size.
 *
 * @param toolName - The tool that produced the result
 * @param input - The tool call's input
 * @param tokens - Size of the result
 * @returns The title
 */
export function artifactTitle(toolName: string, input: unknown, tokens: number): string {
  return `${toolName}${describeInput(input)} (${formatSize(tokens)})`
}

/**
 * Every line of `texts` carrying a standalone number, a currency amount, or a table row with a digit, copied
 * verbatim (then redacted). Duplicates are dropped; order follows the texts.
 *
 * @param texts - Texts of a Card, in message order
 * @returns The selected lines
 */
export function numericLines(texts: readonly string[]): string[] {
  const selected: string[] = []
  const seen = new Set<string>()
  for (const text of texts) {
    for (const line of text.split('\n')) {
      if (!line.trim() || seen.has(line)) continue
      if (NUMERIC.test(line) || MONETARY.test(line) || isTabular(line)) {
        seen.add(line)
        selected.push(line)
      }
    }
  }
  return selected
}

/**
 * Identifier-shaped tokens of `text`: camelCase, snake_case, dotted paths or names with digits, without secrets.
 * Plain words are left out; they are what every Card shares.
 *
 * @param text - A Card's text
 * @returns Each candidate with its count in the text
 */
export function tagCandidates(text: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (const match of text.matchAll(IDENTIFIER)) {
    const token = match[0]
    if (token.length < 4 || token.length > 60 || TAG_STOP_WORDS.has(token.toLowerCase())) continue
    if (!/[a-z][A-Z]|_|\.|\d|^[A-Z][a-z]+[A-Z]/.test(token)) continue
    if (containsSecret(token)) continue
    counts.set(token, (counts.get(token) ?? 0) + 1)
  }
  return counts
}

/**
 * The rarest candidates, by how few Cards carry them, then by count in this Card, then by first appearance.
 *
 * @param candidates - From {@link tagCandidates}, in first-appearance order
 * @param documentFrequency - How many Cards carry each candidate
 * @param totalCards - How many Cards there are
 * @param limit - How many tags to keep
 * @returns The tags
 */
export function selectTags(
  candidates: ReadonlyMap<string, number>,
  documentFrequency: ReadonlyMap<string, number>,
  totalCards: number,
  limit = DEFAULT_TAGS_PER_CARD
): string[] {
  const order = [...candidates.keys()]
  return order
    .map((tag, index) => ({ tag, index, rarity: rarity(documentFrequency.get(tag) ?? 1, totalCards) }))
    .sort(
      (left, right) =>
        right.rarity - left.rarity || candidates.get(right.tag)! - candidates.get(left.tag)! || left.index - right.index
    )
    .slice(0, limit)
    .map(({ tag }) => tag)
}

/**
 * How rare a tag is across the graph, in (0, 1]: 1 for a tag only this Card carries. Strictly decreasing in
 * `documentFrequency`.
 *
 * @param documentFrequency - How many Cards carry the tag
 * @param totalCards - How many Cards there are
 * @returns The rarity
 */
export function rarity(documentFrequency: number, totalCards: number): number {
  if (totalCards <= 1) return 1
  return Math.log1p(totalCards / Math.max(1, documentFrequency)) / Math.log1p(totalCards)
}

/**
 * A Card's rule-built description: a header of addresses, its tags, then its numeric lines verbatim, cut to the budget
 * at a line boundary. The budget decides how many lines get in, never how they are worded.
 *
 * @param card - The Card
 * @param tags - From {@link selectTags}
 * @param lines - From {@link numericLines}
 * @param maxTokens - Budget of the description
 * @returns The description
 */
export function composeDescription(
  card: Pick<Card, 'kind' | 'turn' | 'toolNames' | 'refs' | 'paths'>,
  tags: readonly string[],
  lines: readonly string[],
  maxTokens = DEFAULT_DESCRIPTION_TOKENS
): string {
  const maxChars = maxTokens * CHARS_PER_TOKEN
  const header: string[] = []
  if (card.kind === 'subject' && card.toolNames.length > 0) header.push(`tools: ${card.toolNames.join(', ')}`)
  if (card.paths.length > 0) header.push(`paths: ${card.paths.slice(0, 4).join(', ')}`)
  if (tags.length > 0) header.push(`tags: ${tags.join(', ')}`)
  const head = header.join('; ')
  const quoted = lines.map((line) => quote(line, LINE_CHARS))
  const all = [head, ...quoted].filter(Boolean).join('\n')
  if (all.length <= maxChars) return all
  // Leave room for the omission note, so the reader knows lines were left out and how many.
  const room = maxChars - `\n(+${quoted.length} numeric lines omitted)`.length
  let description = head.slice(0, Math.max(0, room))
  let kept = 0
  for (const line of quoted) {
    const next = description ? `${description}\n${line}` : line
    if (next.length > room) continue
    description = next
    kept++
  }
  const note = `(+${quoted.length - kept} numeric lines omitted)`
  description = description ? `${description}\n${note}` : note
  return description
}

function toolCounts(toolNames: readonly string[]): string {
  const counts = new Map<string, number>()
  for (const name of toolNames) counts.set(name, (counts.get(name) ?? 0) + 1)
  return [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(', ')
}

const PATH_KEYS = ['path', 'file_path', 'filePath', 'file', 'filename', 'target_file']
const COMMAND_KEYS = ['command', 'cmd']
const QUERY_KEYS = ['pattern', 'query', 'q', 'url']

/** The part of a title that says what a call read or ran: a path, a quoted command, or a quoted query. */
function describeInput(input: unknown): string {
  if (input === null || typeof input !== 'object') return ''
  const record = input as Record<string, unknown>
  const first = (keys: readonly string[]): string | undefined =>
    keys.map((key) => record[key]).find((value): value is string => typeof value === 'string' && value.length > 0)
  const path = first(PATH_KEYS)
  if (path) return ` ${quote(path, 120)}`
  const command = first(COMMAND_KEYS) ?? first(QUERY_KEYS)
  return command ? ` "${quote(command)}"` : ''
}

/** At least two cell separators alongside a digit. */
function isTabular(line: string): boolean {
  if (!/\d/.test(line)) return false
  return (line.match(/\||\t/g)?.length ?? 0) >= 2
}

/**
 * File paths a tool call names, from its input.
 *
 * @param input - A tool call's input
 * @returns The paths, possibly none
 */
export function pathsOf(input: unknown): string[] {
  if (input === null || typeof input !== 'object') return []
  const record = input as Record<string, unknown>
  return PATH_KEYS.map((key) => record[key]).filter((value): value is string => typeof value === 'string')
}
