import { createElement as h, type ReactElement } from 'react'
import chalk from 'chalk'
import { expect, it, onTestFinished } from 'vitest'
import { Box, renderToString, Text } from '#ink'

import { cachedRows, endFrame, getCells, getRows } from '../../patches/ink/row-cache.js'
import { render, ttyOutput } from '../fixtures/terminal.js'

it('paints a changed screen like a fresh one', async () => {
  const colorLevel = chalk.level
  chalk.level = 3
  onTestFinished(() => void (chalk.level = colorLevel))
  let seed = 11
  const pick = <T>(...values: T[]): T => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return values[seed % values.length]!
  }
  const words = () => pick('plain', 'a longer run of words that wraps', '日本語 text', '🙂', 'line\nbreak', '')
  const line = (key: number): ReactElement =>
    h(
      Text,
      { key, wrap: pick('wrap', 'truncate-end', 'truncate-middle') },
      words(),
      h(Text, { color: pick('red', '#4a90e2'), bold: pick(true, false) }, words()),
      pick(true, false) ? h(Text, { inverse: true }, words()) : null
    )
  const scene = (): ReactElement => h(Box, { flexDirection: 'column', width: pick(12, 23, 39) }, ...[0, 1, 2].map(line))
  const output = ttyOutput(40, 10)
  let frame = ''
  output.on('data', (chunk: Buffer) => {
    if (chunk.toString().trim()) frame = chunk.toString()
  })
  const app = render(scene(), { stdout: output })
  for (let step = 0; step < 60; step++) {
    const next = scene()
    app.rerender(next)
    await new Promise((resolve) => setTimeout(resolve, 0))
    await app.waitUntilRenderFlush()
    expect(frame.trimEnd()).toBe(renderToString(next, { columns: 40 }).trimEnd())
  }
})

it('does not keep the rows of old frames', () => {
  const held = Array.from({ length: 20 }, (_, frame) => {
    for (const row of getRows(`frame ${frame}\nsecond row`)) getCells(row)
    endFrame()
    return cachedRows()
  })
  expect(held.at(-1)).toBe(held[1])
})
