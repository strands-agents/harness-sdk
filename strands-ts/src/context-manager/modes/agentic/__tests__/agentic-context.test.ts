import { describe, it, expect, vi } from 'vitest'
import { createTokenUsageMiddleware } from '../agentic-context.js'
import { Agent } from '../../../../agent/agent.js'
import { InjectedBlock, Message, TextBlock, ToolResultBlock } from '../../../../types/messages.js'
import { ContextInjector } from '../../../../vended-plugins/context-injector/plugin.js'
import { Todos } from '../../../../vended-plugins/todos/plugin.js'
import { MockMessageModel } from '../../../../__fixtures__/mock-message-model.js'
import { createMockTool } from '../../../../__fixtures__/tool-helpers.js'
import type { InvokeModelContext } from '../../../../middleware/stages.js'
import type { Model, StreamOptions } from '../../../../models/model.js'
import type { MessageData, MessageMetadata } from '../../../../types/messages.js'

function createMockModel(contextWindowLimit = 200_000): Model {
  const model = new MockMessageModel()
  model.updateConfig({ contextWindowLimit })
  return model
}

function createContext(overrides: Partial<InvokeModelContext> = {}): InvokeModelContext {
  return {
    agent: {} as InvokeModelContext['agent'],
    model: createMockModel(),
    messages: [new Message({ role: 'user', content: [new TextBlock('hello')] })],
    toolSpecs: [],
    invocationState: {},
    ...overrides,
  }
}

describe('createTokenUsageMiddleware', () => {
  describe('when appending context status to the last message', () => {
    it('preserves trackingId and metadata without mutating the input message', async () => {
      const middleware = createTokenUsageMiddleware()
      const metadata: MessageMetadata = {
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        custom: { pinned: true },
      }
      const originalMessage = new Message({
        role: 'user',
        content: [new TextBlock('hello')],
        trackingId: 'durable-tracking-id-1',
        metadata,
      })
      const context = createContext({
        messages: [originalMessage],
        projectedInputTokens: 50_000,
      })

      const result = await middleware(context)

      expect(originalMessage.content).toEqual([new TextBlock('hello')])
      expect(result.messages).toEqual([
        new Message({
          role: 'user',
          content: [new TextBlock('hello'), expect.objectContaining({ type: 'textBlock' })],
          trackingId: 'durable-tracking-id-1',
          metadata,
        }),
      ])
      expect((result.messages[0]!.content[1] as TextBlock).text).toContain('<context-status>')
    })
  })

  describe('when combined with ContextInjector under agentic context management', () => {
    it('delivers injected environment context to the model ahead of context-status across turns', async () => {
      const model = new MockMessageModel()
        .addTurn(
          { type: 'textBlock', text: 'first reply' },
          { usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }
        )
        .addTurn(
          { type: 'textBlock', text: 'second reply' },
          { usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 } }
        )
      model.updateConfig({ contextWindowLimit: 100_000 })

      const recordedCalls: { messages: MessageData[]; dynamicTrailingBlocks: number }[] = []
      const originalStream = model.stream.bind(model)
      vi.spyOn(model, 'stream').mockImplementation(async function* (messages, options?: StreamOptions) {
        recordedCalls.push({
          messages: messages.map((message) => message.toJSON()),
          dynamicTrailingBlocks: options?.dynamicTrailingBlocks ?? 0,
        })
        yield* originalStream(messages, options)
      })

      let renderCount = 0
      const environmentText = '<environment-context>\ncwd: /repo\n</environment-context>'
      const agent = new Agent({
        model,
        printer: false,
        contextManager: 'agentic',
        plugins: [
          new ContextInjector({
            name: 'strands:environment:injector',
            renderContent: async () => {
              renderCount += 1
              return environmentText
            },
          }),
        ],
      })

      await agent.invoke('first question')
      await agent.invoke('second question')

      expect(renderCount).toBe(2)
      expect(agent.messages[0]!.content).toEqual([
        new TextBlock('first question'),
        new InjectedBlock({ text: environmentText, source: 'strands:environment:injector' }),
      ])
      expect(agent.messages[2]!.content).toEqual([
        new TextBlock('second question'),
        new InjectedBlock({ text: environmentText, source: 'strands:environment:injector' }),
      ])

      expect(recordedCalls).toHaveLength(2)
      expect(recordedCalls[0]).toEqual({
        messages: [
          {
            role: 'user',
            trackingId: agent.messages[0]!.trackingId,
            metadata: { custom: { turn_opener: true } },
            content: [
              { text: 'first question' },
              { text: `\n\n${environmentText}` },
              { text: expect.stringContaining('<context-status>') },
            ],
          },
        ],
        dynamicTrailingBlocks: 2,
      })
      expect(recordedCalls[1]).toEqual({
        messages: [
          {
            role: 'user',
            trackingId: agent.messages[0]!.trackingId,
            metadata: { custom: { turn_opener: true } },
            content: [{ text: 'first question' }],
          },
          {
            role: 'assistant',
            trackingId: agent.messages[1]!.trackingId,
            metadata: expect.objectContaining({
              usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
            }),
            content: [{ text: 'first reply' }],
          },
          {
            role: 'user',
            trackingId: agent.messages[2]!.trackingId,
            metadata: { custom: { turn_opener: true } },
            content: [
              { text: 'second question' },
              { text: `\n\n${environmentText}` },
              { text: expect.stringContaining('<context-status>') },
            ],
          },
        ],
        dynamicTrailingBlocks: 2,
      })
    })

    it('delivers Todos reminders on tool-result turns under agentic context management', async () => {
      const lookupTool = createMockTool(
        'lookup',
        () => new ToolResultBlock({ toolUseId: 'lookup-1', status: 'success', content: [new TextBlock('found')] })
      )
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'todo_write',
          toolUseId: 'todo-1',
          input: { todos: [{ content: 'Fix bug', activeForm: 'Fixing bug', status: 'in_progress' }] },
        })
        .addTurn({ type: 'toolUseBlock', name: 'lookup', toolUseId: 'lookup-1', input: {} })
        .addTurn({ type: 'textBlock', text: 'all done' })
      model.updateConfig({ contextWindowLimit: 100_000 })

      const recordedRequests: MessageData[][] = []
      const originalStream = model.stream.bind(model)
      vi.spyOn(model, 'stream').mockImplementation(async function* (messages, options?: StreamOptions) {
        recordedRequests.push(messages.map((message) => message.toJSON()))
        yield* originalStream(messages, options)
      })

      const agent = new Agent({
        model,
        printer: false,
        contextManager: 'agentic',
        tools: [lookupTool],
        plugins: [new Todos({ reminderInterval: 1 })],
      })

      await agent.invoke('work through the plan')

      expect(recordedRequests).toHaveLength(3)
      const thirdCallLastMessage = recordedRequests[2]!.at(-1)!
      expect(thirdCallLastMessage.content).toEqual([
        expect.objectContaining({ toolResult: expect.objectContaining({ toolUseId: 'lookup-1' }) }),
        { text: expect.stringContaining('[in_progress] Fixing bug') },
        { text: expect.stringContaining('<context-status>') },
      ])
    })
  })
})
