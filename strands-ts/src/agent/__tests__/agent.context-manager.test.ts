import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Agent } from '../agent.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'
import { SlidingWindowConversationManager } from '../../conversation-manager/sliding-window-conversation-manager.js'
import { NullConversationManager } from '../../conversation-manager/null-conversation-manager.js'
import { ContextManager } from '../../context-manager/context-manager.js'
import { Offload } from '../../context-manager/strategies/offload/index.js'
import { createRetrievalTool } from '../../context-manager/retrieval-tool.js'
import { LOAD_TOOLS_TOOL_NAME } from '../../tools/load-tools.js'
import { tool } from '../../tools/tool-factory.js'
import { OffloadedBlock, TextBlock, ToolResultBlock } from '../../types/messages.js'
import { ImageBlock } from '../../types/media.js'
import type { ConversationManager } from '../../conversation-manager/conversation-manager.js'

function internals(agent: Agent): any {
  return agent as any
}

function getConversationManager(agent: Agent): ConversationManager {
  return internals(agent)._conversationManager
}

describe('Agent contextManager', () => {
  describe('when undefined (default)', () => {
    it('uses SlidingWindowConversationManager', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'hi' })
      const agent = new Agent({ model })
      expect(getConversationManager(agent)).toBeInstanceOf(SlidingWindowConversationManager)
    })

    it('does not set contextManager', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'hi' })
      const agent = new Agent({ model })
      expect(agent.contextManager).toBeUndefined()
    })
  })

  describe('when "auto"', () => {
    it('uses NullConversationManager', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'hi' })
      const agent = new Agent({ model, contextManager: 'auto' })
      expect(getConversationManager(agent)).toBeInstanceOf(NullConversationManager)
    })

    it('creates a ContextManager instance', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'hi' })
      const agent = new Agent({ model, contextManager: 'auto' })
      expect(agent.contextManager).toBeInstanceOf(ContextManager)
    })

    it('registers ContextManager as a plugin', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'hi' })
      const agent = new Agent({ model, contextManager: 'auto' })
      await agent.invoke('hi')
      const plugins = internals(agent)._pluginRegistry._plugins
      expect(plugins.get('strands:context-manager')).toBe(agent.contextManager)
    })

    it('ignores user-provided conversationManager', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'hi' })
      const userCm = new SlidingWindowConversationManager({ windowSize: 20 })
      const agent = new Agent({ model, contextManager: 'auto', conversationManager: userCm })
      expect(getConversationManager(agent)).toBeInstanceOf(NullConversationManager)
    })
  })

  describe('when "agentic"', () => {
    it('uses NullConversationManager', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'hi' })
      const agent = new Agent({ model, contextManager: 'agentic' })
      expect(getConversationManager(agent)).toBeInstanceOf(NullConversationManager)
    })

    it('creates a ContextManager instance', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'hi' })
      const agent = new Agent({ model, contextManager: 'agentic' })
      expect(agent.contextManager).toBeInstanceOf(ContextManager)
    })
  })

  describe('stateful model', () => {
    it('throws when used with a stateful model', () => {
      class StatefulModel extends MockMessageModel {
        override get stateful(): boolean {
          return true
        }
      }
      const model = new StatefulModel().addTurn({ type: 'textBlock', text: 'hi' })
      expect(() => new Agent({ model, contextManager: 'auto' })).toThrow('stateful model')
    })
  })

  describe('when false', () => {
    it('uses NullConversationManager when no conversationManager provided', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'hi' })
      const agent = new Agent({ model, contextManager: false })
      expect(getConversationManager(agent)).toBeInstanceOf(NullConversationManager)
    })

    it('uses user-provided conversationManager', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'hi' })
      const userCm = new SlidingWindowConversationManager({ windowSize: 20 })
      const agent = new Agent({ model, contextManager: false, conversationManager: userCm })
      expect(getConversationManager(agent)).toBe(userCm)
    })

    it('does not set contextManager', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'hi' })
      const agent = new Agent({ model, contextManager: false })
      expect(agent.contextManager).toBeUndefined()
    })
  })

  describe('when ContextManagerConfig object', () => {
    it('uses NullConversationManager', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'hi' })
      const agent = new Agent({ model, contextManager: { strategies: [{ name: 'noop', apply: async () => false }] } })
      expect(getConversationManager(agent)).toBeInstanceOf(NullConversationManager)
    })

    it('registers ContextManager as a plugin', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'hi' })
      const agent = new Agent({ model, contextManager: { strategies: [{ name: 'noop', apply: async () => false }] } })
      await agent.invoke('hi')
      const plugins = internals(agent)._pluginRegistry._plugins
      expect(plugins.get('strands:context-manager')).toBeInstanceOf(ContextManager)
    })

    it('registers the loader of an Offload.defer strategy as a context manager tool', async () => {
      const agent = new Agent({
        model: new MockMessageModel(),
        contextManager: { strategies: [Offload.defer('toolSpecs')] },
      })

      await agent.initialize()

      const retrieval = agent.toolRegistry.get('retrieve_context')
      const loader = agent.toolRegistry.get(LOAD_TOOLS_TOOL_NAME)
      expect(retrieval).toBeDefined()
      expect(loader).toBeDefined()
      expect(agent.contextManager?.getTools()).toEqual([retrieval, loader])
    })

    it.each([
      ['load_tools', 'Offload.defer without search', Offload.defer('toolSpecs')],
      ['search_tools', 'the deferredToolLoading preset', 'deferredToolLoading' as const],
    ])('rejects an agent tool named %s, the loader of %s', async (name, _strategyName, strategy) => {
      const agentTool = tool({
        name,
        description: 'Load data.',
        inputSchema: z.object({}),
        callback: () => 'done',
      })
      const agent = new Agent({
        model: new MockMessageModel(),
        tools: [agentTool],
        contextManager: { strategies: [strategy] },
      })
      await expect(agent.initialize()).rejects.toThrow(
        `contextManager adds a tool named '${name}' for Offload.defer and the 'deferredToolLoading' preset, and the ` +
          "agent already has one; rename the agent's tool"
      )
    })

    it.each([
      ['search_tools', 'Offload.defer without search', undefined],
      ['load_tools', 'search', 'client' as const],
    ])('runs an agent tool named %s, which is not the loader of %s', async (name, _strategyName, search) => {
      const callback = vi.fn(() => 'done')
      const agentTool = tool({
        name,
        description: 'Look up data.',
        inputSchema: z.object({ id: z.string() }),
        callback,
      })
      const other = tool({ name: 'other', description: 'Other.', inputSchema: z.object({ id: z.string() }), callback })
      const model = new MockMessageModel()
      model.updateConfig({ modelInfo: { capabilities: { deferredToolLoading: 'stubs' } } })
      vi.spyOn(model, 'stream')
      model
        .addTurn({ type: 'toolUseBlock', name, toolUseId: 'call-1', input: { id: 'a' } })
        .addTurn({ type: 'textBlock', text: 'done' })
      const strategy = Offload.defer([`!${name}`], search ? { search } : {})
      const agent = new Agent({
        model,
        tools: [agentTool, other],
        contextManager: { strategies: [strategy] },
        printer: false,
      })

      await agent.invoke('Look it up.')

      const [, options] = vi.mocked(model.stream).mock.calls[0]!
      expect(options?.deferredTools).toEqual(new Set(['other']))
      expect(options?.toolSpecs?.find((spec) => spec.name === name)).toEqual(agentTool.toolSpec)
      expect(callback).toHaveBeenCalledTimes(1)
    })
  })

  describe('when ContextManager instance', () => {
    it('uses the instance as-is', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'hi' })
      const contextManager = new ContextManager({ strategies: [{ name: 'noop', apply: async () => false }] })
      const agent = new Agent({ model, contextManager })
      expect(agent.contextManager).toBe(contextManager)
      expect(getConversationManager(agent)).toBeInstanceOf(NullConversationManager)
    })

    it('registers the instance as a plugin', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'hi' })
      const contextManager = new ContextManager({ strategies: [{ name: 'noop', apply: async () => false }] })
      const agent = new Agent({ model, contextManager })
      await agent.invoke('hi')
      const plugins = internals(agent)._pluginRegistry._plugins
      expect(plugins.get('strands:context-manager')).toBe(contextManager)
    })
  })

  describe('offloaded tool results', () => {
    // A size-only threshold keeps unmeasured media until the model receives it (#6195).
    it.each([
      { name: 'all tools', target: 'toolResults' as const },
      { name: 'a named tool', target: ['tool::readFile'] },
    ])('sends the model a new tool image when targeting $name', async ({ target }) => {
      const image = new ImageBlock({ format: 'png', source: { bytes: new Uint8Array(4000) } })
      const readFile = tool({
        name: 'readFile',
        description: 'reads an image',
        inputSchema: z.object({}),
        callback: () => image,
      })
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'readFile', toolUseId: 'image-1', input: {} })
        .addTurn({ type: 'textBlock', text: 'done' })
      const sent = vi.spyOn(model, 'streamAggregated')
      const agent = new Agent({
        model,
        tools: [readFile],
        printer: false,
        contextManager: { stash: false, strategies: [Offload.drop(target).when({ blockThreshold: 500 })] },
      })

      await agent.invoke('describe the image')

      expect(sent).toHaveBeenCalledTimes(2)
      expect(sent.mock.calls[1]![0][2]!.content).toEqual([
        new ToolResultBlock({ toolUseId: 'image-1', status: 'success', content: [image] }),
      ])
    })

    it('stores an sends the model its text, and resolves the toolUseId to the original', async () => {
      const rows = tool({
        name: 'rows',
        description: 'lists rows',
        inputSchema: z.object({}),
        callback: () => Array.from({ length: 5000 }, (_, index) => `row-${index + 1}`).join('\n'),
      })
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'rows', toolUseId: 'tu-1', input: {} })
        .addTurn({ type: 'textBlock', text: 'done' })
      const sent = vi.spyOn(model, 'streamAggregated')
      const agent = new Agent({
        model,
        tools: [rows],
        printer: false,
        contextManager: new ContextManager({
          strategies: [Offload.truncate('toolResults', { previewTokens: 100 }).when({ blockThreshold: 200 })],
        }),
      })

      await agent.invoke('list the rows')

      const stored = (agent.messages[2]!.content[0] as ToolResultBlock).content[0] as OffloadedBlock
      expect(stored).toEqual(
        new OffloadedBlock({ text: stored.text, method: 'truncate', ref: 'tu-1', tokens: expect.any(Number) })
      )
      expect(stored.text).toMatch(/ \[ref: tu-1\]$/)
      const received = (sent.mock.calls[1]![0][2]!.content[0] as ToolResultBlock).content[0]
      expect(received).toBeInstanceOf(TextBlock)
      expect((received as TextBlock).text).toBe(stored.text)

      const retrieve = createRetrievalTool(agent.contextManager!.archive!) as unknown as {
        invoke(input: unknown): Promise<unknown>
      }
      expect(await retrieve.invoke({ reference: 'tu-1', pattern: 'row-4321' })).toContain('row-4321')
      expect(await retrieve.invoke({ reference: 'tu-1_0', pattern: 'row-4321' })).toContain('row-4321')
    })
  })
})
