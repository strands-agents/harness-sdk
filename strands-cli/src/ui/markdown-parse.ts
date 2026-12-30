import { marked, type Token } from 'marked'

export interface ParsedMarkdown {
  source: string
  tokens: readonly Token[]
  /** The link definitions as text, `{}` without any. A definition changes the links of blocks before it too. */
  definitions: string
}

const NO_DEFINITIONS = '{}'
/** Marked links no bare URL after an open anchor tag, in any later block. */
const ANCHOR_TAG = /<a /iu

/**
 * Parses a reply. While it streams in, the blocks of the last parse that new text can no longer change are kept, so only
 * the end is parsed again and a kept block is the same object as before.
 */
export function parseMarkdown(source: string, previous?: ParsedMarkdown): ParsedMarkdown {
  if (previous?.source === source) return previous
  const kept = previous?.definitions === NO_DEFINITIONS ? settledTokens(previous.tokens) : []
  const keptSource = kept.map(({ raw }) => raw).join('')
  if (keptSource && source.startsWith(keptSource) && !ANCHOR_TAG.test(keptSource)) {
    const end = marked.lexer(source.slice(keptSource.length))
    if (Object.keys(end.links).length === 0) {
      return { source, tokens: [...kept, ...end], definitions: NO_DEFINITIONS }
    }
  }
  const tokens = marked.lexer(source)
  return { source, tokens, definitions: JSON.stringify(tokens.links) }
}

/**
 * The blocks before the last two. The last one is still being written, and its first characters can turn out to belong
 * to the block before it, as `1` becomes the next item of a list. The cut is after a blank line, where a paragraph and a
 * diagram always end.
 */
function settledTokens(tokens: readonly Token[]): readonly Token[] {
  let blocks = 0
  for (let index = tokens.length - 1; index > 0; index--) {
    if (tokens[index]!.type === 'space') continue
    blocks++
    if (blocks >= 2 && /\n[ \t]*\n$/u.test(tokens[index - 1]!.raw)) return tokens.slice(0, index)
  }
  return []
}
