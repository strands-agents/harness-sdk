/**
 * Regression tests for https://github.com/strands-agents/harness-sdk/issues/6431: one ContextManager
 * shared by several agents keeps each agent's archive and tools to itself.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ContextManager } from '../context-manager.js'
import { Offload } from '../strategies/offload/index.js'
import { RETRIEVAL_TOOL_NAME } from '../retrieval-tool.js'
import { BeforeModelCallEvent, MessageAddedEvent } from '../../hooks/events.js'
import { Message, TextBlock } from '../../types/messages.js'
import { InMemoryStorage } from '../../storage/in-memory-storage.js'
import { warnOnce } from '../../logging/warn-once.js'
import { createMockAgent, invokeTrackedHook, type MockAgent } from '../../__fixtures__/agent-helpers.js'
import { makeToolResultMessage, placeholdersIn } from '../../__fixtures__/context-manager-helpers.js'
import type { Agent } from '../../agent/agent.js'
import type { Archive } from '../archive.js'
import type { Storage } from '../../storage/storage.js'
import type { ContextState } from '../types.js'
import type { Tool } from '../../tools/tool.js'

vi.mock('../../logging/warn-once.js', () => ({ warnOnce: vi.fn() }))

const AMBIGUOUS_WARNING = expect.stringContaining('shared by several agents')

function makeAgent(id: string, options: { messages?: Message[]; storage?: Storage } = {}): MockAgent {
  // Widened to Storage so the Partial<Agent> cast below stays comparable to Agent's own storage property.
  const storage: Storage = options.storage ?? new InMemoryStorage()
  return createMockAgent({
    messages: options.messages ?? [],
    extra: {
      id,
      storage,
      model: {
        getConfig: () => ({}),
        countTokens: async (messages: Message[]) => messages.length * 10,
        estimateUtilization: (inputTokens: number) => inputTokens / 10_000,
      },
    } as Partial<Agent>,
  })
}

function textMessageWithId(text: string, trackingId: string): Message {
  return new Message({ role: 'user', content: [new TextBlock(text)], trackingId })
}

function messageAdded(agent: MockAgent, message: Message): MessageAddedEvent {
  agent.messages.push(message)
  return new MessageAddedEvent({ agent, message, invocationState: {} })
}

function beforeModelCall(agent: MockAgent): BeforeModelCallEvent {
  return new BeforeModelCallEvent({ agent, model: agent.model, invocationState: {} })
}

function invokeTool(tool: Tool, input: unknown): Promise<unknown> {
  return (tool as unknown as { invoke(input: unknown): Promise<unknown> }).invoke(input)
}

describe('ContextManager shared by several agents', () => {
  beforeEach(() => {
    vi.mocked(warnOnce).mockClear()
  })

  it('gives each agent an archive rooted under its own id', async () => {
    const storage = new InMemoryStorage()
    const manager = new ContextManager({ strategies: [] })
    const first = makeAgent('a1', { storage })
    const second = makeAgent('a2', { storage })
    await manager.initAgent(first)
    await manager.initAgent(second)

    await manager._archiveFor(first)!.store('tool-1', 0, new TextEncoder().encode('{}'))

    expect(manager._archiveFor(first)).not.toBe(manager._archiveFor(second))
    expect(await storage.list('')).toStrictEqual(['context/test-ses/scopes/agent/a1/tool-1_0'])
  })

  it('keeps the message hook writing to the agent it was registered for', async () => {
    const manager = new ContextManager({ strategies: [] })
    const first = makeAgent('a1')
    const second = makeAgent('a2')
    await manager.initAgent(first)
    await manager.initAgent(second)

    await invokeTrackedHook(first, messageAdded(first, textMessageWithId('hello', 'm1')))

    expect(await manager._archiveFor(first)!.retrieve('m1_0')).toStrictEqual({ data: { text: 'hello' } })
    expect(await manager._archiveFor(second)!.retrieve('m1_0')).toBeNull()
  })

  it('backfills each agent into its own archive', async () => {
    const manager = new ContextManager({ strategies: [] })
    const first = makeAgent('a1', { messages: [textMessageWithId('first', 'm1')] })
    const second = makeAgent('a2', { messages: [textMessageWithId('second', 'm2')] })

    await manager.initAgent(first)
    await manager.initAgent(second)

    expect(await manager._archiveFor(first)!.retrieve('m1_0')).toStrictEqual({ data: { text: 'first' } })
    expect(await manager._archiveFor(second)!.retrieve('m2_0')).toStrictEqual({ data: { text: 'second' } })
    expect(await manager._archiveFor(second)!.retrieve('m1_0')).toBeNull()
  })

  it('runs strategies against the archive of the agent they run for', async () => {
    const archives: (Archive | undefined)[] = []
    const recording = {
      name: 'recording',
      apply: async (context: ContextState): Promise<boolean> => {
        archives.push(context.archive)
        return false
      },
    }
    const manager = new ContextManager({ strategies: [recording] })
    const first = makeAgent('a1')
    const second = makeAgent('a2')
    await manager.initAgent(first)
    await manager.initAgent(second)

    await invokeTrackedHook(first, beforeModelCall(first))
    await invokeTrackedHook(second, beforeModelCall(second))

    expect(archives).toStrictEqual([manager._archiveFor(first), manager._archiveFor(second)])
  })

  it('offloads eagerly into the archive of the agent the message arrived on', async () => {
    const firstStorage = new InMemoryStorage()
    const secondStorage = new InMemoryStorage()
    const manager = new ContextManager({ strategies: [Offload.truncate('toolResults', { previewTokens: 500 })] })
    const first = makeAgent('a1', { storage: firstStorage })
    const second = makeAgent('a2', { storage: secondStorage })
    await manager.initAgent(first)
    await manager.initAgent(second)

    const message = makeToolResultMessage('x'.repeat(2500 * 4 + 100), 'tool-1')
    await invokeTrackedHook(first, messageAdded(first, message))

    expect(placeholdersIn([message]).map(({ method, ref }) => ({ method, ref }))).toStrictEqual([
      { method: 'truncate', ref: 'tool-1' },
    ])
    expect(await firstStorage.list('')).toStrictEqual(['context/test-ses/scopes/agent/a1/tool-1_0'])
    expect(await secondStorage.list('')).toStrictEqual([])
  })

  it('gives each agent a retrieval tool reading its own archive', async () => {
    const manager = new ContextManager()
    const first = makeAgent('a1')
    const second = makeAgent('a2')
    await manager.initAgent(first)
    await manager.initAgent(second)

    const [firstRetrieve] = manager._toolsFor(first)
    const [secondRetrieve] = manager._toolsFor(second)
    expect([firstRetrieve?.name, secondRetrieve?.name]).toStrictEqual([RETRIEVAL_TOOL_NAME, RETRIEVAL_TOOL_NAME])

    const reference = await manager
      ._archiveFor(first)!
      .store('tool-1', 0, new TextEncoder().encode(JSON.stringify({ text: 'first secret' })))

    expect(await invokeTool(firstRetrieve!, { reference })).toStrictEqual(new TextBlock('first secret'))
    await expect(invokeTool(secondRetrieve!, { reference })).rejects.toThrow(`reference not found: ${reference}`)
  })

  it('warns and serves the most recently initialized agent when the archive is read without one', async () => {
    const manager = new ContextManager()
    const first = makeAgent('a1')
    const second = makeAgent('a2')
    await manager.initAgent(first)
    await manager.initAgent(second)

    expect(manager.archive).toBe(manager._archiveFor(second))
    expect(manager.archive).not.toBe(manager._archiveFor(first))
    expect(warnOnce).toHaveBeenCalledWith(expect.anything(), AMBIGUOUS_WARNING)
  })

  it('warns and serves the most recently initialized agent when the tools are read without one', async () => {
    const manager = new ContextManager()
    const first = makeAgent('a1')
    const second = makeAgent('a2')
    await manager.initAgent(first)
    await manager.initAgent(second)

    expect(manager.getTools()[0]).toBe(manager._toolsFor(second)[0])
    expect(manager.getTools()[0]).not.toBe(manager._toolsFor(first)[0])
    expect(warnOnce).toHaveBeenCalledWith(expect.anything(), AMBIGUOUS_WARNING)
  })

  it('does not warn when only one agent has been initialized', async () => {
    const manager = new ContextManager()
    const agent = makeAgent('a1')
    await manager.initAgent(agent)

    expect(manager.archive).toBe(manager._archiveFor(agent))
    expect(manager.archiveIsDurable).toBe(false)
    expect(warnOnce).not.toHaveBeenCalledWith(expect.anything(), AMBIGUOUS_WARNING)
  })

  it('does not warn when the same agent is initialized twice', async () => {
    const manager = new ContextManager()
    const agent = makeAgent('a1')
    await manager.initAgent(agent)
    await manager.initAgent(agent)

    expect(manager.archive).toBe(manager._archiveFor(agent))
    expect(manager.getTools()[0]).toBe(manager._toolsFor(agent)[0])
    expect(warnOnce).not.toHaveBeenCalledWith(expect.anything(), AMBIGUOUS_WARNING)
  })
})
