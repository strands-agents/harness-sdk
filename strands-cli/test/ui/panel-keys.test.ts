import { describe, expect, it, vi } from 'vitest'

import type { NewChatPanel } from '../../src/ui/chat/types.js'
import { mountChat } from '../fixtures/chat-app.js'

// A held Enter repeats, so the chat ignores a second one that comes too soon.
const clock = vi.hoisted(() => ({ now: 10_000 }))
vi.mock('node:perf_hooks', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  performance: { now: () => clock.now },
}))

const ENTER = '\r'
// The one-byte form waits to see whether a sequence follows.
const ESCAPE = '\u001b[27u'
const DOWN = '\u001b[B'
const RIGHT = '\u001b[C'

/** Opens `panel` in the real chat; what it asks of the chat is recorded, not carried out. */
async function openPanel(panel: NewChatPanel) {
  const { controller, instance, press } = await mountChat({ columns: 170, rows: 30 })
  const calls: string[] = []
  vi.spyOn(controller, 'activatePanelRow').mockImplementation(async (chosen) => {
    calls.push(chosen.value ?? chosen.label)
    return true
  })
  const show = async (next: NewChatPanel): Promise<void> => {
    ;(controller as unknown as { _openPanel(panel: NewChatPanel): void })._openPanel(next)
    await instance.waitUntilRenderFlush()
  }
  await show(panel)
  return { calls, controller, press, show }
}

describe('a choice with consequences', () => {
  const question: NewChatPanel = {
    kind: 'permission',
    title: 'Permission',
    rows: [
      { label: 'Allow once', description: '', value: 'allow' },
      { label: 'Deny once', description: '', value: 'deny', tone: 'danger' },
    ],
    request: { id: 'request', toolName: 'shell', input: { command: 'ls' }, options: [], action: 'ls' },
  }
  const install: NewChatPanel = {
    kind: 'voice-setup',
    title: 'Set up voice',
    body: 'Voice needs a sound library.',
    command: 'sudo dnf install pulseaudio-libs',
    rows: [{ label: 'Install', description: '', value: 'voice:install' }],
  }

  it.each([
    ['allow a tool call', question],
    ['run an install', install],
  ])('does not %s with a stray Space', async (_name, panel) => {
    const { calls, press } = await openPanel(panel)
    await press(' ', '  ')
    expect(calls).toEqual([])
    clock.now += 5_000
    await press(ENTER)
    expect(calls).toHaveLength(1)
  })

  it('stays on Deny when another panel covers the question for a while', async () => {
    const { calls, press, show } = await openPanel(question)
    await press(RIGHT)
    await show({ kind: 'tools', title: 'Tools', rows: [] })
    await press(ESCAPE)
    clock.now += 5_000
    await press(ENTER)
    expect(calls).toEqual(['deny'])
  })

  it('does not run an install with the Enter of a message', async () => {
    const { calls, controller, press, show } = await openPanel(install)
    controller.dismissPanel()
    await press('hello')
    await show(install)
    await press(ENTER)
    await press(DOWN, 'h', ENTER)
    expect(calls).toEqual([])
    await press(DOWN, ENTER)
    expect(calls).toEqual(['voice:install'])
  })
})

it('sends what is typed beside an answer, and closes the answer', async () => {
  const { controller, press } = await openPanel({
    kind: 'question',
    title: 'What is left?',
    rows: [],
    body: 'Only the docs.',
    answer: 'complete',
  })
  const submit = vi.spyOn(controller, 'submit').mockResolvedValue(undefined)
  await press('Then', ' go')
  expect(controller.getSnapshot().panel?.kind).toBe('question')
  clock.now += 5_000
  await press(ENTER)
  expect(submit).toHaveBeenCalled()
  expect(controller.getSnapshot().panel).toBeUndefined()
})
