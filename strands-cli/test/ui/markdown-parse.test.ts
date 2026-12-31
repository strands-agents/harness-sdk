import { marked } from 'marked'
import { expect, it, vi } from 'vitest'

import '../../src/ui/markdown.js'
import { parseMarkdown, type ParsedMarkdown } from '../../src/ui/markdown-parse.js'

const PIECES =
  '# Title\n|10) first\n\n\n10) second\n|text |more text\n|\n\n|\n\n|- item\n|  - nested\n|1. one\n|- a\n- b\n- c\n- d\n|7. a\n8. b\n9. c\n|- a\n\n- b\n\n- c\n\n|- [ ] a\n- [x] b\n- c\n|1|2. two\n|> quote\n|```ts\n|```\n|code()\n|**|`|    indented\n|---\n|===\n|[a]|[a]: http://a.b\n|<div>\n|</div>\n|<pre>\n|<a href="u">|http://c.d |┌──┐\n│ x │\n└──┘\n|  │\n|  v\n|\r\n|\\| a \\| b \\|\n|\\|---\\|---\\|\n|\\| 1 \\| 2 \\|\n'
    .split(/(?<!\\)\|/u)
    .map((piece) => piece.replaceAll('\\|', '|'))

/** `escaped` and `inRawBlock` tell an HTML renderer what to escape; the terminal draws neither. */
const drawn = ({ tokens, definitions }: ParsedMarkdown): string =>
  JSON.stringify([tokens, definitions], (key, value: unknown) =>
    key === 'escaped' || key === 'inRawBlock' ? undefined : value
  )

it('parses a reply that streams in to the same blocks as the whole text at every step', () => {
  let seed = 5
  const pick = (count: number): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return Math.floor((seed / 0x7fffffff) * count)
  }
  for (let reply = 0; reply < 150; reply++) {
    let source = ''
    let previous: ParsedMarkdown | undefined
    for (let step = 0; step < 30; step++) {
      source += PIECES[pick(PIECES.length)]!
      previous = parseMarkdown(source, previous)
      expect(drawn(previous), JSON.stringify(source)).toBe(drawn(parseMarkdown(source)))
    }
  }
})

it('reads only the end of a long list again when it grows', () => {
  const list = Array.from({ length: 500 }, (_, day) => `- Day ${day}\n`).join('')
  const parsed = parseMarkdown(list)
  const lexer = vi.spyOn(marked, 'lexer')
  parseMarkdown(`${list}- Day 500`, parsed)
  expect(lexer.mock.calls.flat().join('').length).toBeLessThan(100)
})
