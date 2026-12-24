import { URL } from 'node:url'
import { Box, Text } from '#ink'
import { createElement } from 'react'
import { expect, it, vi } from 'vitest'

import { useTerminalSize } from '../../src/ui/terminal-size.js'
import { TerminalScreen } from '../fixtures/terminal-screen.mjs'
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

it('repaints changed text after emoji at the columns used by the terminal', async () => {
  const stdout = ttyOutput(40, 6)
  const screen = new TerminalScreen(40, 6)
  stdout.on('data', (chunk: Buffer) => screen.terminal.write(chunk))
  try {
    const app = render(createElement(Text, null, '✔️ Step 23 done'), {
      stdin: ttyInput(),
      stdout,
      debug: false,
      incrementalRendering: true,
    })
    await app.waitUntilRenderFlush()
    await screen.write('')
    expect(screen.text.trimEnd()).toBe('✔️ Step 23 done')
    app.rerender(createElement(Text, null, '✔️ Step 17 done'))
    await app.waitUntilRenderFlush()
    await screen.write('')
    expect(screen.text.trimEnd()).toBe('✔️ Step 17 done')
  } finally {
    screen.dispose()
  }
})

it('keeps a fullscreen view visible through a width shrink', async () => {
  const stdout = ttyOutput(40, 6)
  const screen = new TerminalScreen(40, 6)
  const frames: string[] = []
  let pending = Promise.resolve()
  stdout.on('data', (chunk: Buffer) => {
    pending = pending.then(async () => {
      await screen.write(chunk)
      frames.push(screen.text)
    })
  })
  function View() {
    return createElement(Box, { height: 6 }, createElement(Text, null, `width=${useTerminalSize().columns}`))
  }
  const app = render(createElement(View), { stdin: ttyInput(), stdout, debug: false, incrementalRendering: true })
  try {
    await app.waitUntilRenderFlush()
    await pending
    expect(screen.text.trimEnd()).toBe('width=40')
    frames.length = 0
    screen.resize(30, 6)
    stdout.columns = 30
    stdout.emit('resize')
    await app.waitUntilRenderFlush()
    await pending
    expect(screen.text.trimEnd()).toBe('width=30')
    expect(frames.map((frame) => frame.trim())).not.toContain('')
  } finally {
    app.unmount()
    await app.waitUntilExit()
    await pending
    screen.dispose()
  }
})
