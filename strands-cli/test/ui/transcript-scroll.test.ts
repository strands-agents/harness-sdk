import { marked } from 'marked'
import stringWidth from 'string-width'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as terminal from '../../src/terminal/terminal.js'
import type { ChatEvent } from '../../src/agent/types.js'
import { mountChat } from '../fixtures/chat-app.js'
import { idleBackend } from '../fixtures/chat-backend.js'
import { mouseInputSequence } from '../fixtures/terminal.js'

const PAGE_UP = '\u001b[5~'
const WHEEL_UP = mouseInputSequence(64, 10, 5, 'M')
const WHEEL_DOWN = mouseInputSequence(65, 10, 5, 'M')
const press = (column: number, row: number): string => mouseInputSequence(0, column, row, 'M')
const release = (column: number, row: number): string => mouseInputSequence(0, column, row, 'm')

const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))
const numbers = (text: string): number[] => [...text.matchAll(/line-(\d+)/g)].map(([, value]) => Number(value))

/** A chat with a turn whose output the test sends one piece at a time. */
async function streamingChat() {
  const pending: (ChatEvent | 'end')[] = []
  let wake: (() => void) | undefined
  const backend = idleBackend({
    async *stream() {
      for (;;) {
        const event = pending.shift()
        if (event === 'end') return { stopReason: 'endTurn' }
        if (event) yield event
        else await new Promise<void>((resolve) => (wake = resolve))
      }
    },
  })
  const send = (...events: (ChatEvent | 'end')[]): void => {
    pending.push(...events)
    wake?.()
  }
  const view = await mountChat({ columns: 80, rows: 24, backend })
  /** The numbers of the lines on screen. */
  const shown = (): number[] => numbers(view.screen())
  const stream = async (from: number, to: number): Promise<void> => {
    const text = Array.from({ length: to - from }, (_, index) => `line-${from + index} 日本語 end\n\n`).join('')
    send({ type: 'textDelta', text })
    await pause()
  }
  void view.controller.submit('go')
  await stream(0, 60)
  await vi.waitFor(() => expect(shown().at(-1)).toBe(59))
  return { ...view, send, stream, shown }
}

beforeEach(() => {
  vi.stubEnv('TERM_PROGRAM', 'ghostty')
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('scrolling while the agent works', () => {
  it('keeps the same content in view while output arrives and after the turn ends', async () => {
    const { press: type, screen, row, shown, stream, send } = await streamingChat()
    await type(WHEEL_UP, WHEEL_UP)
    const before = shown()
    const firstRow = row(`line-${before[0]}`)
    expect(before.at(-1)).toBeLessThan(59)

    await stream(60, 80)
    expect(shown()).toEqual(before)
    send('end')
    await vi.waitFor(() => expect(screen()).not.toContain('esc to interrupt'))
    expect(shown().slice(0, before.length)).toEqual(before)
    expect(row(`line-${before[0]}`)).toBe(firstRow)
  })

  it('follows again from the bottom and from the jump control', async () => {
    const { press: type, row, lines, shown, stream } = await streamingChat()
    await type(WHEEL_UP, WHEEL_DOWN)
    await stream(60, 70)
    await vi.waitFor(() => expect(shown().at(-1)).toBe(69))

    await type(PAGE_UP)
    const jump = row('Jump to bottom')
    const column = stringWidth(lines()[jump]!.split('Jump')[0]!)
    await type(press(column, jump), release(column, jump))
    await stream(70, 80)
    await vi.waitFor(() => expect(shown().at(-1)).toBe(79))
  })
})

it('copies the rows that the wheel scrolled away during a drag', async () => {
  const copy = vi.spyOn(terminal, 'copyTerminalText').mockResolvedValue(true)
  const { press: type, shown, row } = await streamingChat()
  const start = row('line-59')
  await type(press(8, start), mouseInputSequence(32, 8, start - 2, 'M'), WHEEL_UP.repeat(30))
  const first = shown()[0]!
  await type(release(1, 1))

  const copied = numbers(`${copy.mock.calls[0]![0]}9`)
  expect(first).toBeLessThan(45)
  expect(copied[0]).toBeLessThanOrEqual(first + 1)
  expect(copied).toEqual(Array.from({ length: 60 - copied[0]! }, (_, index) => copied[0]! + index))
})

it(
  'keeps the text in view when the width changes, and reaches all of the chat afterwards',
  { timeout: 20_000 },
  async () => {
    let turn = 0
    const backend = idleBackend({
      async *stream() {
        yield { type: 'textDelta', text: `line-${turn++} ${'words that wrap '.repeat(12)}` }
        return { stopReason: 'endTurn' }
      },
    })
    const { controller, press: type, resize, row, screen } = await mountChat({ columns: 120, rows: 24, backend })
    for (let count = 0; count < 60; count++) await controller.submit('go')
    await vi.waitFor(() => expect(numbers(screen())).toContain(59))
    await type(WHEEL_UP.repeat(20))
    const first = numbers(screen())[0]!
    const firstRow = row(`line-${first}`)

    const lexer = vi.spyOn(marked, 'lexer')
    await resize(50, 24)
    expect(lexer.mock.calls.length).toBeLessThan(20)
    const resized = screen()
    expect(Math.abs(row(`line-${first}`) - firstRow)).toBeLessThanOrEqual(4)
    await vi.waitFor(() => expect(lexer.mock.calls.length).toBeGreaterThan(50))
    await pause()
    expect(screen()).toBe(resized)

    const seen = new Set<number>()
    for (let count = 0; count < 300 && !seen.has(0); count++) {
      for (const number of numbers(screen())) seen.add(number)
      await type(WHEEL_UP)
    }
    expect([...seen].sort((left, right) => right - left).slice(-first - 1)).toEqual(
      Array.from({ length: first + 1 }, (_, index) => first - index)
    )
  }
)
