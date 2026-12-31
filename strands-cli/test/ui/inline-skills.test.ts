import { createElement } from 'react'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import type { ChatBackend } from '../../src/agent/types.js'
import type { SkillInfo } from '../../src/agent/skills.js'
import { ChatController } from '../../src/ui/chat/controller.js'
import { ChatApp } from '../../src/ui/chat/screen.js'
import { mountElement } from '../fixtures/chat-app.js'
import { idleBackend } from '../fixtures/chat-backend.js'

const SKILLS = ['lint', 'review', 'review-docs', 'clear'].map((name): SkillInfo => ({
  name,
  description: '',
  instructions: '',
  active: false,
}))

function open(options: Partial<ChatBackend> = {}) {
  const prompts: unknown[] = []
  const activate = vi.fn(async (name: string) => {
    const skill = SKILLS.find((candidate) => candidate.name === name)
    return skill ? { skill, content: `How to ${name}.` } : undefined
  })
  const clear = vi.fn()
  const backend = idleBackend({
    clear,
    async *stream(prompt) {
      prompts.push(prompt)
      yield { type: 'textDelta', text: 'Done.' }
      return { stopReason: 'endTurn' }
    },
    ...options,
  })
  const controller = new ChatController(backend, { skills: { list: async () => SKILLS, activate } })
  onTestFinished(() => controller.dispose())
  return { controller, prompts, activate, clear }
}

describe('skills inside a message', () => {
  it('runs each named skill once and sends the whole message', async () => {
    const { controller, prompts, activate } = open()
    // Sent before the skills are listed, as a message that waited for the agent is.
    const text = 'Check a.ts with /review, then\nrun $lint and /review again (/Lint).'
    await controller.submit(text)

    expect(activate.mock.calls).toEqual([['review'], ['lint']])
    expect(prompts).toEqual([expect.stringMatching(/How to review\.[^]*How to lint\./u)])
    expect(prompts[0]).toContain(`</strands_skill_activation>\n\n${text}`)
    expect(controller.commandTokens(text).map(({ token }) => token)).toEqual(['/review', '$lint', '/review', '/Lint'])
    expect(controller.getSnapshot().completedTurns).toMatchObject([{ prompt: text, skills: ['review', 'lint'] }])
  })

  it.each([
    'what does /clear do?',
    'open /review/notes.md and src/review',
    'see https://example.com/review and/review',
    'it costs $5 with /reviews',
    'the `/review` skill, or `git /lint now`',
    'like this:\n```\ncat /review\n```\nthat is all',
    'an open block\n```sh\ncat /review',
  ])('sends %j as it is', async (text) => {
    const { controller, prompts, activate, clear } = open()
    await controller.submit(text)
    expect(controller.commandTokens(text)).toEqual([])
    expect(activate).not.toHaveBeenCalled()
    expect(clear).not.toHaveBeenCalled()
    expect(prompts).toEqual([text])
  })

  it('leaves the text of a shell line and of a command alone', async () => {
    const { controller } = open()
    await controller.start()
    await vi.waitFor(() => expect(controller.commandTokens('/review')).toHaveLength(1))
    expect(controller.commandTokens('!cat /review')).toEqual([{ token: '!', start: 0, end: 1 }])
    expect(controller.commandTokens(' /fork try /review')).toEqual([{ token: '/fork', start: 1, end: 6 }])
  })

  it('does not steer a queued message past its skill', async () => {
    let release!: () => void
    const queueSteering = vi.fn(() => true)
    const { controller, activate } = open({
      queueSteering,
      cancel: () => release(),
      async *stream(prompt) {
        if (prompt === 'start') await new Promise<void>((resolve) => (release = resolve))
        yield { type: 'textDelta', text: 'Done.' }
        return { stopReason: 'endTurn' }
      },
    })
    await controller.submit('/skills')
    controller.dismissPanel()
    const first = controller.submit('start')
    const second = controller.submit('look at it with /review')
    controller.steerQueued()
    await Promise.all([first, second])
    expect(queueSteering).not.toHaveBeenCalled()
    expect(activate).toHaveBeenCalledWith('review')
  })
})

describe('skill suggestions inside a message', () => {
  async function mount() {
    const chat = open()
    const view = await mountElement(createElement(ChatApp, { controller: chat.controller }))
    onTestFinished(() => view.instance.unmount())
    await chat.controller.start()
    await vi.waitFor(() => expect(chat.controller.commandTokens('/review')).toHaveLength(1))
    return { ...chat, ...view }
  }
  const LEFT = '\u001b[D'
  const DOWN = '\u001b[B'

  it('puts the picked name in the text, and sends only with the next Enter', async () => {
    const { press, screen, prompts } = await mount()
    await press('look  now', LEFT, LEFT, LEFT, LEFT, '/rev')
    await vi.waitFor(() => expect(screen()).toContain('/review-docs'))
    expect(screen()).not.toContain('/lint')
    await press(DOWN, '\r', 'x')
    expect(screen()).toContain('look /review-docs xnow')
    expect(prompts).toEqual([])
    await press('\r')
    await vi.waitFor(() => expect(prompts).toEqual([expect.stringContaining('look /review-docs xnow')]))
  })

  it('sends with Enter when the name is complete, also with longer ones in the list', async () => {
    const { press, prompts } = await mount()
    await press('look with /review', '\r')
    await vi.waitFor(() => expect(prompts).toEqual([expect.stringContaining('look with /review')]))
  })

  it('runs no skill that a long paste names, and sends the paste unchanged', async () => {
    const { press, screen, prompts, activate } = await mount()
    const log = Array.from({ length: 9 }, (_, index) => `GET /review 20${index}`).join('\n')
    await press('why? ', `\u001b[200~${log}\u001b[201~`)
    await vi.waitFor(() => expect(screen()).toContain('GET /review 208'))
    await press('\r')
    await vi.waitFor(() => expect(prompts).toEqual([`why? ${log}`]))
    expect(activate).not.toHaveBeenCalled()
  })
})
