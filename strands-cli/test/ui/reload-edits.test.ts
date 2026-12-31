import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatConversation } from '../../src/agent/types.js'
import { CliConfigStore } from '../../src/config/store.js'
import { ProjectWatch } from '../../src/project/watch.js'
import { ChatController } from '../../src/ui/chat/controller.js'
import { ConversationManager } from '../../src/ui/chat/conversations.js'
import { runInkChat } from '../../src/ui/run.js'
import { idleBackend } from '../fixtures/chat-backend.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'
import { captureFrame, render, ttyInput, ttyOutput } from '../fixtures/terminal.js'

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
})

/** A chat with an agent in a real folder. `whileLoading` runs after load `number` has read the agent file. */
async function openChat(
  whileLoading: (load: { number: number; root: string; type: (text: string) => void }) => Promise<void>
) {
  const root = await temporaryDirectory()
  const entrypoint = join(root, 'agent.py')
  await writeFile(entrypoint, 'version 1')
  const loads: string[] = []
  const prompts: string[] = []
  const input = ttyInput()
  const output = ttyOutput(120, 30)
  const frame = captureFrame(output)
  const project = { root, entrypoint, language: 'python' } as const
  const exit = runInkChat(
    async (_signal, requestSetup, conversations) => {
      const projectWatch = new ProjectWatch(project)
      const source = await readFile(entrypoint, 'utf8')
      loads.push(source)
      await whileLoading({ number: loads.length, root, type: (text) => void input.write(text) })
      // The events of the edits above arrive while the agent still loads.
      await new Promise((resolve) => setTimeout(resolve, 50))
      if (source.includes('error')) {
        projectWatch.stop()
        throw new Error('agent.py has a syntax error')
      }
      const controller = new ChatController(
        idleBackend({
          captureConversation: async () => saved,
          async *stream(prompt) {
            await writeFile(join(root, 'notes.json'), prompt as string)
            await new Promise((resolve) => setTimeout(resolve, 50))
            prompts.push(`${source}: ${prompt as string}`)
            yield { type: 'textDelta', text: 'answer' }
            return { stopReason: 'endTurn' }
          },
        }),
        { settings: { animations: false }, runtime: { cwd: root } }
      )
      const entries = [{ id: 'agent-1', title: 'Strands', description: '', controller }]
      return new ConversationManager(
        { activeId: conversations?.activeId ?? 'agent-1', entries },
        {
          fork: async (): Promise<never> => Promise.reject(new Error('Unused')),
          project,
          projectPrivatePaths: [],
          projectWatch,
          reloadProject: (conversationId) => requestSetup({ agentProject: entrypoint, conversationId }),
        }
      )
    },
    {
      config: CliConfigStore.memory(),
      intro: false,
      alternateScreen: false,
      input,
      output,
      errorOutput: output,
      renderApp: (element, renderOptions) => {
        const instance = render(element, { ...renderOptions, debug: true, patchConsole: false })
        closing.push(async () => {
          instance.unmount()
          await exit
        })
        return instance
      },
    }
  )
  const screen = (): string => frame().join('\n')
  return {
    loads,
    prompts,
    screen,
    /** Waits until the agent has loaded `count` times and does not load again. */
    settled: async (count: number): Promise<void> => {
      await vi.waitFor(() => expect(loads).toHaveLength(count), { timeout: 5000 })
      await vi.waitFor(() => expect(screen()).not.toContain('Reloading agent...'), { timeout: 5000 })
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(loads).toHaveLength(count)
    },
    type: (text: string): boolean => input.write(text),
    edit: (text: string, file = 'agent.py'): Promise<void> => writeFile(join(root, file), text),
  }
}

describe('the edits that reload an agent', () => {
  it('reloads again for an edit made during a reload, and sends a waiting message once, to the last agent', async () => {
    const chat = await openChat(async ({ number, root, type }) => {
      if (number !== 2) return
      type('hello')
      await new Promise((resolve) => setTimeout(resolve, 50))
      type('\r')
      await writeFile(join(root, 'agent.py'), 'version 3')
    })
    await chat.settled(1)
    await chat.edit('version 2')
    await chat.settled(3)
    expect(chat.loads).toEqual(['version 1', 'version 2', 'version 3'])
    expect(chat.prompts).toEqual(['version 3: hello'])
  })

  it('loads the repair that was saved while the reload of a broken file still ran', async () => {
    const chat = await openChat(async ({ number, root }) => {
      if (number === 2) await writeFile(join(root, 'agent.py'), 'repaired')
    })
    await chat.settled(1)
    await chat.edit('syntax error')
    await chat.settled(3)
    expect(chat.loads).toEqual(['version 1', 'syntax error', 'repaired'])
    expect(chat.screen()).not.toContain('agent.py has a syntax error')
  })

  it('stops, and says so, when a file has new text each time the agent loads', async () => {
    const chat = await openChat(({ number, root }) => writeFile(join(root, 'run.txt'), String(number)))
    await chat.settled(4)
    expect(chat.screen()).toContain('these files change each time it loads: run.txt')
  })

  it('reloads for a data file that the user saves, and not for one that the agent writes while it works', async () => {
    const chat = await openChat(async () => {})
    await chat.settled(1)
    chat.type('hello')
    await new Promise((resolve) => setTimeout(resolve, 50))
    chat.type('\r')
    await vi.waitFor(() => expect(chat.prompts).toHaveLength(1), { timeout: 5000 })
    await chat.settled(1)
    await chat.edit('[]', 'orders.json')
    await chat.settled(2)
  })
})
