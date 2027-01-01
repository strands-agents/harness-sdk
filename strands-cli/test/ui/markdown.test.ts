import { createElement as h } from 'react'
import { describe, expect, it } from 'vitest'
import { renderToString } from '#ink'

import { sanitizeTerminalText } from '../../src/terminal/text.js'
import { Markdown, MarkdownWidthContext, parseMarkdown, type ParsedMarkdown } from '../../src/ui/markdown.js'
import '../../src/ui/markdown.js'

/** The lines on screen without the surface padding around the block. */
function screen(source: string, width: number): string[] {
  const markdown = h(MarkdownWidthContext, { value: width }, h(Markdown, { children: source }))
  return sanitizeTerminalText(renderToString(markdown, { columns: width }))
    .replace(/[ \t]+$/gmu, '')
    .replace(/^\n+|\n+$/gu, '')
    .split('\n')
}

const WIDE_TABLE = `| Service | Delivery | Ordering | Retention | Throughput |
|---|---|---|---|---|
| SQS | Consumers poll the queue for messages | Best effort | Fourteen days |  |
| SNS | Pushes to subscribers | None | None | Very high |
`

describe('tables', () => {
  it('lists labelled fields when the columns do not fit', () => {
    expect(screen(WIDE_TABLE, 40)).toEqual([
      ' Service    │ SQS',
      ' Delivery   │ Consumers poll the queue',
      '            │ for messages',
      ' Ordering   │ Best effort',
      ' Retention  │ Fourteen days',
      ' ───────────┼──────────────────────────',
      ' Service    │ SNS',
      ' Delivery   │ Pushes to subscribers',
      ' Ordering   │ None',
      ' Retention  │ None',
      ' Throughput │ Very high',
    ])
  })
})

describe('a table that streams in', () => {
  it('shows everything when the reply ends inside a row', () => {
    expect(screen('| A | B |\n|---|---|\n| 1 | tw', 80)).toEqual([' A │ B', ' ──┼───', ' 1 │ tw'])
    expect(screen('| A | B |', 80)).toEqual(['| A | B |'])
  })
})

const TREE = `my-app/
├── src/            # the application code
│   ├── index.ts    # the entry point that starts it all
│   └── util.ts
└── README.md`

describe('diagrams', () => {
  it('keeps the lines of a tree without a code fence', () => {
    expect(screen(TREE, 80)).toEqual(TREE.split('\n').map((line) => ` ${line}`))
  })
})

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
