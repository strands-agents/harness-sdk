import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatPermissionRequest } from '../../src/agent/types.js'
import { idleBackend } from '../fixtures/chat-backend.js'
import { mountChat } from '../fixtures/chat-app.js'

const ENTER = '\r'

let now = 10_000
const clock = vi.hoisted(() => ({ now: (): number => 0 }))
vi.mock('node:perf_hooks', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  performance: { now: () => clock.now() },
}))

beforeEach(() => {
  now = 10_000
  clock.now = () => now
})

const question = (id: string, extra: Partial<ChatPermissionRequest> = {}): ChatPermissionRequest => ({
  id,
  toolName: 'shell',
  input: { command: 'pwd' },
  action: 'pwd',
  options: [
    { id: 'allow-once', label: 'Allow once', kind: 'allow_once' },
    { id: 'deny', label: 'Deny once', kind: 'reject_once' },
  ],
  ...extra,
})

async function openChat({ columns = 120, rows = 30 } = {}) {
  let show: (request: ChatPermissionRequest | undefined) => void = () => {}
  const answers: unknown[][] = []
  const sent: unknown[] = []
  const backend = idleBackend({
    watchPermissions: (listener) => {
      show = listener
      return () => {}
    },
    respondPermission: (...answer) => {
      answers.push(answer.slice(0, 2))
      show(undefined)
      return true
    },
    stream: async function* (prompt) {
      sent.push(prompt)
      yield { type: 'textDelta', text: 'done' }
      return { stopReason: 'endTurn' }
    },
  })
  const chat = await mountChat({ backend, columns, rows })
  return {
    ...chat,
    answers,
    sent,
    type: (text: string) => chat.press(...text),
    ask: async (request = question('one')): Promise<void> => {
      show(request)
      await vi.waitFor(() => expect(chat.controller.getSnapshot().panel?.kind).toBe('permission'))
      await chat.instance.waitUntilRenderFlush()
    },
  }
}

describe('a permission question that opens while the user types', () => {
  it('keeps the text, and does not answer with the Enter that ends it', async () => {
    const { ask, press, type, answers, screen, sent } = await openChat()
    await type('please ')
    await ask()
    now += 1_001
    // Fast keys can arrive as one chunk.
    await press('stop now\r', ENTER)
    expect(answers).toEqual([])
    now += 1_001
    await press(ENTER)
    expect(answers).toEqual([['one', 'allow-once']])
    await vi.waitFor(() => expect(screen()).toContain('please stop now'))
    expect(sent).toEqual([])
  })

  it('does not answer with the Enter that sends a draft', async () => {
    const { ask, press, type, answers } = await openChat()
    await type('please stop')
    now += 5_000
    await ask()
    now += 300
    await press(ENTER)
    expect(answers).toEqual([])
  })

  it('does not answer with an Enter that is held since it sent a message', async () => {
    const { ask, press, type, answers, sent } = await openChat()
    await type('hello')
    await press(ENTER)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    await ask()
    now += 660
    for (let repeat = 0; repeat < 60; repeat++) {
      await press(ENTER)
      now += 30
    }
    expect(answers).toEqual([])
  })

  it('denies with Esc', async () => {
    const { ask, press, answers } = await openChat()
    await ask()
    await press('\u001b')
    await vi.waitFor(() => expect(answers).toEqual([['one', 'deny']]))
  })
})

it('shows what a tool call does above a long reason of an intervention', async () => {
  const reason = Array.from({ length: 60 }, (_, index) => `word${index}`).join(' ')
  const { ask, screen } = await openChat({ columns: 80, rows: 24 })
  const { action: _action, ...request } = question('one', { toolName: 'status', input: { value: 'danger' }, reason })
  await ask(request)
  expect(screen()).toContain('danger')
})

it('sends what is typed beside an error with Enter', async () => {
  const { controller, type, press, sent } = await openChat()
  controller.showError('Agent reload failed', 'SyntaxError', { fixDirectory: '/project' })
  await type('fix the file')
  await press(ENTER)
  await vi.waitFor(() => expect(sent).toEqual(['fix the file']))
})
