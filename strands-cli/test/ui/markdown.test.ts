import { createElement as h } from 'react'
import { describe, expect, it } from 'vitest'
import { renderToString } from '#ink'

import { sanitizeTerminalText } from '../../src/terminal/text.js'
import { Markdown, MarkdownWidthContext } from '../../src/ui/markdown.js'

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

  it('never cuts compiler output', () => {
    const output = `error: message\n  |\n5 |   let value = ${'compute() + '.repeat(8)}end\n  |`
    expect(screen(`\`\`\`\n${output}\n\`\`\``, 40).join('\n')).toContain('end')
  })
})
