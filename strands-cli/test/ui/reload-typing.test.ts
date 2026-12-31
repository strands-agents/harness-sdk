import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createElement, type ReactElement } from 'react'
import { Text, type Instance } from '#ink'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { RequestSetup } from '../../src/agent/configuration.js'
import type { ChatBackend, ChatConversation } from '../../src/agent/types.js'
import { CliConfigStore } from '../../src/config/store.js'
import * as attachmentFiles from '../../src/ui/chat/attachments.js'
import { ChatController } from '../../src/ui/chat/controller.js'
import { ConversationManager } from '../../src/ui/chat/conversations.js'
import { useInput } from '../../src/ui/input.js'
import { runInkChat } from '../../src/ui/run.js'
import { idleBackend } from '../fixtures/chat-backend.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'
import { captureFrame, render, ttyInput, ttyOutput } from '../fixtures/terminal.js'

const ENTER = '\r'
const ESC = '\u001b'
const ALT_UP = '\u001b\u001b[A'
const TRUST = "Trust this project's MCP configuration?"

// The time stands still, so every key comes within the time in which it can still belong to a message.
vi.mock('node:perf_hooks', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  performance: { now: () => 10_000 },
}))

const saved: ChatConversation['snapshot'] = {
  scope: 'agent',
  schemaVersion: '1.0',
  createdAt: new Date().toISOString(),
  data: {},
  appData: {},
}

const closing: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of closing.splice(0)) await close()
  vi.restoreAllMocks()
})

/** A chat whose agent can be reloaded. `ready` lets the next agent start, and `fail` keeps it from starting. */
async function openChat({
  starting = false,
  nextId = 'agent-1',
  trust,
  cwd = '/work',
  first = {},
  options = {},
}: {
  /** Whether the first agent waits for `ready` too. */
  starting?: boolean
  nextId?: string
  trust?: (answer: boolean) => void
  cwd?: string
  /** What the first agent does differently. */
  first?: Partial<ChatBackend>
  options?: Parameters<typeof runInkChat>[1]
} = {}) {
  /** What each agent was asked. */
  const agents: { controller: ChatController; manager: ConversationManager; prompts: unknown[] }[] = []
  const fork = async (): Promise<never> => Promise.reject(new Error('Unused'))
  const openAgent = (id: string): ConversationManager => {
    const prompts: unknown[] = []
    const controller = new ChatController(
      idleBackend({
        captureConversation: async () => saved,
        async *stream(prompt) {
          prompts.push(prompt)
          yield { type: 'textDelta', text: 'the answer' }
          return { stopReason: 'endTurn' }
        },
        ...(agents.length === 0 ? first : {}),
      }),
      { settings: { animations: false }, runtime: { cwd }, requestSetup: () => requestSetup() }
    )
    const entries = [{ id, title: 'Strands', description: '', controller }]
    const manager = new ConversationManager({ activeId: id, entries }, { fork })
    agents.push({ controller, manager, prompts })
    return manager
  }
  let requestSetup!: RequestSetup
  let start: { ready: () => void; fail: () => void } | undefined
  const input = ttyInput()
  const output = ttyOutput(120, 30)
  const frame = captureFrame(output)
  let instance: Instance | undefined
  const exit = runInkChat(
    async (_signal, setup, conversations, _launch, confirmMcp) => {
      requestSetup = setup
      if (conversations || starting) {
        await new Promise<void>((resolve, reject) => {
          start = { ready: resolve, fail: () => reject(new Error('agent.py has a syntax error')) }
        })
        if (trust) trust(await confirmMcp(cwd, ['.mcp.json']))
      }
      return openAgent(conversations ? nextId : 'agent-1')
    },
    {
      config: CliConfigStore.memory({}, { animations: false }),
      intro: false,
      alternateScreen: false,
      input,
      output,
      errorOutput: output,
      renderApp: (element, renderOptions) => {
        instance = render(element, { ...renderOptions, debug: true, patchConsole: false })
        return instance
      },
      ...options,
    }
  )
  const ended = exit.catch((error: unknown) => error)
  closing.push(async () => {
    input.write('\u0003')
    start?.ready()
    await ended
  })
  const screen = (): string => frame().join('\n')
  const shows = (text: string): Promise<void> => vi.waitFor(() => expect(screen()).toContain(text))
  const answer = async (how: 'ready' | 'fail'): Promise<void> => {
    await vi.waitFor(() => expect(start).toBeDefined())
    const { [how]: end } = start!
    start = undefined
    end()
  }
  if (!options.prepare) await shows(starting ? 'Starting agent…' : 'Enter to send')
  return {
    agents,
    ended,
    screen,
    shows,
    setup: (): void => requestSetup(),
    press: async (...keys: readonly string[]): Promise<void> => {
      for (const key of keys) {
        input.write(key)
        await instance!.waitUntilRenderFlush()
      }
    },
    /** Waits until the message box holds `lines`. */
    holds: (...lines: readonly string[]): Promise<void> =>
      vi.waitFor(() => {
        const rows = frame()
        const box = rows
          .slice(rows.map((row) => row.includes('┌')).lastIndexOf(true) + 1)
          .filter((row) => row.includes('│'))
          .map((row) => row.replace(/^\s*│ ?|\s*│\s*$/gu, '').replace('▌', ''))
        expect(box.join('\n').trimEnd()).toBe(lines.join('\n'))
      }),
    reload: async (): Promise<void> => {
      requestSetup({ agentProject: '/work/agent.py', reloadedFiles: ['agent.py'], conversationId: 'agent-1' })
      await vi.waitFor(() => expect(start).toBeDefined())
      await shows('Reloading agent...')
    },
    ready: async (): Promise<void> => {
      await answer('ready')
      if (trust) return shows(TRUST)
      await vi.waitFor(() => expect(screen()).not.toMatch(/Reloading agent|Starting agent/u))
    },
    fail: (): Promise<void> => answer('fail'),
  }
}

describe('typing while the agent reloads', () => {
  it('keeps what waits behind a turn whose agent stopped for the next agent', async () => {
    let stop!: () => void
    const stream = vi.fn(async function* () {
      yield { type: 'textDelta' as const, text: 'working' }
      await new Promise<void>((_resolve, reject) => (stop = () => reject(new Error('exited'))))
      return { stopReason: 'endTurn' }
    })
    const chat = await openChat({ first: { stream } })
    await chat.press('work', ENTER)
    await chat.shows('working')
    await chat.press('one', ENTER, 'two', ENTER)
    Object.assign(chat.agents[0]!.manager.backend, { stopped: true })
    stop()
    await chat.shows('Error: exited')
    await chat.shows('Queued 2/2')
    await chat.press('three', ENTER)
    await chat.shows('Queued 3/3')
    await chat.reload()
    await chat.ready()
    await vi.waitFor(() => expect(chat.agents[1]!.prompts).toEqual(['one', 'two', 'three']))
    expect(stream).toHaveBeenCalledOnce()
  })

  it('takes the newest message back on Esc', async () => {
    const chat = await openChat()
    await chat.reload()
    await chat.press('first', ENTER, 'second', ENTER, 'draft', ESC)
    await chat.holds('second', 'draft')
    await chat.ready()
    await vi.waitFor(() => expect(chat.agents[1]!.prompts).toEqual(['first']))
  })

  it('waits with a message that is still being edited, and with those behind it', async () => {
    const cwd = await temporaryDirectory()
    await writeFile(join(cwd, 'notes.md'), '# Notes')
    const chat = await openChat({ cwd })
    await chat.press('/file notes.md', ENTER)
    await chat.shows('✕')
    await chat.reload()
    await chat.press('first', ENTER, 'second', ENTER, 'draft', ALT_UP, ALT_UP, ' edited')
    await chat.ready()
    await chat.shows('Queued 2/2')
    const { manager, prompts } = chat.agents[1]!
    expect(prompts).toEqual([])
    manager.steerQueued(manager.getSnapshot().queuedPrompts[1]!.id)
    await vi.waitFor(() => expect(prompts).toEqual(['second']))
    await chat.press(ENTER)
    await vi.waitFor(() => expect(prompts).toHaveLength(2))
    expect(prompts[1]).toMatchObject([{ text: '[notes.md]' }, {}, { text: ' first edited' }])
    await chat.holds('draft')
  })

  it('gives everything back when the reload fails, and sends nothing', async () => {
    const chat = await openChat()
    await chat.reload()
    vi.spyOn(attachmentFiles, 'filePathsFromPaste').mockReturnValueOnce(new Promise(() => {}))
    await chat.press('first', ENTER, ALT_UP, ' edited', ENTER)
    await chat.press('see ', '\u001b[200~pasted\u001b[201~', ' text', ENTER, 'draft')
    await chat.fail()
    await chat.shows('agent.py has a syntax error')
    await chat.press(ESC)
    await chat.holds('first edited', 'see pasted text', 'draft')
    expect(chat.agents.flatMap(({ prompts }) => prompts)).toEqual([])
  })

  it('does not send a message to another conversation than the one it was written in', async () => {
    const chat = await openChat({ nextId: 'agent-2' })
    await chat.reload()
    await chat.press('hello', ENTER, 'draft')
    await chat.ready()
    await chat.holds('hello', 'draft')
    expect(chat.agents.flatMap(({ prompts }) => prompts)).toEqual([])
  })

  it('waits for /setup to close', async () => {
    const chat = await openChat()
    chat.setup()
    await chat.shows('Esc to return to chat')
    const reloading = chat.reload()
    await chat.press('\u001b[B')
    await chat.shows('Esc to return to chat')
    await chat.press(ESC)
    await reloading
    await chat.ready()
    expect(chat.agents).toHaveLength(2)
  })

  it('closes the chat on Ctrl+C', async () => {
    const chat = await openChat()
    await chat.reload()
    await chat.press('hello', ENTER, '\u0003')
    void chat.ready().catch(() => {})
    expect(await chat.ended).toBe(130)
    expect(chat.agents.flatMap(({ prompts }) => prompts)).toEqual([])
  })

  it('ends the old agent when the chat is closed at the question about MCP', async () => {
    const chat = await openChat({ trust: () => {} })
    const dispose = vi.spyOn(chat.agents[0]!.manager, 'dispose')
    await chat.reload()
    await chat.ready()
    await chat.press('\u0003')
    expect(await chat.ended).toBe(130)
    expect(dispose).toHaveBeenCalled()
  })
})

it('trusts no MCP configuration with a letter typed for a message', async () => {
  const trust = vi.fn()
  const chat = await openChat({ starting: true, trust })
  await chat.press('then ')
  await chat.ready()
  await chat.press('y', 'e', 's', ENTER)
  await chat.shows('You were typing. Press Enter again.')
  expect(trust).not.toHaveBeenCalled()
  await chat.press(ESC)
  await chat.holds('then yes')
  expect(trust).toHaveBeenCalledExactlyOnceWith(false)
})

describe('typing while the first agent starts', () => {
  it('sends the messages once, after the first request, and keeps what was typed after them', async () => {
    const chat = await openChat({ starting: true, options: { firstRequest: 'from the shell' } })
    await chat.press('hello', ENTER, 'world', ENTER, 'a draft')
    await chat.ready()
    await vi.waitFor(() => expect(chat.agents[0]!.prompts).toEqual(['from the shell', 'hello', 'world']))
    await chat.holds('a draft')
  })

  it('gives the messages back when the start fails, and sends none', async () => {
    const chat = await openChat({ starting: true, options: { recoverStartup: async () => 'retry' } })
    await chat.press('hello', ENTER, 'more')
    await chat.fail()
    await chat.ready()
    await chat.holds('hello', 'more')
    expect(chat.agents[0]!.prompts).toEqual([])
  })

  it('answers no question of the start with keys that were meant for the message', async () => {
    const answers: string[] = []
    const Question = (): ReactElement => {
      useInput((character) => void answers.push(character))
      return createElement(Text, {}, 'Which agent?')
    }
    let ask!: () => void
    let answered!: (ready: boolean) => void
    const prepare = (screen: { show(content?: ReactElement, status?: string): void }): Promise<boolean> => {
      screen.show(undefined, 'Looking for agents…')
      ask = () => screen.show(createElement(Question))
      return new Promise((resolve) => (answered = resolve))
    }
    const chat = await openChat({ starting: true, options: { prepare } })
    await chat.shows('Looking for agents…')
    await chat.press('hel')
    ask()
    await chat.shows('Which agent?')
    await chat.press('lo', ENTER)
    expect(answers).toEqual([])
    answered(true)
    await chat.holds('hello')
  })
})
