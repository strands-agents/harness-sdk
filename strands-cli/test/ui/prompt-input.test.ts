import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { createElement } from 'react'
import type { Instance } from '#ink'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import type { McpServerInfo } from '../../src/agent/mcp.js'
import type { ChatBackend, ChatEvent } from '../../src/agent/types.js'
import { ChatController } from '../../src/ui/chat/controller.js'
import { sanitizeTerminalText } from '../../src/terminal/text.js'
import { ChatApp } from '../../src/ui/chat/screen.js'
import { render, ttyInput, ttyOutput } from '../fixtures/terminal.js'
import { mountChat, mountElement } from '../fixtures/chat-app.js'
import { idleBackend } from '../fixtures/chat-backend.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'
import type { SkillInfo } from '../../src/agent/skills.js'

it('keeps the line breaks of a paste that ends its lines with carriage returns', async () => {
  const stream = vi.fn(idleBackend().stream)
  const { press } = await mountChat({ backend: idleBackend({ stream }) })
  await press('\u001b[200~first\rsecond\r\nthird\r\u001b[201~')
  await vi.waitFor(async () => {
    await press('\r')
    expect(stream.mock.calls).toEqual([['first\nsecond\nthird']])
  })
})

it('keeps what is typed while a list loads: as its search, or as the message when the list is empty', async () => {
  const lists: ((servers: readonly McpServerInfo[]) => void)[] = []
  const list = (): Promise<readonly McpServerInfo[]> => new Promise((resolve) => lists.push(resolve))
  const controller = new ChatController(idleBackend(), {
    mcp: { paths: [], warnings: [], list, dispose: async () => {} },
  })
  onTestFinished(() => controller.dispose())
  const { press, screen } = await mountElement(createElement(ChatApp, { controller }))
  const server = { source: '.mcp.json', transport: 'stdio', target: '', state: 'connected' } as const

  await press('/mcp', '\r')
  await vi.waitFor(() => expect(lists).toHaveLength(1))
  await press('frog')
  lists[0]!([
    { ...server, name: 'frogs' },
    { ...server, name: 'birds' },
  ])
  await vi.waitFor(() => expect(screen()).toMatch(/\/ frog▌/u))
  expect(screen()).not.toContain('birds')

  await press('\u001b')
  await vi.waitFor(() => expect(screen()).toContain('birds'))
  await press('\u001b')
  await vi.waitFor(() => expect(controller.getSnapshot().panel).toBeUndefined())
  await press('/mcp', '\r')
  await vi.waitFor(() => expect(lists).toHaveLength(2))
  await press('frog')
  lists[1]!([])
  await vi.waitFor(() => expect(controller.getSnapshot().panel?.loading).toBeUndefined())
  await press('s hop')
  await vi.waitFor(() => expect(screen()).toContain('frogs hop▌'))
})

describe('Escape after sending a message', () => {
  /** A chat whose turns last until they are cancelled. */
  async function openHeld(first?: ChatEvent) {
    const root = await temporaryDirectory()
    await writeFile(join(root, 'notes.txt'), 'fixture notes')
    const prompts: Parameters<ChatBackend['stream']>[0][] = []
    let release!: () => void
    const backend = idleBackend({
      cancel: () => release(),
      async *stream(prompt) {
        prompts.push(prompt)
        if (first) yield first
        await new Promise<void>((resolve) => (release = resolve))
        return { stopReason: 'cancelled' }
      },
    })
    const controller = new ChatController(backend, { runtime: { cwd: root } })
    onTestFinished(() => controller.dispose())
    const view = await mountElement(createElement(ChatApp, { controller }))
    return { controller, prompts, ...view }
  }

  it('puts the message and its file back above the draft, ready to send again', async () => {
    const { prompts, press, screen } = await openHeld()
    await press('/file notes.txt', '\r')
    await vi.waitFor(() => expect(screen()).toContain('[notes.txt]'))
    await press('first try', '\r', 'and more')
    await vi.waitFor(() => expect(prompts).toHaveLength(1))
    await press('\u001b')
    await vi.waitFor(() => expect(screen()).toMatch(/\[notes.txt\] first try.*\n.*and more▌/u))
    await press('\r')
    await vi.waitFor(() => expect(prompts).toHaveLength(2))
    expect(prompts[1]).toMatchObject([
      { text: '[notes.txt]' },
      { text: '<file name="notes.txt">\nfixture notes\n</file>' },
      { text: ' first try\nand more' },
    ])
  })

  it('leaves the draft alone once the response has started', async () => {
    const { controller, press, screen } = await openHeld({ type: 'textDelta', text: 'Answering.' })
    await press('question', '\r')
    await vi.waitFor(() => expect(screen()).toContain('Answering.'))
    await press('draft', '\u001b')
    await vi.waitFor(() => expect(controller.busy).toBe(false))
    await press('!')
    expect(screen()).toContain('draft!▌')
    expect(screen().match(/question/g)).toHaveLength(1)
  })
})

describe('slash palette during a turn', () => {
  // https://github.com/strands-agents/harness-sdk/pull/5194#discussion_r4525136610
  it.each([false, true])('completes dismissed suggestions during background work (queued=%s)', async (queued) => {
    let finishTurn = (): void => {}
    const backend = idleBackend({
      watchTasks(listener) {
        listener([{ id: 'review', label: 'Reviewer', status: 'working', source: 'background' }])
        return () => {}
      },
      async *stream() {
        yield { type: 'textDelta', text: 'working' }
        await new Promise<void>((resolve) => {
          finishTurn = resolve
        })
        return { stopReason: 'endTurn' }
      },
    })
    const controller = new ChatController(backend)
    const { input, frame, instance } = mount(controller)

    try {
      void controller.submit('start')
      await vi.waitFor(() => expect(controller.busy).toBe(true))
      if (queued) {
        void controller.submit('Next message')
        await vi.waitFor(() => expect(controller.getSnapshot().queuedPrompts).toHaveLength(1))
      }
      input.write('/he')
      await vi.waitFor(() => expect(frame()).toContain('Browse controls, commands'))
      input.write('\u001b')
      await vi.waitFor(() => expect(frame()).not.toContain('Browse controls, commands'))
      expect(backend.cancel).not.toHaveBeenCalled()
      expect(controller.busy).toBe(true)

      input.write('\t')
      await vi.waitFor(() => expect(frame()).toContain('/help ▌'))
      input.write('\r')
      await vi.waitFor(() => expect(controller.getSnapshot().panel?.kind).toBe('help'))
      expect(controller.busy).toBe(true)
      input.write('\u0003')
      await vi.waitFor(() => expect(backend.cancel).toHaveBeenCalledOnce())
      expect(controller.getSnapshot().status).not.toBe('closed')
    } finally {
      finishTurn()
      instance.unmount()
      await instance.waitUntilExit()
      await controller.dispose()
    }
  })
})

function mount(controller: ChatController): {
  input: ReturnType<typeof ttyInput>
  frame: () => string
  instance: Instance
} {
  const input = ttyInput()
  const output = ttyOutput(80, 30)
  let frame = ''
  output.on('data', (chunk: Buffer) => {
    if (chunk.toString().includes('\n')) {
      frame = sanitizeTerminalText(chunk.toString())
    }
  })
  const instance = render(createElement(ChatApp, { controller }), {
    stdin: input,
    stdout: output,
    stderr: output,
    interactive: true,
    debug: true,
    incrementalRendering: false,
    patchConsole: false,
    exitOnCtrlC: false,
  })
  return { input, frame: () => frame, instance }
}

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
