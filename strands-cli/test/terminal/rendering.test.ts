import { PassThrough } from 'node:stream'
import headless from '@xterm/headless'
import { afterEach, describe, expect, it, vi, onTestFinished } from 'vitest'

import {
  createInkOutputs,
  enterAlternateScreen,
  pauseMouseReporting,
  setTerminalMouseMotion,
} from '../../src/terminal/terminal.js'
import { ChatController } from '../../src/ui/chat/controller.js'
import { runInkChat } from '../../src/ui/run.js'
import { idleBackend } from '../fixtures/chat-backend.js'
import { render, ttyInput, ttyOutput } from '../fixtures/terminal.js'
import { createElement as h, type ReactElement } from 'react'
import chalk from 'chalk'
import { Box, renderToString, Text } from '#ink'
import { cachedRows, endFrame, getCells, getRows } from '../../patches/ink/row-cache.js'

describe('terminal output cursor', () => {
  afterEach(() => vi.unstubAllEnvs())

  it.each(['ghostty', 'Apple_Terminal'])('preserves relative writes and the primary screen in %s', async (terminal) => {
    vi.stubEnv('TERM_PROGRAM', terminal)
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 20, rows: 5 })
    const screen = new headless.Terminal({ cols: 20, rows: 5, allowProposedApi: true })
    output.on('data', (chunk: Buffer) => screen.write(chunk))
    const flush = (): Promise<void> => new Promise((resolve) => screen.write('', resolve))
    const line = (row: number): string => screen.buffer.active.getLine(row)!.translateToString(true)
    try {
      output.write('\x1b[31mshell> ')
      const leave = enterAlternateScreen(output)
      const { stdout: inkOutput, stderr: inkErrorOutput } = createInkOutputs(
        output as unknown as NodeJS.WriteStream,
        output as unknown as NodeJS.WriteStream,
        true
      )
      expect(inkErrorOutput).toBe(inkOutput)
      const written = vi.fn()
      inkOutput.write('\x1b[32m\x1b[5;1Hlast row', written)
      await flush()
      expect(written).toHaveBeenCalledOnce()
      expect(screen.buffer.active.cursorY).toBe(0)
      inkErrorOutput.write('\x1b[1A\rprevious row')
      await flush()
      expect(line(3)).toBe('previous row')
      expect(line(4)).toBe('last row')
      expect(screen.buffer.active.getLine(3)!.getCell(0)!.getFgColor()).toBe(2)
      expect(screen.buffer.active.cursorY).toBe(0)
      screen.resize(20, 4)
      expect(line(3)).toBe('previous row')
      leave()
      output.write('ready')
      await flush()
      expect(line(0)).toBe('shell> ready')
      expect(screen.buffer.active.getLine(0)!.getCell(7)!.getFgColor()).toBe(1)
    } finally {
      screen.dispose()
      output.destroy()
    }
  })

  // https://github.com/strands-agents/harness-sdk/issues/4555
  it('stays on the prompt caret, where the terminal draws unfinished input method text', async () => {
    const input = ttyInput()
    const output = ttyOutput(40, 20)
    const screen = new headless.Terminal({ cols: 40, rows: 20, allowProposedApi: true, convertEol: true })
    output.on('data', (chunk: Buffer) => screen.write(chunk))
    const throughCursor = (): string => {
      const { cursorX, cursorY } = screen.buffer.active
      const line = screen.buffer.active.getLine(cursorY)!
      return line.translateToString(false, 0, cursorX) + line.getCell(cursorX)!.getChars()
    }
    const controller = new ChatController(idleBackend(), { settings: { animations: false } })
    const running = runInkChat(controller, {
      input,
      output,
      errorOutput: output,
      renderApp: (element, options) => render(element, { ...options, debug: false, patchConsole: false }),
    })
    try {
      await expect.poll(throughCursor).toBe(' │ ▌')
      input.write('가각')
      await expect.poll(throughCursor).toBe(' │ 가각▌')
      input.write('\x1b[D')
      await expect.poll(throughCursor).toBe(' │ 가각')
      input.write('나'.repeat(20))
      await expect.poll(throughCursor).toBe(` │ ${'나'.repeat(4)}각`)
      Object.assign(output, { columns: 30, rows: 16 })
      screen.resize(30, 16)
      output.emit('resize')
      await expect.poll(throughCursor).toBe(` │ ${'나'.repeat(9)}각`)
      await controller.submit('/help')
      await expect.poll(() => [screen.buffer.active.cursorX, screen.buffer.active.cursorY]).toEqual([0, 0])
      controller.dismissPanel()
      await expect.poll(throughCursor).toBe(` │ ${'나'.repeat(9)}각`)
      // Moving to another row at the same column must still move the cursor.
      input.write('\x1b[F\x1b[200~\nab\ncd\x1b[201~')
      await expect.poll(throughCursor).toBe(' │ cd▌')
      input.write('\x1b[A')
      await expect.poll(throughCursor).toBe(' │ ab▌')
    } finally {
      controller.close(0)
      await running
      screen.dispose()
      input.destroy()
      output.destroy()
    }
  })
})

describe('terminal mouse reporting', () => {
  afterEach(() => vi.unstubAllEnvs())

  const capture = (run: (output: { isTTY: boolean; write(value: string): boolean }) => void): string => {
    let written = ''
    run({ isTTY: true, write: (value) => ((written += value), true) })
    return written
  }
  // eslint-disable-next-line no-control-regex
  const MOUSE_MODE = /\u001b\[\?100[0236]h/

  it('stays off in Apple Terminal, which sends legacy reports Ink types as text', () => {
    vi.stubEnv('TERM_PROGRAM', 'Apple_Terminal')
    const written = capture((output) => {
      enterAlternateScreen(output)
      setTerminalMouseMotion(true, output)
      setTerminalMouseMotion(false, output)
      pauseMouseReporting(output)()
    })
    expect(written).not.toMatch(MOUSE_MODE)
    expect(written).toContain('\u001b[?1049h')
  })
})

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
