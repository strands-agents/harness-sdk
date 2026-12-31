import { marked, type Token, type Tokens } from 'marked'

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
  const { blocks, list } = previous?.definitions === NO_DEFINITIONS ? settled(previous.tokens) : NOTHING_SETTLED
  const keptSource = rawOf([...blocks, ...(list?.items ?? [])])
  if (keptSource && source.startsWith(keptSource) && !ANCHOR_TAG.test(keptSource)) {
    const end = marked.lexer(source.slice(keptSource.length))
    const rest = Object.keys(end.links).length === 0 ? (list ? continueList(list, end) : end) : undefined
    if (rest) return { source, tokens: [...blocks, ...rest], definitions: NO_DEFINITIONS }
  }
  const tokens = marked.lexer(source)
  return { source, tokens, definitions: JSON.stringify(tokens.links) }
}

interface Settled {
  blocks: readonly Token[]
  /** The list that follows the blocks, with only its first items. */
  list?: Tokens.List
}

const NOTHING_SETTLED: Settled = { blocks: [] }

/**
 * The blocks before the last two, and the items before the last two of a list. The last one is still being written, and
 * its first characters can turn out to belong to the one before it, as `1` becomes the next item of a list. The cut
 * between blocks is after a blank line, where a paragraph and a diagram always end.
 */
function settled(tokens: readonly Token[]): Settled {
  let blocks = 0
  for (let index = tokens.length - 1; index >= 0; index--) {
    const token = tokens[index]!
    if (token.type === 'space') continue
    blocks++
    if (isList(token) && token.items.length > 2) {
      return { blocks: tokens.slice(0, index), list: { ...token, items: token.items.slice(0, -2) } }
    }
    if (blocks >= 2 && /\n[ \t]*\n$/u.test(tokens[index - 1]?.raw ?? '')) {
      return { blocks: tokens.slice(0, index) }
    }
  }
  return NOTHING_SETTLED
}

/** Adds the items that `tokens` start with to the list, unless they change how its items are read. */
function continueList(list: Tokens.List, [next, ...after]: readonly Token[]): readonly Token[] | undefined {
  // One loose item makes all items of a list loose.
  if (!next || !isList(next) || next.loose !== list.loose) return undefined
  return [{ ...list, raw: rawOf(list.items) + next.raw, items: [...list.items, ...next.items] }, ...after]
}

const rawOf = (tokens: readonly Token[]): string => tokens.map(({ raw }) => raw).join('')
const isList = (token: Token): token is Tokens.List => token.type === 'list'
