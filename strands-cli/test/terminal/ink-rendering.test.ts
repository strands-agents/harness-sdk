import { URL } from 'node:url'
import { Box, Text } from '#ink'
import { createElement } from 'react'
import { expect, it, vi } from 'vitest'

import { useTerminalSize } from '../../src/ui/terminal-size.js'
import { render, ttyInput, ttyOutput } from '../fixtures/terminal.js'

it('skips ANSI parsing for invisible writes and keeps the visible rows of partial writes', async () => {
  const { default: Output } = await import(new URL('output.js', import.meta.resolve('#ink')).href)
  const frame = new Output({ width: 10, height: 3 })
  const parse = vi.spyOn(frame.caches, 'getStyledChars')
  frame.write(0, -1, 'above', { transformers: [] })
  frame.clip({ y1: 1, y2: 2 })
  frame.write(0, 2, 'clipped', { transformers: [] })
  frame.write(0, 0, 'hidden\nvisible', { transformers: [] })
  expect(frame.get().output).toBe('\nvisible\n')
  expect(parse).not.toHaveBeenCalledWith('above')
  expect(parse).not.toHaveBeenCalledWith('clipped')
})

it.each([1, 30])('writes only the new width when a %i-row view shrinks', async (height) => {
  function Width() {
    return createElement(Box, { height }, createElement(Text, null, `width=${useTerminalSize().columns}`))
  }
  const stdout = ttyOutput(100, 30)
  let written = ''
  stdout.on('data', (data: Buffer) => {
    written += data.toString()
  })
  const app = render(createElement(Width), { stdin: ttyInput(), stdout, debug: false, incrementalRendering: true })
  await app.waitUntilRenderFlush()
  expect(written).toContain('width=100')
  written = ''
  stdout.columns = 60
  stdout.emit('resize')
  await app.waitUntilRenderFlush()
  expect(written).toContain('width=60')
  expect(written).not.toContain('width=100')
})
