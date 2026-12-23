import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Client } from '@modelcontextprotocol/client'
import { Agent, type ToolList } from '../agent.js'
import { SessionManager } from '../../session/session-manager.js'
import { McpClient } from '../../mcp/index.js'
import { McpTool } from '../../tools/mcp-tool.js'
import { ToolProvider } from '../../tools/tool-provider.js'
import type { Tool } from '../../tools/tool.js'
import { logger } from '../../logging/logger.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'
import { collectGenerator, TestModelProvider } from '../../__fixtures__/model-test-helpers.js'
import { createMockTool, createRandomTool } from '../../__fixtures__/tool-helpers.js'
import { ConcurrentInvocationError, IdempotencyAbortedError } from '../../errors.js'
import {
  ConcurrentInvocationMode,
  MaxTokensError,
  TextBlock,
  OffloadedBlock,
  JsonBlock,
  CachePointBlock,
  Message,
  ToolUseBlock,
  ToolResultBlock,
  ReasoningBlock,
  GuardContentBlock,
  AudioBlock,
  ImageBlock,
  VideoBlock,
  DocumentBlock,
  InjectedBlock,
} from '../../index.js'
import type { InvokeOptions, MemoryStore } from '../../index.js'
import { MemoryManager } from '../../index.js'
import { AgentPrinter } from '../printer.js'
import {
  AfterInvocationEvent,
  AfterModelCallEvent,
  AfterToolCallEvent,
  AfterToolsEvent,
  AgentResultEvent,
  BeforeInvocationEvent,
  BeforeModelCallEvent,
  BeforeToolsEvent,
  InitializedEvent,
  InterruptEvent,
  MessageAddedEvent,
} from '../../hooks/events.js'
import { BedrockModel } from '../../models/bedrock.js'
import { ModelRouter } from '../../models/routing/router.js'
import type { Model } from '../../models/model.js'
import { StructuredOutputError } from '../../errors.js'
import { NO_STRUCTURED_OUTPUT_MESSAGE, STRUCTURED_OUTPUT_TOOL_NAME } from '../../tools/structured-output-tool.js'
import { expectLoopMetrics } from '../../__fixtures__/metrics-helpers.js'
import { expectAgentResult } from '../../__fixtures__/agent-helpers.js'
import { anyTrackingId } from '../../__fixtures__/message-helpers.js'
import type { StreamOptions } from '../../index.js'
import type { ModelStreamEvent } from '../../models/streaming.js'
import { InMemoryStorage } from '../../storage/in-memory-storage.js'

describe('Agent', () => {
  describe('stream', () => {
    describe('basic streaming', () => {
      it('returns AsyncGenerator', () => {
        const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
        const agent = new Agent({ model })

        const result = agent.stream('Test prompt')

        expect(result).toBeDefined()
        expect(typeof result[Symbol.asyncIterator]).toBe('function')
      })

      it('returns AsyncGenerator that can be iterated without type errors', async () => {
        const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
        const agent = new Agent({ model })

        // Ensures that the signature of agent.stream is correct
        for await (const _ of agent.stream('Test prompt')) {
          /* intentionally empty */
        }
      })

      it('yields AgentStreamEvent objects', async () => {
        const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
        const agent = new Agent({ model })

        const { items } = await collectGenerator(agent.stream('Test prompt'))

        expect(items.length).toBeGreaterThan(0)
        const firstItem = items[0]
        expect(firstItem).toEqual(
          new BeforeInvocationEvent({
            agent,
            invocationState: {},
            messages: [
              new Message({
                role: 'user',
                content: [new TextBlock('Test prompt')],
                trackingId: anyTrackingId,
              }),
            ],
          })
        )
      })

      it('returns AgentResult as generator return value', async () => {
        const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
        const agent = new Agent({ model })

        const { result } = await collectGenerator(agent.stream('Test prompt'))

        expect(result).toEqual(
          expectAgentResult({
            stopReason: 'endTurn',
            messageText: 'Hello',
            cycleCount: 1,
            traceCount: 1,
          })
        )
        // Verify trace structure
        expect(result.traces?.[0]?.children).toEqual(
          expect.arrayContaining([expect.objectContaining({ name: 'stream_messages' })])
        )
      })
    })

    describe('with tool use', () => {
      it('handles tool execution flow', async () => {
        const model = new MockMessageModel()
          .addTurn({ type: 'toolUseBlock', name: 'testTool', toolUseId: 'tool-1', input: {} })
          .addTurn({ type: 'textBlock', text: 'Tool result processed' })

        const tool = createMockTool(
          'testTool',
          () =>
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success' as const,
              content: [new TextBlock('Tool executed')],
            })
        )

        const agent = new Agent({ model, tools: [tool] })

        const { items, result } = await collectGenerator(agent.stream('Use the tool'))

        // Check that tool-related events are yielded
        const toolEvents = items.filter(
          (event) => event.type === 'beforeToolsEvent' || event.type === 'afterToolsEvent'
        )
        expect(toolEvents.length).toBeGreaterThan(0)

        // Check final result
        expect(result.stopReason).toBe('endTurn')
      })

      it('yields tool-related events', async () => {
        const model = new MockMessageModel()
          .addTurn({ type: 'toolUseBlock', name: 'testTool', toolUseId: 'tool-1', input: {} })
          .addTurn({ type: 'textBlock', text: 'Done' })

        const tool = createMockTool(
          'testTool',
          () =>
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success' as const,
              content: [new TextBlock('Success')],
            })
        )

        const agent = new Agent({ model, tools: [tool] })

        const { items } = await collectGenerator(agent.stream('Test'))

        const beforeTools = items.find((e) => e.type === 'beforeToolsEvent')
        const afterTools = items.find((e) => e.type === 'afterToolsEvent')

        expect(beforeTools).toEqual(
          new BeforeToolsEvent({
            agent: agent,
            message: new Message({
              role: 'assistant',
              content: [new ToolUseBlock({ name: 'testTool', toolUseId: 'tool-1', input: {} })],
              trackingId: anyTrackingId,
            }),
            invocationState: {},
          })
        )

        expect(afterTools).toBeDefined()
        expect(afterTools?.type).toBe('afterToolsEvent')
        expect(afterTools?.message).toEqual({
          type: 'message',
          role: 'user',
          trackingId: anyTrackingId,
          content: [
            {
              type: 'toolResultBlock',
              toolUseId: 'tool-1',
              status: 'success',
              content: [{ type: 'textBlock', text: 'Success' }],
            },
          ],
        })
        expect(afterTools).toHaveProperty('agent', agent)
      })
    })

    describe('error handling', () => {
      it('throws MaxTokensError when model hits token limit', async () => {
        const model = new MockMessageModel().addTurn(
          { type: 'textBlock', text: 'Partial...' },
          { stopReason: 'maxTokens' }
        )
        const agent = new Agent({ model })

        await expect(async () => {
          await collectGenerator(agent.stream('Test'))
        }).rejects.toThrow(MaxTokensError)
      })
    })

    describe('hook error cleanup', () => {
      it('fires AfterInvocationEvent when consumer breaks from stream and allows reinvocation', async () => {
        const model = new MockMessageModel()
          .addTurn({ type: 'toolUseBlock', name: 'testTool', toolUseId: 'tool-1', input: {} })
          .addTurn({ type: 'textBlock', text: 'Done' })

        const tool = createMockTool(
          'testTool',
          () =>
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success' as const,
              content: [new TextBlock('ok')],
            })
        )

        const agent = new Agent({ model, tools: [tool], printer: false })

        const afterInvocationCallback = vi.fn()
        agent.addHook(AfterInvocationEvent, afterInvocationCallback)

        for await (const event of agent.stream('Test')) {
          if (event.type === 'beforeToolsEvent') {
            break
          }
        }

        expect(afterInvocationCallback).toHaveBeenCalledOnce()

        const result = await agent.invoke('Test again')
        expect(result.stopReason).toBe('endTurn')
        expect(result.lastMessage.content[0]).toEqual(new TextBlock('Done'))
      })
    })
  })

  describe('invoke', () => {
    describe('basic invocation', () => {
      it('returns Promise<AgentResult>', async () => {
        const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
        const agent = new Agent({ model })

        const result = agent.invoke('Test prompt')

        expect(result).toBeInstanceOf(Promise)
        const awaited = await result
        expect(awaited).toHaveProperty('stopReason')
        expect(awaited).toHaveProperty('lastMessage')
      })

      it('returns correct stopReason and lastMessage', async () => {
        const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Response text' })
        const agent = new Agent({ model })

        const result = await agent.invoke('Test prompt')

        expect(result).toEqual(
          expectAgentResult({
            stopReason: 'endTurn',
            messageText: 'Response text',
            cycleCount: 1,
            traceCount: 1,
          })
        )
      })

      it('consumes stream events internally', async () => {
        const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
        const agent = new Agent({ model })

        const result = await agent.invoke('Test')

        expect(result).toEqual(
          expect.objectContaining({
            stopReason: 'endTurn',
            lastMessage: expect.objectContaining({
              type: 'message',
              role: 'assistant',
              content: expect.arrayContaining([expect.objectContaining({ type: 'textBlock', text: 'Hello' })]),
            }),
            metrics: expectLoopMetrics({ cycleCount: 1 }),
          })
        )
      })
    })

    describe('with tool use', () => {
      it('executes tools and returns final result', async () => {
        const model = new MockMessageModel()
          .addTurn(
            { type: 'toolUseBlock', name: 'calc', toolUseId: 'tool-1', input: { a: 1, b: 2 } },
            {
              usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
            }
          )
          .addTurn(
            { type: 'textBlock', text: 'The answer is 3' },
            {
              usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 },
            }
          )

        const tool = createMockTool(
          'calc',
          () =>
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success' as const,
              content: [new TextBlock('3')],
            })
        )

        const agent = new Agent({ model, tools: [tool] })

        const result = await agent.invoke('What is 1 + 2?')

        expect(result).toEqual(
          expectAgentResult({
            stopReason: 'endTurn',
            messageText: 'The answer is 3',
            cycleCount: 2,
            toolNames: ['calc'],
            traceCount: 2,
            usage: { inputTokens: 300, outputTokens: 80, totalTokens: 380 },
          })
        )
        // Verify detailed trace children structure
        expect(result.traces?.[0]?.children).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: 'stream_messages' }),
            expect.objectContaining({ name: 'Tool: calc' }),
          ])
        )
        expect(result.traces?.[1]?.children).toEqual(
          expect.arrayContaining([expect.objectContaining({ name: 'stream_messages' })])
        )
      })

      it('stores cycleId in trace metadata', async () => {
        const model = new MockMessageModel()
          .addTurn({ type: 'toolUseBlock', name: 'calc', toolUseId: 'tool-1', input: {} })
          .addTurn({ type: 'textBlock', text: 'Done' })

        const tool = createMockTool(
          'calc',
          () =>
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success' as const,
              content: [new TextBlock('result')],
            })
        )

        const agent = new Agent({ model, tools: [tool] })

        const result = await agent.invoke('Test')

        expect(result.traces).toEqual([
          expect.objectContaining({
            name: 'Cycle 1',
            metadata: expect.objectContaining({ cycleId: 'cycle-1' }),
          }),
          expect.objectContaining({
            name: 'Cycle 2',
            metadata: expect.objectContaining({ cycleId: 'cycle-2' }),
          }),
        ])
      })

      it('stores tool metadata in trace children', async () => {
        const model = new MockMessageModel()
          .addTurn({ type: 'toolUseBlock', name: 'testTool', toolUseId: 'tool-abc123', input: {} })
          .addTurn({ type: 'textBlock', text: 'Done' })

        const tool = createMockTool(
          'testTool',
          () =>
            new ToolResultBlock({
              toolUseId: 'tool-abc123',
              status: 'success' as const,
              content: [new TextBlock('result')],
            })
        )

        const agent = new Agent({ model, tools: [tool] })

        const result = await agent.invoke('Test')

        expect(result.traces).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              name: 'Cycle 1',
              children: expect.arrayContaining([
                expect.objectContaining({
                  name: 'Tool: testTool',
                  metadata: expect.objectContaining({
                    toolUseId: 'tool-abc123',
                    toolName: 'testTool',
                  }),
                }),
              ]),
            }),
          ])
        )
      })
    })

    describe('error handling', () => {
      it('propagates maxTokens error', async () => {
        const model = new MockMessageModel().addTurn(
          { type: 'textBlock', text: 'Partial' },
          { stopReason: 'maxTokens' }
        )
        const agent = new Agent({ model })

        await expect(agent.invoke('Test')).rejects.toThrow(MaxTokensError)
      })

      it.each([
        ['empty string', ''],
        ['whitespace string', '  \n'],
        ['blank text blocks', [new TextBlock(' '), new TextBlock('\n')]],
        ['blank content block data', [{ text: '' }]],
        ['user message with blank text', [{ role: 'user' as const, content: [{ text: '' }] }]],
        ['user message with no content', [{ role: 'user' as const, content: [] }]],
      ])('rejects a blank prompt (%s) without breaking later calls', async (_, prompt) => {
        const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
        const agent = new Agent({ model })

        await expect(agent.invoke(prompt)).rejects.toThrow('Input prompt is blank')

        expect(agent.messages).toEqual([])
        const result = await agent.invoke('Hi')
        expect(result.toString()).toBe('Hello')
      })

      it.each([
        ['text alongside blank text', [new TextBlock('hello'), new TextBlock('')]],
        [
          'image alongside blank text',
          [new TextBlock(''), new ImageBlock({ format: 'png', source: { bytes: new Uint8Array([1]) } })],
        ],
      ])('accepts a prompt with some non-blank content (%s)', async (_, prompt) => {
        const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
        const agent = new Agent({ model })

        const result = await agent.invoke(prompt)

        expect(result.toString()).toBe('Hello')
      })

      it.each([
        ['content block data', [{ toolUse: { toolUseId: 't1', name: 'probe', input: {} } }]],
        [
          'user message data',
          [{ role: 'user' as const, content: [{ toolUse: { toolUseId: 't1', name: 'probe', input: {} } }] }],
        ],
      ])('rejects a toolUse block in a user prompt (%s) without breaking later calls', async (_, prompt) => {
        const calls: string[] = []
        const probe = createMockTool('probe', () => {
          calls.push('called')
          return 'ran'
        })
        const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'world!' })
        const streamSpy = vi.spyOn(model, 'stream')
        const agent = new Agent({
          model,
          tools: [probe],
          messages: [
            { role: 'user', content: [{ text: 'earlier' }] },
            { role: 'assistant', content: [{ toolUse: { toolUseId: 'a1', name: 'probe', input: {} } }] },
          ],
        })
        const history = [...agent.messages]

        await expect(agent.invoke(prompt)).rejects.toStrictEqual(
          new TypeError("User messages cannot contain 'toolUse' content blocks.")
        )

        expect(calls).toEqual([])
        expect(streamSpy).not.toHaveBeenCalled()
        expect(agent.messages).toEqual(history)
        const result = await agent.invoke('hello')
        expect(result.toString()).toBe('world!')
      })

      it.each([
        ['no prompt', []],
        ['text prompt', 'hello'],
      ])('does not run or repair a preseeded user toolUse (%s)', async (_, prompt) => {
        const calls: string[] = []
        const probe = createMockTool('probe', () => {
          calls.push('called')
          return 'ran'
        })
        const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'from-model' })
        const streamSpy = vi.spyOn(model, 'stream')
        const agent = new Agent({
          model,
          tools: [probe],
          messages: [{ role: 'user', content: [{ toolUse: { toolUseId: 't1', name: 'probe', input: {} } }] }],
        })

        const result = await agent.invoke(prompt)

        expect(result.toString()).toBe('from-model')
        expect(streamSpy).toHaveBeenCalledTimes(1)
        expect(calls).toEqual([])
        expect(
          agent.messages.flatMap((message) => message.content).some((block) => block.type === 'toolResultBlock')
        ).toBe(false)
      })

      it('accepts assistant toolUse paired with a user toolResult in prompt history', async () => {
        const calls: string[] = []
        const probe = createMockTool('probe', () => {
          calls.push('called')
          return 'ran'
        })
        const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'continued' })
        const streamSpy = vi.spyOn(model, 'stream')
        const agent = new Agent({ model, tools: [probe] })

        const result = await agent.invoke([
          { role: 'user', content: [{ text: 'earlier' }] },
          { role: 'assistant', content: [{ toolUse: { toolUseId: 'h1', name: 'probe', input: {} } }] },
          {
            role: 'user',
            content: [{ toolResult: { toolUseId: 'h1', status: 'success', content: [{ text: '1' }] } }],
          },
          { role: 'user', content: [{ text: 'now summarize' }] },
        ])

        expect(result.toString()).toBe('continued')
        expect(streamSpy).toHaveBeenCalledTimes(1)
        expect(calls).toEqual([])
      })
    })

    describe('max tokens recovery', () => {
      it('adds the recovered partial message to history and continues on the next invocation', async () => {
        const tool = createMockTool('story_tool', () => 'unexpected')
        const toolSpy = vi.spyOn(tool, 'stream')
        const model = new MockMessageModel()
          .addTurn(
            [
              { type: 'textBlock', text: 'Here is a story' },
              { type: 'toolUseBlock', name: 'story_tool', toolUseId: 'tool-1', input: { story: 'Once' } },
            ],
            { stopReason: 'maxTokens' }
          )
          .addTurn({ type: 'textBlock', text: '6' })
        const agent = new Agent({ model, tools: [tool] })
        const addedMessages: Message[] = []
        agent.addHook(MessageAddedEvent, (event) => {
          addedMessages.push(event.message)
        })

        await expect(agent.invoke('Tell me a story!')).rejects.toThrow(MaxTokensError)

        const recovered = new Message({
          role: 'assistant',
          content: [
            new TextBlock('Here is a story'),
            new TextBlock(
              "The selected tool story_tool's tool use was incomplete due to maximum token limits being reached."
            ),
          ],
          trackingId: anyTrackingId,
        })
        expect(agent.messages).toStrictEqual([
          new Message({ role: 'user', content: [new TextBlock('Tell me a story!')], trackingId: anyTrackingId }),
          recovered,
        ])
        expect(addedMessages.at(-1)).toBe(agent.messages[1])
        expect(toolSpy).not.toHaveBeenCalled()

        const result = await agent.invoke('What is 3+3')

        expect(result.stopReason).toBe('endTurn')
        expect(agent.messages).toStrictEqual([
          new Message({ role: 'user', content: [new TextBlock('Tell me a story!')], trackingId: anyTrackingId }),
          recovered,
          new Message({ role: 'user', content: [new TextBlock('What is 3+3')], trackingId: anyTrackingId }),
          new Message({ role: 'assistant', content: [new TextBlock('6')], trackingId: anyTrackingId }),
        ])
      })

      it('replaces every tool use, keeps metadata, and leaves partialMessage unmodified', async () => {
        const usage = { inputTokens: 10, outputTokens: 100, totalTokens: 110 }
        const model = new MockMessageModel().addTurn(
          [
            { type: 'toolUseBlock', name: 'story_tool', toolUseId: 'tool-1', input: {} },
            { type: 'toolUseBlock', name: '', toolUseId: 'tool-2', input: {} },
          ],
          { stopReason: 'maxTokens', usage }
        )
        const agent = new Agent({ model })

        const error = await agent.invoke('Tell me a story!').catch((e: unknown) => e)

        expect(error).toBeInstanceOf(MaxTokensError)
        expect(agent.messages[1]).toStrictEqual(
          new Message({
            role: 'assistant',
            content: [
              new TextBlock(
                "The selected tool story_tool's tool use was incomplete due to maximum token limits being reached."
              ),
              new TextBlock(
                "The selected tool <unknown>'s tool use was incomplete due to maximum token limits being reached."
              ),
            ],
            trackingId: anyTrackingId,
            metadata: { usage },
          })
        )
        expect((error as MaxTokensError).partialMessage.content).toStrictEqual([
          new ToolUseBlock({ name: 'story_tool', toolUseId: 'tool-1', input: {} }),
          new ToolUseBlock({ name: '', toolUseId: 'tool-2', input: {} }),
        ])
      })

      it('does not add an empty partial message to history', async () => {
        const model = new MockMessageModel().addTurn([], { stopReason: 'maxTokens' })
        const agent = new Agent({ model })

        await expect(agent.invoke('Test')).rejects.toThrow(MaxTokensError)

        expect(agent.messages).toStrictEqual([
          new Message({ role: 'user', content: [new TextBlock('Test')], trackingId: anyTrackingId }),
        ])
      })

      it('does not add the partial message when a hook retries the model call', async () => {
        const model = new MockMessageModel()
          .addTurn({ type: 'textBlock', text: 'Partial' }, { stopReason: 'maxTokens' })
          .addTurn({ type: 'textBlock', text: 'Complete' })
        const agent = new Agent({ model })
        agent.addHook(AfterModelCallEvent, (event) => {
          if (event.error instanceof MaxTokensError) {
            event.retry = true
          }
        })

        const result = await agent.invoke('Test')

        expect(result.stopReason).toBe('endTurn')
        expect(agent.messages).toStrictEqual([
          new Message({ role: 'user', content: [new TextBlock('Test')], trackingId: anyTrackingId }),
          new Message({ role: 'assistant', content: [new TextBlock('Complete')], trackingId: anyTrackingId }),
        ])
      })

      it('does not add a message for other model errors', async () => {
        const model = new MockMessageModel().addTurn(new Error('boom'))
        const agent = new Agent({ model })

        await expect(agent.invoke('Test')).rejects.toThrow('boom')

        expect(agent.messages).toStrictEqual([
          new Message({ role: 'user', content: [new TextBlock('Test')], trackingId: anyTrackingId }),
        ])
      })
    })

    describe('metrics getter', () => {
      it('exposes accumulated metrics on the agent instance', async () => {
        const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
        const agent = new Agent({ model })

        expect(agent.metrics.cycleCount).toBe(0)

        await agent.invoke('Test')

        expect(agent.metrics.cycleCount).toBe(1)
      })

      it('includes the completed cycle duration in the returned result metrics', async () => {
        vi.useFakeTimers()
        vi.setSystemTime(0)

        try {
          const model = new MockMessageModel().addTurn(
            { type: 'toolUseBlock', name: 'slowTool', toolUseId: 'tool-1', input: {} },
            { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
          )

          const tool = createMockTool(
            'slowTool',
            (context) =>
              new ToolResultBlock({
                toolUseId: context.toolUse.toolUseId,
                status: 'success' as const,
                content: [new TextBlock('Done')],
              })
          )

          const agent = new Agent({ model, tools: [tool] })
          agent.addHook(BeforeToolsEvent, () => {
            vi.setSystemTime(60)
          })
          agent.addHook(AfterToolsEvent, (event: AfterToolsEvent) => {
            event.endTurn = true
          })

          const result = await agent.invoke('Test')

          expect(result.stopReason).toBe('endTurn')
          expect(result.metrics).toMatchObject({
            cycleCount: 1,
            totalDuration: 60,
            averageCycleTime: 60,
            latestAgentInvocation: { cycles: [{ duration: 60 }] },
          })
        } finally {
          vi.useRealTimers()
        }
      })

      it('includes the cycle duration when the model ends the turn without tools', async () => {
        vi.useFakeTimers()
        vi.setSystemTime(0)

        try {
          const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
          const agent = new Agent({ model })
          agent.addHook(BeforeModelCallEvent, () => {
            vi.setSystemTime(60)
          })

          const result = await agent.invoke('Test')

          expect(result.metrics).toMatchObject({
            cycleCount: 1,
            totalDuration: 60,
            averageCycleTime: 60,
            latestAgentInvocation: { cycles: [{ duration: 60 }] },
          })
        } finally {
          vi.useRealTimers()
        }
      })
    })

    describe('metrics on errors', () => {
      it('tracks cycle count when maxTokens error occurs', async () => {
        const model = new MockMessageModel()
          .addTurn(
            { type: 'toolUseBlock', name: 'testTool', toolUseId: 'tool-1', input: {} },
            {
              usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
            }
          )
          .addTurn(
            { type: 'textBlock', text: 'Partial' },
            {
              stopReason: 'maxTokens',
              usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
            }
          )

        const tool = createMockTool(
          'testTool',
          () =>
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success' as const,
              content: [new TextBlock('Done')],
            })
        )

        const agent = new Agent({ model, tools: [tool] })

        const meter = (agent as any)._meter
        await expect(agent.invoke('Test')).rejects.toThrow(MaxTokensError)

        expect(meter.metrics.cycleCount).toBe(2)
        // The second turn throws MaxTokensError after streaming its usage, which still counts
        expect(meter.metrics.accumulatedUsage).toStrictEqual({
          inputTokens: 180,
          outputTokens: 70,
          totalTokens: 250,
        })
        expect(meter.metrics.accumulatedMetrics).toStrictEqual({
          latencyMs: expect.any(Number),
        })
        expect(meter.metrics.toolMetrics).toStrictEqual({
          testTool: {
            callCount: 1,
            successCount: 1,
            errorCount: 0,
            totalTime: expect.any(Number),
          },
        })
      })

      it('collects local traces for completed cycles when error occurs mid-run', async () => {
        const model = new MockMessageModel()
          .addTurn(
            { type: 'toolUseBlock', name: 'testTool', toolUseId: 'tool-1', input: {} },
            {
              usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
            }
          )
          .addTurn(
            { type: 'textBlock', text: 'Partial' },
            {
              stopReason: 'maxTokens',
              usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
            }
          )

        const tool = createMockTool(
          'testTool',
          () =>
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success' as const,
              content: [new TextBlock('Done')],
            })
        )

        const agent = new Agent({ model, tools: [tool] })

        const tracer = (agent as any)._tracer
        await expect(agent.invoke('Test')).rejects.toThrow(MaxTokensError)

        // Cycle 1 completed (tool use), cycle 2 errored (maxTokens)
        expect(tracer.localTraces).toEqual([
          expect.objectContaining({
            name: 'Cycle 1',
            children: [
              expect.objectContaining({ name: 'stream_messages' }),
              expect.objectContaining({ name: 'Tool: testTool' }),
            ],
          }),
          expect.objectContaining({
            name: 'Cycle 2',
            children: [expect.objectContaining({ name: 'stream_messages' })],
          }),
        ])
      })

      it('tracks metrics when a hook throws an error', async () => {
        const model = new MockMessageModel()
          .addTurn(
            { type: 'toolUseBlock', name: 'testTool', toolUseId: 'tool-1', input: {} },
            {
              usage: { inputTokens: 60, outputTokens: 25, totalTokens: 85 },
            }
          )
          .addTurn({ type: 'textBlock', text: 'Done' })

        const tool = createMockTool(
          'testTool',
          () =>
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success' as const,
              content: [new TextBlock('Result')],
            })
        )

        const agent = new Agent({ model, tools: [tool] })

        agent.addHook(BeforeToolsEvent, () => {
          throw new Error('Hook failure')
        })

        const meter = (agent as any)._meter
        await expect(agent.invoke('Test')).rejects.toThrow('Hook failure')

        // The hook throws after the model returns but before tools execute,
        // so the first cycle's model usage is recorded but no tool metrics exist
        expect(meter.metrics.cycleCount).toBe(1)
        expect(meter.metrics.accumulatedUsage).toStrictEqual({
          inputTokens: 60,
          outputTokens: 25,
          totalTokens: 85,
        })
        expect(meter.metrics.accumulatedMetrics).toStrictEqual({
          latencyMs: expect.any(Number),
        })
        expect(meter.metrics.toolMetrics).toStrictEqual({})
      })
    })

    describe('hook error cleanup', () => {
      it('fires AfterInvocationEvent when a mid-stream hook throws', async () => {
        const model = new MockMessageModel()
          .addTurn({ type: 'toolUseBlock', name: 'testTool', toolUseId: 'tool-1', input: {} })
          .addTurn({ type: 'textBlock', text: 'Done' })

        const tool = createMockTool(
          'testTool',
          () =>
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success' as const,
              content: [new TextBlock('ok')],
            })
        )

        const agent = new Agent({ model, tools: [tool], printer: false })

        agent.addHook(AfterToolCallEvent, () => {
          throw new Error('hook error')
        })

        const afterInvocationCallback = vi.fn()
        agent.addHook(AfterInvocationEvent, afterInvocationCallback)

        await expect(agent.invoke('Test')).rejects.toThrow('hook error')
        expect(afterInvocationCallback).toHaveBeenCalledOnce()
      })

      it('fires AfterToolsEvent when a mid-stream hook throws', async () => {
        const model = new MockMessageModel()
          .addTurn({ type: 'toolUseBlock', name: 'testTool', toolUseId: 'tool-1', input: {} })
          .addTurn({ type: 'textBlock', text: 'Done' })

        const tool = createMockTool(
          'testTool',
          () =>
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success' as const,
              content: [new TextBlock('ok')],
            })
        )

        const agent = new Agent({ model, tools: [tool], printer: false })

        agent.addHook(AfterToolCallEvent, () => {
          throw new Error('hook error')
        })

        const afterToolsCallback = vi.fn()
        agent.addHook(AfterToolsEvent, afterToolsCallback)

        await expect(agent.invoke('Test')).rejects.toThrow('hook error')
        expect(afterToolsCallback).toHaveBeenCalledOnce()
      })

      it('does not fire AfterInvocationEvent when BeforeInvocationEvent hook throws', async () => {
        const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
        const agent = new Agent({ model, printer: false })

        agent.addHook(BeforeInvocationEvent, () => {
          throw new Error('before hook error')
        })

        const afterInvocationCallback = vi.fn()
        agent.addHook(AfterInvocationEvent, afterInvocationCallback)

        await expect(agent.invoke('Test')).rejects.toThrow('before hook error')
        expect(afterInvocationCallback).not.toHaveBeenCalled()
      })

      it('does not fire AfterToolsEvent when BeforeToolsEvent hook throws', async () => {
        const model = new MockMessageModel()
          .addTurn({ type: 'toolUseBlock', name: 'testTool', toolUseId: 'tool-1', input: {} })
          .addTurn({ type: 'textBlock', text: 'Done' })

        const tool = createMockTool(
          'testTool',
          () =>
            new ToolResultBlock({
              toolUseId: 'tool-1',
              status: 'success' as const,
              content: [new TextBlock('ok')],
            })
        )

        const agent = new Agent({ model, tools: [tool], printer: false })

        agent.addHook(BeforeToolsEvent, () => {
          throw new Error('before tools hook error')
        })

        const afterToolsCallback = vi.fn()
        agent.addHook(AfterToolsEvent, afterToolsCallback)

        await expect(agent.invoke('Test')).rejects.toThrow('before tools hook error')
        expect(afterToolsCallback).not.toHaveBeenCalled()
      })
    })
  })

  describe('API consistency', () => {
    it('invoke() and stream() produce same final result', async () => {
      const model1 = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Consistent response' })
      const model2 = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Consistent response' })

      const agent1 = new Agent({ model: model1 })
      const agent2 = new Agent({ model: model2 })

      const invokeResult = await agent1.invoke('Test')
      const { result: streamResult } = await collectGenerator(agent2.stream('Test'))

      expect(invokeResult.stopReason).toBe(streamResult.stopReason)
      expect(invokeResult.lastMessage.content).toEqual(streamResult.lastMessage.content)
    })

    it('both methods produce same result with tool use', async () => {
      const createToolAndModels = () => {
        const model = new MockMessageModel()
          .addTurn({ type: 'toolUseBlock', name: 'testTool', toolUseId: 'id', input: {} })
          .addTurn({ type: 'textBlock', text: 'Final' })

        const tool = createMockTool(
          'testTool',
          () =>
            new ToolResultBlock({
              toolUseId: 'id',
              status: 'success' as const,
              content: [new TextBlock('Tool ran')],
            })
        )

        return { model, tool }
      }

      const { model: model1, tool: tool1 } = createToolAndModels()
      const { model: model2, tool: tool2 } = createToolAndModels()

      const agent1 = new Agent({ model: model1, tools: [tool1] })
      const agent2 = new Agent({ model: model2, tools: [tool2] })

      const invokeResult = await agent1.invoke('Use tool')
      const { result: streamResult } = await collectGenerator(agent2.stream('Use tool'))

      expect(invokeResult).toEqual(
        expect.objectContaining({
          stopReason: streamResult.stopReason,
          // The two runs are independent agents, so message ids differ; compare role + content only.
          lastMessage: expect.objectContaining({
            role: streamResult.lastMessage.role,
            content: streamResult.lastMessage.content,
          }),
          traces: streamResult.traces?.map((t) =>
            expect.objectContaining({
              name: t.name,
              children: expect.arrayContaining(
                Array(t.children.length).fill(expect.objectContaining({ name: expect.any(String) }))
              ),
            })
          ),
        })
      )
    })
  })

  describe('messages', () => {
    it('returns array of messages', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model })

      expect(agent.messages).toEqual([])
    })

    it('reflects conversation history after invoke', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Response' })
      const agent = new Agent({ model })

      await agent.invoke('Hello')

      expect(agent.messages).toEqual([
        expect.objectContaining({
          role: 'user',
          content: [{ type: 'textBlock', text: 'Hello' }],
        }),
        expect.objectContaining({
          role: 'assistant',
          content: [{ type: 'textBlock', text: 'Response' }],
        }),
      ])
    })
  })

  describe('printer configuration', () => {
    it('validates output when printer is enabled', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello world' })

      // Capture output
      const outputs: string[] = []
      const mockAppender = (text: string) => outputs.push(text)

      // Create agent with custom printer for testing
      const agent = new Agent({ model, printer: false })
      ;(agent as any)._printer = new AgentPrinter(mockAppender)

      await collectGenerator(agent.stream('Test'))

      // Validate that text was output
      const allOutput = outputs.join('')
      expect(allOutput).toContain('Hello world')
    })

    it('does not create printer when printer is false', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, printer: false })

      expect(agent).toBeDefined()
      expect((agent as any)._printer).toBeUndefined()
    })

    it('defaults to printer=true when not specified', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model })

      expect(agent).toBeDefined()
      expect((agent as any)._printer).toBeDefined()
    })

    it('agent works correctly with printer disabled', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, printer: false })

      const { result } = await collectGenerator(agent.stream('Test'))

      expect(result).toBeDefined()
      expect(result.lastMessage.content).toEqual([{ type: 'textBlock', text: 'Hello' }])
    })
  })

  describe('concurrency guards', () => {
    it('prevents parallel invocations', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Response' })
      const agent = new Agent({ model })

      // Test parallel invoke() calls
      const invokePromise1 = agent.invoke('First')
      const invokePromise2 = agent.invoke('Second')

      await expect(invokePromise2).rejects.toThrow(ConcurrentInvocationError)
      await expect(invokePromise1).resolves.toBeDefined()
    })

    it('shares the running result across invoke and stream and releases the token afterward', async () => {
      const model = new MockMessageModel()
        .addTurn({ type: 'textBlock', text: 'First' })
        .addTurn({ type: 'textBlock', text: 'Next' })
      const agent = new Agent({ model })
      const options = { idempotencyToken: 'order-123' }
      const onResult = vi.fn<(event: AgentResultEvent) => void>()
      agent.addHook(AgentResultEvent, onResult)
      const primary = agent.stream('Process order', options)
      await primary.next()
      await expect(agent.invoke('Another order', { idempotencyToken: 'other' })).rejects.toThrow(
        ConcurrentInvocationError
      )
      const retry = agent.invoke('Process order', options)
      const streamRetry = collectGenerator(agent.stream('Process order', options))

      const { result } = await collectGenerator(primary)
      expect(await retry).toBe(result)
      const duplicate = await streamRetry
      expect(duplicate.result).toBe(result)
      expect(duplicate.items).toEqual([
        expect.objectContaining({ type: 'agentResultEvent', result, invocationContext: result.invocationContext }),
      ])
      expect(onResult.mock.calls.map(([event]) => event.result)).toEqual([result, result, result])
      expect(model.callCount).toBe(1)
      await agent.invoke('Next order', options)
      expect(model.callCount).toBe(2)
    })

    it.each([
      [0, 0, '0'],
      [false, 0, true],
      [9007199254740993n, 9007199254740993n, 9007199254740992],
      [
        { order: [42], region: 'us' },
        { region: 'us', order: [42] },
        { order: [43], region: 'us' },
      ],
      [
        new DataView(Uint8Array.of(42).buffer),
        new DataView(Uint8Array.of(42).buffer),
        new DataView(Uint8Array.of(43).buffer),
      ],
    ])('matches retry tokens by value', async (token, matching, different) => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'done' })
      const stream = vi.spyOn(model, 'stream')
      const agent = new Agent({ model, printer: false })
      const primary = agent.stream('First', { idempotencyToken: token })
      await primary.next()
      await expect(agent.invoke('Other', { idempotencyToken: different })).rejects.toThrow(ConcurrentInvocationError)
      const retry = agent.invoke('Retry', { idempotencyToken: matching })
      const { result } = await collectGenerator(primary)
      expect(await retry).toBe(result)
      expect(stream).toHaveBeenCalledTimes(1)
    })

    it('compares opaque tokens by identity', async () => {
      class RequestId {}
      const original = new RequestId()
      const agent = new Agent({ model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'done' }) })
      const primary = agent.stream('First', { idempotencyToken: original })
      await primary.next()
      await expect(agent.invoke('Other', { idempotencyToken: new RequestId() })).rejects.toThrow(
        ConcurrentInvocationError
      )
      const retry = agent.invoke('Retry', { idempotencyToken: original })
      expect((await collectGenerator(primary)).result).toBe(await retry)
    })

    it.each([undefined, null])('treats a missing token as a separate request', async (idempotencyToken) => {
      const agent = new Agent({ model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'done' }) })
      const primary = agent.stream('First', { idempotencyToken })
      await primary.next()
      const competing = expect(agent.invoke('Other', { idempotencyToken })).rejects.toThrow(ConcurrentInvocationError)
      await collectGenerator(primary)
      await competing
    })

    it('lets a waiting retry receive the result after its own cancel signal fires', async () => {
      const agent = new Agent({ model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'done' }) })
      const options = { idempotencyToken: 'order' }
      const primary = agent.stream('First', options)
      await primary.next()
      const controller = new AbortController()
      const retry = agent.invoke('Retry', { ...options, cancelSignal: controller.signal })
      controller.abort()
      const { result } = await collectGenerator(primary)
      expect(result.stopReason).toBe('endTurn')
      expect(await retry).toBe(result)
    })

    it('propagates the original error to retries', async () => {
      const failure = new Error('Request failed')
      const model = new MockMessageModel().addTurn(failure).addTurn({ type: 'textBlock', text: 'Recovered' })
      const agent = new Agent({ model })
      const options = { idempotencyToken: 'retry' }
      const [original, retry] = await Promise.all(
        [agent.invoke('First', options), agent.invoke('Retry', options)].map((call) =>
          call.catch((error: unknown) => error)
        )
      )
      expect(original).toMatchObject({ cause: failure })
      expect(retry).toBe(original)
      await expect(agent.invoke('Retry', options)).resolves.toBeDefined()
    })

    it('validates and exposes the concurrent invocation mode', () => {
      const model = new MockMessageModel()
      expect(new Agent({ model }).concurrentInvocationMode).toBe(ConcurrentInvocationMode.THROW)
      expect(
        new Agent({ model, concurrentInvocationMode: ConcurrentInvocationMode.UNSAFE_REENTRANT })
          .concurrentInvocationMode
      ).toBe('unsafeReentrant')
      expect(() => new Agent({ model, concurrentInvocationMode: 'unsafe_reentrant' as never })).toThrow(TypeError)
    })

    it('shares the result of an invocation a hook denies', async () => {
      const agent = new Agent({ model: new MockMessageModel() })
      const onResult = vi.fn<(event: AgentResultEvent) => void>()
      agent.addHook(AgentResultEvent, onResult)
      agent.addHook(BeforeInvocationEvent, (event) => {
        event.cancel = 'Denied'
      })
      const options = { idempotencyToken: 'denied' }
      const original = agent.invoke('First', options)
      const retry = agent.invoke('Retry', options)
      const result = await original
      expect(await retry).toBe(result)
      expect(onResult.mock.calls.map(([event]) => event.result)).toEqual([result, result])
    })

    it('rejects waiters when a stream closes before producing a result', async () => {
      const agent = new Agent({ model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'Recovered' }) })
      const options = { idempotencyToken: 'abandoned' }
      const primary = agent.stream('First', options)
      await primary.next()
      const rejection = expect(agent.invoke('Retry', options)).rejects.toThrow(IdempotencyAbortedError)
      for await (const _event of primary) break
      await rejection
      await expect(agent.invoke('Retry again', options)).resolves.toBeDefined()
    })

    it('keeps the result when a consumer stops at the final event', async () => {
      const agent = new Agent({ model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'Complete' }) })
      const options = { idempotencyToken: 'completed' }
      const primary = agent.stream('First', options)
      await primary.next()
      const retry = agent.invoke('Retry', options)
      for await (const event of primary) {
        if (event.type === 'agentResultEvent') {
          expect(event.result.stopReason).toBe('endTurn')
          break
        }
      }
      expect((await retry).stopReason).toBe('endTurn')
    })

    it('admits overlapping calls with the same token in unsafeReentrant mode and initializes once', async () => {
      const model = new MockMessageModel()
        .addTurn({ type: 'textBlock', text: 'First' })
        .addTurn({ type: 'textBlock', text: 'Second' })
      const agent = new Agent({ model, concurrentInvocationMode: 'unsafeReentrant' })
      const initialized = vi.fn()
      agent.addHook(InitializedEvent, initialized)
      const options = { idempotencyToken: 'shared' }
      const first = agent.stream('First', options)
      const second = agent.stream('Second', options)
      await Promise.all([first.next(), second.next()])
      expect(initialized).toHaveBeenCalledTimes(1)
      await collectGenerator(first)
      expect(agent.isInvoking).toBe(true)
      await collectGenerator(second)
      expect(agent.isInvoking).toBe(false)
      expect(model.callCount).toBe(2)
    })

    it('keeps cancellation active until the last overlapping invocation exits', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Next' })
      const agent = new Agent({ model, concurrentInvocationMode: 'unsafeReentrant' })
      const controller = new AbortController()
      const first = agent.stream('First', { cancelSignal: controller.signal })
      const second = agent.stream('Second')
      await first.next()
      await second.next()
      controller.abort()
      expect((await collectGenerator(first)).result.stopReason).toBe('cancelled')
      expect(agent.cancelSignal.aborted).toBe(true)
      expect((await collectGenerator(second)).result.stopReason).toBe('cancelled')
      expect((await agent.invoke('Next')).stopReason).toBe('endTurn')
    })

    it.each(['throw', 'unsafeReentrant'] as const)(
      'honors a hook-requested resume while cancellation is still active in %s mode',
      async (concurrentInvocationMode) => {
        const agent = new Agent({ model: new MockMessageModel(), concurrentInvocationMode })
        const cancellations: boolean[] = []
        agent.addHook(BeforeInvocationEvent, () => {
          if (cancellations.length === 0) agent.cancel()
        })
        agent.addHook(AfterInvocationEvent, (event) => {
          cancellations.push(event.agent.cancelSignal.aborted)
          if (cancellations.length === 1) event.resume = 'Continue'
        })
        expect((await agent.invoke('First')).stopReason).toBe('cancelled')
        expect(cancellations).toEqual([true, true])
      }
    )

    it('allows sequential invocations after lock is released', async () => {
      const model = new MockMessageModel()
        .addTurn({ type: 'textBlock', text: 'First response' })
        .addTurn({ type: 'textBlock', text: 'Second response' })
      const agent = new Agent({ model })

      const result1 = await agent.invoke('First')
      expect(result1.lastMessage.content).toEqual([{ type: 'textBlock', text: 'First response' }])

      const result2 = await agent.invoke('Second')
      expect(result2.lastMessage.content).toEqual([{ type: 'textBlock', text: 'Second response' }])
    })

    it('releases lock after errors and abandoned streams', async () => {
      // Test error case
      const model = new MockMessageModel()
        .addTurn({ type: 'textBlock', text: 'Partial' }, { stopReason: 'maxTokens' })
        .addTurn({ type: 'textBlock', text: 'Success' })
      const agent = new Agent({ model })

      await expect(agent.invoke('First')).rejects.toThrow(MaxTokensError)

      const result = await agent.invoke('Second')
      expect(result.lastMessage.content).toEqual([{ type: 'textBlock', text: 'Success' }])
    })
  })

  describe('nested tool arrays', () => {
    describe('flattens nested arrays at any depth', () => {
      const tool1 = createRandomTool()
      const tool2 = createRandomTool()
      const tool3 = createRandomTool()

      it.for([
        ['flat array', [tool1, tool2, tool3], [tool1, tool2, tool3]],
        ['single tool', [tool1], [tool1]],
        ['empty array', [], []],
        ['single level nesting', [[tool1, tool2], tool3], [tool1, tool2, tool3]],
        ['empty nested arrays', [[], tool1, []], [tool1]],
        ['deeply nested', [[[tool1]], [tool2], tool3], [tool1, tool2, tool3]],
        ['mixed nesting', [[tool1, [tool2]], tool3], [tool1, tool2, tool3]],
        ['very deep nesting', [[[[tool1]]]], [tool1]],
      ])('%i', ([, input, expected]) => {
        const agent = new Agent({ tools: input as ToolList })
        expect(agent.tools).toEqual(expected)
      })
    })

    it('accepts undefined tools', () => {
      const agent = new Agent({})

      expect(agent.tools).toEqual([])
    })

    it('catches duplicate tool names across nested arrays', () => {
      const tool1 = createRandomTool('duplicate')
      const tool2 = createRandomTool('duplicate')

      expect(() => new Agent({ tools: [[tool1], [tool2]] })).toThrow("Tool with name 'duplicate' already registered")
    })
  })

  describe('systemPrompt configuration', () => {
    describe('when provided as string SystemPromptData', () => {
      it('accepts and stores string system prompt', () => {
        const agent = new Agent({ systemPrompt: 'You are a helpful assistant' })
        expect(agent).toBeDefined()
      })
    })

    describe('when provided as array SystemPromptData', () => {
      it('converts TextBlockData to TextBlock', () => {
        const agent = new Agent({ systemPrompt: [{ text: 'System prompt text' }] })
        expect(agent).toBeDefined()
      })

      it('converts mixed block data types', () => {
        const agent = new Agent({
          systemPrompt: [{ text: 'First block' }, { cachePoint: { cacheType: 'default' } }, { text: 'Second block' }],
        })
        expect(agent).toBeDefined()
      })
    })

    describe('when provided as SystemPrompt (class instances)', () => {
      it('accepts array of class instances', () => {
        const systemPrompt = [new TextBlock('System prompt'), new CachePointBlock({ cacheType: 'default' })]
        const agent = new Agent({ systemPrompt })
        expect(agent).toBeDefined()
      })
    })

    describe('when modifying systemPrompt', () => {
      it('allows systemPrompt to be set after initialization', () => {
        const agent = new Agent({ systemPrompt: 'Initial prompt' })

        agent.systemPrompt = 'Updated prompt'

        expect(agent.systemPrompt).toEqual('Updated prompt')
      })

      it('allows systemPrompt to be changed between turns', async () => {
        const firstModel = new MockMessageModel().addTurn({ type: 'textBlock', text: 'First response' })

        const streamSpy = vi.spyOn(firstModel, 'stream')

        const agent = new Agent({ model: firstModel, systemPrompt: [new TextBlock('You are a helpful assistant')] })

        // First invocation with initial system prompt
        await agent.invoke('First prompt')
        expect(agent.systemPrompt).toEqual([new TextBlock('You are a helpful assistant')])

        // Should have been called with the given promp
        expect(streamSpy).toHaveBeenCalledWith(
          expect.any(Array),
          expect.objectContaining({
            systemPrompt: [new TextBlock('You are a helpful assistant')],
            toolSpecs: [],
          })
        )

        // Change system prompt and model
        agent.systemPrompt = 'You are a coding expert'

        // Second invocation should use new system prompt
        streamSpy.mockReset()
        await agent.invoke('Second prompt')
        expect(agent.systemPrompt).toEqual('You are a coding expert')
        expect(streamSpy).toHaveBeenCalledWith(
          expect.any(Array),
          expect.objectContaining({
            systemPrompt: 'You are a coding expert',
            toolSpecs: [],
          })
        )
      })
    })
  })

  describe('model property', () => {
    describe('when accessing the model field', () => {
      it('returns the configured model instance', () => {
        const model = new MockMessageModel()
        const agent = new Agent({ model })

        expect(agent.model).toBe(model)
      })

      it('returns default BedrockModel when no model provided', () => {
        const agent = new Agent()

        expect(agent.model).toBeDefined()
        expect(agent.model.constructor.name).toBe('BedrockModel')
      })
    })

    describe('when modifying the model field', () => {
      it('updates the model instance', () => {
        const initialModel = new MockMessageModel()
        const newModel = new MockMessageModel()
        const agent = new Agent({ model: initialModel })

        agent.model = newModel

        expect(agent.model).toBe(newModel)
        expect(agent.model).not.toBe(initialModel)
      })

      it('allows model change to persist across invocations', async () => {
        const firstModel = new MockMessageModel().addTurn({ type: 'textBlock', text: 'First response' })
        const secondModel = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Second response' })
        const agent = new Agent({ model: firstModel })

        // First invocation with initial model
        const firstResult = await agent.invoke('First prompt')
        expect(firstResult.lastMessage?.content[0]).toEqual(new TextBlock('First response'))

        // Change model
        agent.model = secondModel

        // Second invocation should use new model
        const secondResult = await agent.invoke('Second prompt')
        expect(secondResult.lastMessage?.content[0]).toEqual(new TextBlock('Second response'))
      })

      it('successfully switches between different model providers', async () => {
        const bedrockModel = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Bedrock response' })
        const openaiModel = new MockMessageModel().addTurn({ type: 'textBlock', text: 'OpenAI response' })
        const agent = new Agent({ model: bedrockModel })

        // First invocation
        const firstResult = await agent.invoke('First prompt')
        expect(firstResult.lastMessage?.content[0]).toEqual(new TextBlock('Bedrock response'))

        // Switch to different provider
        agent.model = openaiModel

        // Second invocation with new provider
        const secondResult = await agent.invoke('Second prompt')
        expect(secondResult.lastMessage?.content[0]).toEqual(new TextBlock('OpenAI response'))
      })
    })
  })

  describe('durable message id', () => {
    it('assigns a durable tracking id to every recorded message', async () => {
      const model = new MockMessageModel().addTurn(new TextBlock('Response'))
      const agent = new Agent({ model })

      await agent.invoke('Hello')

      expect(agent.messages).toHaveLength(2)
      for (const message of agent.messages) {
        expect(typeof message.trackingId).toBe('string')
      }
      // Ids are unique per message.
      expect(agent.messages[0]!.trackingId).not.toBe(agent.messages[1]!.trackingId)
    })

    it('preserves a caller-supplied id on input messages', async () => {
      const model = new MockMessageModel().addTurn(new TextBlock('Response'))
      const agent = new Agent({
        model,
        messages: [{ role: 'user', content: [{ text: 'Earlier' }], trackingId: 'caller-supplied' }],
      })

      await agent.invoke('Hello')

      expect(agent.messages[0]!.trackingId).toBe('caller-supplied')
    })
  })

  describe('multimodal input', () => {
    describe('with string input', () => {
      it('creates user message with single TextBlock', async () => {
        const model = new MockMessageModel().addTurn(new TextBlock('Response'))
        const agent = new Agent({ model })

        await agent.invoke('Hello')

        expect(agent.messages).toHaveLength(2)
        expect(agent.messages[0]).toEqual(
          new Message({
            role: 'user',
            content: [new TextBlock('Hello')],
            trackingId: anyTrackingId,
          })
        )
      })
    })

    describe('with ContentBlock[] input', () => {
      it('creates single user message with single TextBlock', async () => {
        const model = new MockMessageModel().addTurn(new TextBlock('Response'))
        const agent = new Agent({ model })

        await agent.invoke([new TextBlock('Hello')])

        expect(agent.messages).toHaveLength(2)
        expect(agent.messages[0]).toEqual(
          new Message({
            role: 'user',
            content: [new TextBlock('Hello')],
            trackingId: anyTrackingId,
          })
        )
      })

      it('creates single user message with multiple blocks', async () => {
        const model = new MockMessageModel().addTurn(new TextBlock('Response'))
        const agent = new Agent({ model })

        const contentBlocks = [new TextBlock('Analyze this'), new TextBlock('and this')]

        await agent.invoke(contentBlocks)

        expect(agent.messages).toHaveLength(2)
        expect(agent.messages[0]).toEqual(
          new Message({
            role: 'user',
            content: contentBlocks,
            trackingId: anyTrackingId,
          })
        )
      })

      it('supports all ContentBlock types', async () => {
        const model = new MockMessageModel().addTurn(new TextBlock('Response'))
        const agent = new Agent({ model })

        const contentBlocks = [
          new TextBlock('Text content'),
          new ToolResultBlock({
            toolUseId: 'id-1',
            status: 'success',
            content: [new TextBlock('Result')],
          }),
          new ReasoningBlock({ text: 'My reasoning' }),
          new CachePointBlock({ cacheType: 'default' }),
          new GuardContentBlock({ text: { text: 'Guard content', qualifiers: ['grounding_source'] } }),
          new AudioBlock({
            format: 'mp3',
            source: { bytes: new Uint8Array([1, 2, 3]) },
          }),
          new ImageBlock({
            format: 'png',
            source: { url: 'https://example.com/image.png' },
          }),
          new VideoBlock({
            format: 'mp4',
            source: { location: { type: 's3', uri: 's3://bucket/video.mp4' } },
          }),
          new DocumentBlock({
            format: 'pdf',
            name: 'doc.pdf',
            source: { bytes: new Uint8Array([1, 2, 3]) },
          }),
        ]

        await agent.invoke(contentBlocks)

        expect(agent.messages).toHaveLength(2)
        expect(agent.messages[0]).toEqual(
          new Message({
            role: 'user',
            content: contentBlocks,
            trackingId: anyTrackingId,
          })
        )
      })

      it('handles empty ContentBlock array', async () => {
        const model = new MockMessageModel().addTurn(new TextBlock('Response'))
        const agent = new Agent({ model })

        await agent.invoke([])

        expect(agent.messages).toHaveLength(1) // Only response message added
      })

      it('accepts ContentBlockData[] and converts to ContentBlock[]', async () => {
        const model = new MockMessageModel().addTurn(new TextBlock('Response'))
        const agent = new Agent({ model })

        await agent.invoke([
          { text: 'Hello from data format' },
          {
            toolResult: {
              toolUseId: 'id-1',
              status: 'success' as const,
              content: [{ text: 'Tool result' }, { json: { result: 42 } }],
            },
          },
          { reasoning: { text: 'My reasoning' } },
          { cachePoint: { cacheType: 'default' as const } },
          { guardContent: { text: { text: 'Guard text', qualifiers: ['query' as const] } } },
          {
            audio: {
              format: 'mp3' as const,
              source: { bytes: new Uint8Array([1, 2, 3]) },
            },
          },
          {
            image: {
              format: 'png' as const,
              source: { url: 'https://example.com/image.png' },
            },
          },
          {
            video: {
              format: 'mp4' as const,
              source: { location: { type: 's3' as const, uri: 's3://bucket/video.mp4' } },
            },
          },
          {
            document: {
              format: 'pdf' as const,
              name: 'doc.pdf',
              source: { bytes: new Uint8Array([1, 2, 3]) },
            },
          },
        ])

        expect(agent.messages).toHaveLength(2)
        const userMessage = agent.messages[0]!
        expect(userMessage.role).toBe('user')
        expect(userMessage.content).toHaveLength(9)
        expect(userMessage.content[0]).toEqual(new TextBlock('Hello from data format'))
        expect(userMessage.content[1]).toEqual(
          new ToolResultBlock({
            toolUseId: 'id-1',
            status: 'success',
            content: [new TextBlock('Tool result'), new JsonBlock({ json: { result: 42 } })],
          })
        )
      })
    })

    describe('with Message[] input', () => {
      it('appends single message to conversation', async () => {
        const model = new MockMessageModel().addTurn(new TextBlock('Response'))
        const agent = new Agent({ model })

        const userMessage = new Message({
          role: 'user',
          content: [new TextBlock('Hello')],
        })

        await agent.invoke([userMessage])

        expect(agent.messages).toHaveLength(2)
        expect(agent.messages[0]).toEqual(userMessage)
      })

      it('appends multiple messages in order', async () => {
        const model = new MockMessageModel().addTurn(new TextBlock('Response'))
        const agent = new Agent({ model })

        const messages = [
          new Message({
            role: 'user',
            content: [new TextBlock('First message')],
          }),
          new Message({
            role: 'assistant',
            content: [new TextBlock('Second message')],
          }),
          new Message({
            role: 'user',
            content: [new TextBlock('Third message')],
          }),
        ]

        await agent.invoke(messages)

        expect(agent.messages).toHaveLength(4) // 3 input + 1 response
        expect(agent.messages[0]).toEqual(messages[0])
        expect(agent.messages[1]).toEqual(messages[1])
        expect(agent.messages[2]).toEqual(messages[2])
      })

      it('handles empty Message array', async () => {
        const model = new MockMessageModel().addTurn(new TextBlock('Response'))
        const agent = new Agent({ model })

        await agent.invoke([])

        expect(agent.messages).toHaveLength(1) // Only response message added
      })

      it('accepts MessageData[] and converts to Message[]', async () => {
        const model = new MockMessageModel().addTurn(new TextBlock('Response'))
        const agent = new Agent({ model })

        const messageDataArray = [
          {
            role: 'user' as const,
            content: [{ text: 'First message' }],
          },
          {
            role: 'assistant' as const,
            content: [{ text: 'Second message' }],
          },
        ]

        await agent.invoke(messageDataArray)

        expect(agent.messages).toHaveLength(3) // 2 input + 1 response
        expect(agent.messages[0]).toEqual(
          new Message({
            role: 'user',
            content: [new TextBlock('First message')],
            trackingId: anyTrackingId,
          })
        )
        expect(agent.messages[1]).toEqual(
          new Message({
            role: 'assistant',
            content: [new TextBlock('Second message')],
            trackingId: anyTrackingId,
          })
        )
      })
    })
  })

  describe('auxModel', () => {
    it('defaults to model', () => {
      const model = new MockMessageModel()
      const agent = new Agent({ model })

      expect(agent.auxModel).toBe(model)
    })

    it('uses the configured auxModel', () => {
      const auxModel = new MockMessageModel()
      const agent = new Agent({ model: new MockMessageModel(), auxModel })

      expect(agent.auxModel).toBe(auxModel)
    })

    it('creates BedrockModel from a string model id', () => {
      const agent = new Agent({
        model: new MockMessageModel(),
        auxModel: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      })

      expect(agent.auxModel).toBeInstanceOf(BedrockModel)
      expect(agent.auxModel.getConfig().modelId).toBe('us.anthropic.claude-haiku-4-5-20251001-v1:0')
    })

    it('rejects a ModelRouter', () => {
      const router = new ModelRouter([new MockMessageModel()])

      expect(() => new Agent({ auxModel: router as unknown as Model })).toThrow(/ModelRouter/)
    })

    it('is reassignable at runtime', () => {
      const model = new MockMessageModel()
      const agent = new Agent({ model })
      const auxModel = new MockMessageModel()

      agent.auxModel = auxModel
      expect(agent.auxModel).toBe(auxModel)

      agent.auxModel = 'us.anthropic.claude-haiku-4-5-20251001-v1:0'
      expect(agent.auxModel).toBeInstanceOf(BedrockModel)

      agent.auxModel = undefined
      expect(agent.auxModel).toBe(model)

      expect(() => {
        agent.auxModel = new ModelRouter([new MockMessageModel()]) as unknown as Model
      }).toThrow(/ModelRouter/)
    })
  })

  describe('model initialization', () => {
    describe('when model is a string', () => {
      it('creates BedrockModel with specified modelId', () => {
        const agent = new Agent({ model: 'anthropic.claude-3-5-sonnet-20240620-v1:0' })

        expect(agent.model).toBeDefined()
        expect(agent.model.constructor.name).toBe('BedrockModel')
        expect(agent.model.getConfig().modelId).toBe('anthropic.claude-3-5-sonnet-20240620-v1:0')
      })

      it('creates BedrockModel with custom model ID', () => {
        const customModelId = 'custom.model.id'
        const agent = new Agent({ model: customModelId })

        expect(agent.model.getConfig().modelId).toBe(customModelId)
      })
    })

    describe('when model is explicit BedrockModel', () => {
      it('uses provided BedrockModel instance', () => {
        const explicitModel = new BedrockModel({ modelId: 'explicit-model-id' })
        const agent = new Agent({ model: explicitModel })

        expect(agent.model).toBe(explicitModel)
        expect(agent.model.getConfig().modelId).toBe('explicit-model-id')
      })
    })

    describe('when no model is provided', () => {
      it('creates default BedrockModel', () => {
        const agent = new Agent()

        expect(agent.model).toBeDefined()
        expect(agent.model.constructor.name).toBe('BedrockModel')
      })
    })

    describe('behavior parity', () => {
      it('string model behaves identically to explicit BedrockModel with same modelId', () => {
        const modelId = 'anthropic.claude-3-5-sonnet-20240620-v1:0'

        // Create agent with string model ID
        const agentWithString = new Agent({ model: modelId })

        // Create agent with explicit BedrockModel
        const explicitModel = new BedrockModel({ modelId })
        const agentWithExplicit = new Agent({ model: explicitModel })

        // Both should have same modelId
        expect(agentWithString.model.getConfig().modelId).toBe(agentWithExplicit.model.getConfig().modelId)
        expect(agentWithString.model.getConfig().modelId).toBe(modelId)
      })
    })
  })

  describe('structured output', () => {
    describe('attempt limit', () => {
      const schema = z.object({ steps: z.array(z.string()) })
      const valid = { steps: ['review'] }
      const textReply = new TextBlock('Plain text instead of structured output')

      function outputCall(input: ToolUseBlock['input'] = {}, toolUseId = 'output'): ToolUseBlock {
        return new ToolUseBlock({ name: STRUCTURED_OUTPUT_TOOL_NAME, toolUseId, input })
      }

      it.each([
        {
          name: 'no output tool calls',
          responses: ['text', 'text', 'text', 'text'],
          stopReason: 'limitStructuredOutputAttempts',
        },
        {
          name: 'invalid input before forcing',
          responses: ['invalid', 'text', 'text', 'text'],
          stopReason: 'limitStructuredOutputAttempts',
        },
        {
          name: 'different tool called when forced',
          responses: ['text', 'other', 'invalid', 'text'],
          stopReason: 'limitStructuredOutputAttempts',
        },
        {
          name: 'valid output on final attempt',
          responses: ['text', 'text', 'invalid', 'valid'],
          stopReason: 'toolUse',
        },
      ] as const)('retries failed attempts until the limit: $name', async ({ responses, stopReason }) => {
        const blocks = {
          text: textReply,
          invalid: outputCall({}, 'invalid'),
          valid: outputCall(valid, 'valid'),
          other: new ToolUseBlock({ toolUseId: 'other', name: 'unknown_tool', input: {} }),
        }
        const model = new MockMessageModel()
        for (const response of responses) model.addTurn(blocks[response])
        model.addTurn(blocks.valid)
        const agent = new Agent({ model, structuredOutputSchema: schema, printer: false })

        const result = await agent.invoke('Plan a review', { limits: { structuredOutputAttempts: 3 } })

        expect({
          stopReason: result.stopReason,
          structuredOutput: result.structuredOutput,
          lastContent: result.lastMessage.content,
          modelCalls: model.callCount,
        }).toEqual({
          stopReason,
          structuredOutput: stopReason === 'toolUse' ? valid : undefined,
          lastContent: [blocks[responses[3]]],
          modelCalls: 4,
        })
      })

      it('returns the model reply when the limit is reached on the forced retry', async () => {
        const model = new MockMessageModel().addTurn(textReply).addTurn(textReply)
        const agent = new Agent({ model, structuredOutputSchema: schema, printer: false })

        const result = await agent.invoke('Plan a review', { limits: { structuredOutputAttempts: 1 } })

        expect({
          stopReason: result.stopReason,
          lastContent: result.lastMessage.content,
          history: agent.messages.map((message) => message.role),
          modelCalls: model.callCount,
        }).toEqual({
          stopReason: 'limitStructuredOutputAttempts',
          lastContent: [textReply],
          history: ['user', 'assistant'],
          modelCalls: 2,
        })
        expect(agent.messages[1]).toStrictEqual(result.lastMessage)
      })

      it('returns the model reply when a turn limit is reached before forcing', async () => {
        const model = new MockMessageModel().addTurn(textReply).addTurn(new Error('Unexpected model call'))
        const agent = new Agent({ model, structuredOutputSchema: schema, printer: false })

        const result = await agent.invoke('Plan a review', { limits: { turns: 1 } })

        expect({
          stopReason: result.stopReason,
          lastContent: result.lastMessage.content,
          modelCalls: model.callCount,
        }).toEqual({ stopReason: 'limitTurns', lastContent: [textReply], modelCalls: 1 })
        expect(agent.messages[1]).toStrictEqual(result.lastMessage)
      })

      it('throws without an attempt limit when the forced retry fails', async () => {
        const agent = new Agent({ model: new MockMessageModel().addTurn(textReply), structuredOutputSchema: schema })

        await expect(agent.invoke('Plan a review', { limits: { turns: 5 } })).rejects.toThrow(
          new StructuredOutputError(NO_STRUCTURED_OUTPUT_MESSAGE)
        )
      })

      it('counts filtered responses toward the attempt limit', async () => {
        const model = new MockMessageModel().addTurn(textReply)
        for (let attempt = 0; attempt < 3; attempt++) {
          model.addTurn(new TextBlock('Filtered'), { stopReason: 'contentFiltered' })
        }
        model.addTurn(outputCall(valid))
        const agent = new Agent({ model, structuredOutputSchema: schema, printer: false })

        const result = await agent.invoke('Plan a review', { limits: { structuredOutputAttempts: 3 } })

        expect({
          stopReason: result.stopReason,
          structuredOutput: result.structuredOutput,
          modelCalls: model.callCount,
        }).toEqual({ stopReason: 'limitStructuredOutputAttempts', structuredOutput: undefined, modelCalls: 4 })
      })

      it('starts each root call with a fresh attempt budget', async () => {
        const model = new MockMessageModel()
        for (let attempt = 0; attempt < 6; attempt++) model.addTurn(outputCall({}, `output-${attempt}`))
        model.addTurn(outputCall(valid))
        const agent = new Agent({ model, printer: false })
        const options = { structuredOutputSchema: schema, limits: { structuredOutputAttempts: 3 } }

        const first = await agent.invoke('Plan a review', options)
        const firstCalls = model.callCount
        const second = await agent.invoke('Plan a review', options)

        expect({
          stopReasons: [first.stopReason, second.stopReason],
          modelCalls: [firstCalls, model.callCount],
          tools: agent.tools.map((entry) => entry.name),
          lastContent: agent.messages.at(-1)?.content,
        }).toEqual({
          stopReasons: ['limitStructuredOutputAttempts', 'limitStructuredOutputAttempts'],
          modelCalls: [3, 6],
          tools: [],
          lastContent: [expect.objectContaining({ type: 'toolResultBlock', status: 'error' })],
        })
      })

      it("continues the attempt budget when passed the previous call's invocation context", async () => {
        const model = new MockMessageModel()
        for (let attempt = 0; attempt < 3; attempt++) model.addTurn(outputCall({}, `output-${attempt}`))
        const agent = new Agent({ model, structuredOutputSchema: schema, printer: false })

        const first = await agent.invoke('Plan a review', { limits: { structuredOutputAttempts: 2 } })
        const second = await agent.invoke('Try again', { invocationContext: first.invocationContext! })

        expect({ stopReasons: [first.stopReason, second.stopReason], modelCalls: model.callCount }).toEqual({
          stopReasons: ['limitStructuredOutputAttempts', 'limitStructuredOutputAttempts'],
          modelCalls: 2,
        })
      })

      it('preserves the attempt budget across a hook resume', async () => {
        const model = new MockMessageModel()
        for (let attempt = 0; attempt < 6; attempt++) model.addTurn(outputCall({}, `output-${attempt}`))
        const agent = new Agent({ model, structuredOutputSchema: schema, printer: false })
        let resumeInput: AfterInvocationEvent['resume']

        agent.addHook(BeforeToolsEvent, (event) => {
          if (model.callCount === 3) event.interrupt({ name: 'approve' })
        })
        agent.addHook(InterruptEvent, (event) => {
          resumeInput = [{ interruptResponse: { interruptId: event.interrupt.id, response: 'approved' } }]
        })
        agent.addHook(AfterInvocationEvent, (event) => {
          event.resume = resumeInput
          resumeInput = undefined
        })

        const result = await agent.invoke('Plan a review', { limits: { structuredOutputAttempts: 3 } })

        expect({
          stopReason: result.stopReason,
          structuredOutput: result.structuredOutput,
          modelCalls: model.callCount,
        }).toEqual({ stopReason: 'limitStructuredOutputAttempts', structuredOutput: undefined, modelCalls: 3 })
      })

      it('counts a forced response that calls another tool before an interrupt', async () => {
        const lookup = createMockTool('lookup', () => 'found')
        const model = new MockMessageModel()
          .addTurn(textReply)
          .addTurn({ type: 'toolUseBlock', name: 'lookup', toolUseId: 'lookup', input: {} })
          .addTurn(new Error('Unexpected model call'))
        const agent = new Agent({ model, tools: [lookup], structuredOutputSchema: schema, printer: false })
        agent.addHook(BeforeToolsEvent, (event) => {
          event.interrupt({ name: 'approve' })
        })

        const paused = await agent.invoke('Plan a review', { limits: { structuredOutputAttempts: 1 } })
        const result = await agent.invoke(
          paused.interrupts!.map((interrupt) => ({
            interruptResponse: { interruptId: interrupt.id, response: 'approved' },
          })),
          { invocationContext: paused.invocationContext! }
        )

        expect({ stopReasons: [paused.stopReason, result.stopReason], modelCalls: model.callCount }).toEqual({
          stopReasons: ['interrupt', 'limitStructuredOutputAttempts'],
          modelCalls: 2,
        })
      })

      it('counts a failed attempt when a hook ends the turn', async () => {
        const model = new MockMessageModel()
          .addTurn(outputCall({}, 'invalid'))
          .addTurn(new Error('Unexpected model call'))
        const agent = new Agent({ model, structuredOutputSchema: schema, printer: false })
        agent.addHook(AfterToolsEvent, (event) => {
          event.endTurn = 'Paused for review'
        })

        const ended = await agent.invoke('Plan a review', { limits: { structuredOutputAttempts: 1 } })
        const result = await agent.invoke('Continue', { invocationContext: ended.invocationContext! })

        expect({ stopReasons: [ended.stopReason, result.stopReason], modelCalls: model.callCount }).toEqual({
          stopReasons: ['endTurn', 'limitStructuredOutputAttempts'],
          modelCalls: 1,
        })
      })

      it('counts a failed attempt on a turn that pauses at a checkpoint', async () => {
        const model = new MockMessageModel()
          .addTurn(outputCall())
          .addTurn(outputCall())
          .addTurn(new Error('Unexpected model call'))
        const agent = new Agent({ model, structuredOutputSchema: schema, checkpointing: true, printer: false })

        const afterModel = await agent.invoke('Plan a review', { limits: { structuredOutputAttempts: 1 } })
        const afterTools = await agent.invoke(
          { checkpointResume: { checkpoint: afterModel.checkpoint!.toJSON() } },
          { invocationContext: afterModel.invocationContext! }
        )
        const result = await agent.invoke(
          { checkpointResume: { checkpoint: afterTools.checkpoint!.toJSON() } },
          { invocationContext: afterTools.invocationContext! }
        )

        expect({
          positions: [afterModel.checkpoint?.position, afterTools.checkpoint?.position],
          stopReason: result.stopReason,
          modelCalls: model.callCount,
        }).toEqual({
          positions: ['afterModel', 'afterTools'],
          stopReason: 'limitStructuredOutputAttempts',
          modelCalls: 2,
        })
      })

      it.each([
        { name: 'invalid then valid', blocks: [outputCall({}, 'invalid'), outputCall(valid, 'valid')] },
        { name: 'valid then invalid', blocks: [outputCall(valid, 'valid'), outputCall({}, 'invalid')] },
      ])('returns the valid output of a response that also has an invalid call: $name', async ({ blocks }) => {
        const model = new MockMessageModel().addTurn(blocks).addTurn(new Error('Unexpected model call'))
        const agent = new Agent({ model, structuredOutputSchema: schema, printer: false })

        const result = await agent.invoke('Plan a review', { limits: { structuredOutputAttempts: 1 } })

        expect({ structuredOutput: result.structuredOutput, modelCalls: model.callCount }).toEqual({
          structuredOutput: valid,
          modelCalls: 1,
        })
      })

      it('does not count valid output that history offloading rewrites', async () => {
        const largeValid = { steps: ['Review the change thoroughly before merging. '.repeat(400)] }
        const model = new MockMessageModel()
          .addTurn(outputCall(largeValid, 'large'))
          .addTurn(outputCall(valid, 'small'))
        const agent = new Agent({ model, structuredOutputSchema: schema, contextManager: 'auto', printer: false })

        const first = await agent.invoke('Plan a review', { limits: { structuredOutputAttempts: 1 } })
        const second = await agent.invoke('Plan another', { invocationContext: first.invocationContext! })

        expect({
          outputs: [first.structuredOutput, second.structuredOutput],
          offloaded: agent.messages[2]?.content,
        }).toEqual({
          outputs: [largeValid, valid],
          offloaded: [expect.objectContaining({ status: 'success', content: [expect.any(TextBlock)] })],
        })
      })

      it('counts one attempt per model response', async () => {
        const model = new MockMessageModel()
          .addTurn([outputCall({}, 'invalid-1'), outputCall({}, 'invalid-2')])
          .addTurn(outputCall(valid))
        const agent = new Agent({ model, structuredOutputSchema: schema, printer: false })

        const result = await agent.invoke('Plan a review', { limits: { structuredOutputAttempts: 2 } })

        expect({ structuredOutput: result.structuredOutput, modelCalls: model.callCount }).toEqual({
          structuredOutput: valid,
          modelCalls: 2,
        })
      })

      it.each([
        { limits: { turns: 1 }, stopReason: 'limitTurns' },
        { limits: { outputTokens: 1 }, stopReason: 'limitOutputTokens' },
        { limits: { totalTokens: 2 }, stopReason: 'limitTotalTokens' },
      ])('reports $stopReason before the attempt limit', async ({ limits, stopReason }) => {
        const model = new MockMessageModel()
          .addTurn(outputCall(), { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } })
          .addTurn(new Error('Unexpected model call'))
        const agent = new Agent({ model, structuredOutputSchema: schema, printer: false })

        const result = await agent.invoke('Plan a review', { limits: { ...limits, structuredOutputAttempts: 1 } })

        expect({
          stopReason: result.stopReason,
          structuredOutput: result.structuredOutput,
          modelCalls: model.callCount,
        }).toEqual({ stopReason, structuredOutput: undefined, modelCalls: 1 })
      })

      it('does not count ordinary tool failures', async () => {
        const unavailable = createMockTool('unavailable', () => {
          throw new Error('service unavailable')
        })
        const model = new MockMessageModel()
          .addTurn({ type: 'toolUseBlock', name: 'unavailable', toolUseId: 'service', input: {} })
          .addTurn(outputCall(valid))
        const agent = new Agent({ model, tools: [unavailable], structuredOutputSchema: schema, printer: false })

        const result = await agent.invoke('Plan a review', { limits: { structuredOutputAttempts: 1 } })

        expect({ structuredOutput: result.structuredOutput, modelCalls: model.callCount }).toEqual({
          structuredOutput: valid,
          modelCalls: 2,
        })
      })
    })

    const longAnswer = 'Rust has a steep learning curve but produces fast single binaries. '.repeat(120)

    it.each([
      { mode: 'disabled', contextManager: false, answer: longAnswer, offloaded: false },
      { mode: 'auto with short output', contextManager: 'auto', answer: 'Short answer.', offloaded: false },
      { mode: 'auto with large output', contextManager: 'auto', answer: longAnswer, offloaded: true },
      { mode: 'agentic below threshold', contextManager: 'agentic', answer: longAnswer, offloaded: false },
      { mode: 'agentic above threshold', contextManager: 'agentic', answer: longAnswer.repeat(5), offloaded: true },
    ] as const)('preserves validated structured output with $mode', async ({ contextManager, answer, offloaded }) => {
      // Context management may rewrite history, but must preserve the returned output (#5207).
      const schema = z.object({ message: z.string().trim() })
      const expected = { message: answer.trim() }
      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'strands_structured_output',
          toolUseId: 'tool-1',
          input: { message: answer },
        })
        .addTurn({
          type: 'toolUseBlock',
          name: 'strands_structured_output',
          toolUseId: 'tool-2',
          input: { message: 'Short fallback answer.' },
        })
      const agent = new Agent({ model, contextManager, printer: false })

      const result = await agent.invoke('Test', { structuredOutputSchema: schema })

      expect(result.structuredOutput).toEqual(expected)
      expect(model.callCount).toBe(1)
      expect(agent.messages[2]?.content).toEqual([
        new ToolResultBlock({
          toolUseId: 'tool-1',
          status: 'success',
          content: [offloaded ? expect.any(TextBlock) : new JsonBlock({ json: expected })],
        }),
      ])
    })

    it('continues offloading ordinary tool results', async () => {
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'large_result', toolUseId: 'tool-1', input: {} })
        .addTurn({ type: 'textBlock', text: 'Done' })
      const largeResult = createMockTool(
        'large_result',
        () =>
          new ToolResultBlock({
            toolUseId: 'tool-1',
            status: 'success',
            content: [new JsonBlock({ json: { message: longAnswer } })],
          })
      )
      const agent = new Agent({ model, tools: [largeResult], contextManager: 'auto', printer: false })

      const result = await agent.invoke('Test')

      expect(result.structuredOutput).toBeUndefined()
      expect(result.lastMessage.content).toEqual([new TextBlock('Done')])
      expect(model.callCount).toBe(2)
      expect(agent.messages[2]?.content).toEqual([
        new ToolResultBlock({
          toolUseId: 'tool-1',
          status: 'success',
          content: [
            new OffloadedBlock({
              text: expect.any(String),
              method: 'truncate',
              ref: 'tool-1',
              tokens: expect.any(Number),
            }),
          ],
        }),
      ])
    })

    it('returns structured output when schema provided and tool used', async () => {
      const schema = z.object({ name: z.string(), age: z.number() })

      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'strands_structured_output',
          toolUseId: 'tool-1',
          input: { name: 'John', age: 30 },
        })
        .addTurn({ type: 'textBlock', text: 'Done' })

      const agent = new Agent({ model, structuredOutputSchema: schema })

      const result = await agent.invoke('Test')

      expect(result.structuredOutput).toEqual({ name: 'John', age: 30 })
      expect(model.callCount).toBe(1)
    })

    it('throws and keeps an agent tool named like the structured output tool', async () => {
      const tool = createMockTool(
        STRUCTURED_OUTPUT_TOOL_NAME,
        () => new ToolResultBlock({ toolUseId: 'tool-1', status: 'success', content: [] })
      )
      const model = new MockMessageModel()
      const agent = new Agent({ model, tools: [tool], structuredOutputSchema: z.object({ value: z.number() }) })

      await expect(agent.invoke('Test')).rejects.toThrow(
        "Tool with name 'strands_structured_output' already registered"
      )
      expect(agent.toolRegistry.get(STRUCTURED_OUTPUT_TOOL_NAME)).toBe(tool)
      expect(model.callCount).toBe(0)
    })

    it('forces structured output tool when model does not use it', async () => {
      const schema = z.object({ value: z.number() })

      const model = new MockMessageModel()
        .addTurn({ type: 'textBlock', text: 'First response' })
        .addTurn({ type: 'toolUseBlock', name: 'strands_structured_output', toolUseId: 'tool-1', input: { value: 42 } })
        .addTurn({ type: 'textBlock', text: 'Done' })

      const agent = new Agent({ model, structuredOutputSchema: schema })

      const result = await agent.invoke('Test')

      expect(result.structuredOutput).toEqual({ value: 42 })
    })

    it('does not send assistant-ended conversation when forcing structured output retry', async () => {
      // Regression for https://github.com/strands-agents/sdk-typescript/issues/1039
      // When the model responds with plain text instead of calling the structured output tool,
      // the forced-retry model call must not see a conversation ending with an assistant message.
      // Bedrock/Anthropic-family models reject assistant message prefill.
      const schema = z.object({ value: z.number() })

      const model = new MockMessageModel()
        .addTurn({ type: 'textBlock', text: 'Plain text, no tool call' })
        .addTurn({ type: 'toolUseBlock', name: 'strands_structured_output', toolUseId: 'tool-1', input: { value: 42 } })
        .addTurn({ type: 'textBlock', text: 'Done' })

      // Snapshot the role sequence at each model call, since `messages` is passed by reference
      // and mutates during the agent loop.
      const roleSnapshots: string[][] = []
      const originalStream = model.stream.bind(model)
      vi.spyOn(model, 'stream').mockImplementation((messages, options) => {
        roleSnapshots.push(messages.map((m) => m.role))
        return originalStream(messages, options)
      })

      const agent = new Agent({ model, structuredOutputSchema: schema })
      await agent.invoke('Test')

      expect(roleSnapshots.length).toBeGreaterThanOrEqual(2)

      // The forced-retry (second) call must not see a conversation ending with an assistant turn.
      const secondCallRoles = roleSnapshots[1]!
      expect(secondCallRoles[secondCallRoles.length - 1]).toBe('user')
    })

    it('throws StructuredOutputError when model refuses to use tool after forcing', async () => {
      const schema = z.object({ value: z.number() })

      // Model returns text twice - once normally, once when forced
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Response' })

      const agent = new Agent({ model, structuredOutputSchema: schema })

      await expect(agent.invoke('Test')).rejects.toThrow(new StructuredOutputError(NO_STRUCTURED_OUTPUT_MESSAGE))
    })

    it('passes the schema on the retry and accepts a JSON text response', async () => {
      const schema = z.object({ value: z.number() })
      const model = new MockMessageModel()
        .addTurn({ type: 'textBlock', text: 'Plain text, no tool call' })
        .addTurn({ type: 'textBlock', text: '{"value": 42}' })
      const streamOptions: (StreamOptions | undefined)[] = []
      const originalStream = model.stream.bind(model)
      vi.spyOn(model, 'stream').mockImplementation((messages, options) => {
        streamOptions.push(options)
        return originalStream(messages, options)
      })

      const agent = new Agent({ model, tools: [createRandomTool('lookup')], structuredOutputSchema: schema })
      const result = await agent.invoke('Test')

      expect(result.structuredOutput).toStrictEqual({ value: 42 })
      expect(result.stopReason).toBe('endTurn')
      expect(agent.messages.map((message) => message.role)).toStrictEqual(['user', 'assistant'])
      expect(agent.messages[1]).toStrictEqual(result.lastMessage)
      expect(streamOptions.map((options) => options?.structuredOutputSchema)).toStrictEqual([undefined, schema])
      expect(streamOptions.map((options) => options?.toolChoice)).toStrictEqual([
        undefined,
        { tool: { name: 'strands_structured_output' } },
      ])
      expect(streamOptions[1]?.toolSpecs?.map((spec) => spec.name)).toStrictEqual([
        'lookup',
        'strands_structured_output',
      ])
    })

    it('throws StructuredOutputError when the JSON text response fails validation', async () => {
      const schema = z.object({ value: z.number() })
      const model = new MockMessageModel()
        .addTurn({ type: 'textBlock', text: 'Plain text, no tool call' })
        .addTurn({ type: 'textBlock', text: '{"value": "not a number"}' })

      const agent = new Agent({ model, structuredOutputSchema: schema })

      await expect(agent.invoke('Test')).rejects.toThrow(/^Structured output failed validation: /)
    })

    it('throws MaxTokensError when maxTokens reached before structured output', async () => {
      const schema = z.object({ value: z.number() })

      const model = new MockMessageModel().addTurn(
        { type: 'textBlock', text: 'Partial...' },
        { stopReason: 'maxTokens' }
      )

      const agent = new Agent({ model, structuredOutputSchema: schema })

      await expect(agent.invoke('Test')).rejects.toThrow(MaxTokensError)
    })

    it('retries with validation feedback when structured output tool returns error', async () => {
      const schema = z.object({ name: z.string(), age: z.number() })

      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'strands_structured_output',
          toolUseId: 'tool-1',
          input: { name: 'John', age: 'invalid' },
        })
        .addTurn({
          type: 'toolUseBlock',
          name: 'strands_structured_output',
          toolUseId: 'tool-2',
          input: { name: 'John', age: 30 },
        })
        .addTurn({ type: 'textBlock', text: 'Done' })

      const agent = new Agent({ model, structuredOutputSchema: schema, contextManager: 'auto' })

      const result = await agent.invoke('Test')

      expect(result.structuredOutput).toEqual({ name: 'John', age: 30 })
      expect(model.callCount).toBe(2)
      expect(agent.messages[2]?.content).toEqual([
        expect.objectContaining({ type: 'toolResultBlock', toolUseId: 'tool-1', status: 'error' }),
      ])
    })

    it('works without structured output schema', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })

      const agent = new Agent({ model })

      const result = await agent.invoke('Test')

      expect(result.structuredOutput).toBeUndefined()
    })

    it('cleans up structured output tool after invocation', async () => {
      const schema = z.object({ value: z.number() })

      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'strands_structured_output', toolUseId: 'tool-1', input: { value: 42 } })
        .addTurn({ type: 'textBlock', text: 'Done' })

      const agent = new Agent({ model, structuredOutputSchema: schema })

      await agent.invoke('Test')

      const toolNames = agent.tools.map((t) => t.name)
      expect(toolNames).not.toContain('strands_structured_output')
    })

    it('cleans up structured output tool even when error occurs', async () => {
      const schema = z.object({ value: z.number() })

      const model = new MockMessageModel().addTurn(
        { type: 'textBlock', text: 'Partial...' },
        { stopReason: 'maxTokens' }
      )

      const agent = new Agent({ model, structuredOutputSchema: schema })

      await expect(agent.invoke('Test')).rejects.toThrow()

      const toolNames = agent.tools.map((t) => t.name)
      expect(toolNames).not.toContain('strands_structured_output')
    })

    it('validates nested objects in structured output', async () => {
      const schema = z.object({
        user: z.object({
          name: z.string(),
          age: z.number(),
        }),
      })

      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'strands_structured_output',
          toolUseId: 'tool-1',
          input: { user: { name: 'Alice', age: 25 } },
        })
        .addTurn({ type: 'textBlock', text: 'Done' })

      const agent = new Agent({ model, structuredOutputSchema: schema })

      const result = await agent.invoke('Test')

      expect(result.structuredOutput).toEqual({ user: { name: 'Alice', age: 25 } })
    })

    it('validates arrays in structured output', async () => {
      const schema = z.object({
        items: z.array(z.string()),
      })

      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'strands_structured_output',
          toolUseId: 'tool-1',
          input: { items: ['a', 'b', 'c'] },
        })
        .addTurn({ type: 'textBlock', text: 'Done' })

      const agent = new Agent({ model, structuredOutputSchema: schema })

      const result = await agent.invoke('Test')

      expect(result.structuredOutput).toEqual({ items: ['a', 'b', 'c'] })
    })

    it('uses per-invocation override schema and restores constructor schema on next call', async () => {
      const constructorSchema = z.object({ name: z.string() })
      const overrideSchema = z.object({ value: z.number() })

      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'strands_structured_output',
          toolUseId: 'tool-1',
          input: { value: 99 },
        })
        .addTurn({ type: 'textBlock', text: 'Done' })
        .addTurn({
          type: 'toolUseBlock',
          name: 'strands_structured_output',
          toolUseId: 'tool-2',
          input: { name: 'Bob' },
        })
        .addTurn({ type: 'textBlock', text: 'Done' })

      const agent = new Agent({ model, structuredOutputSchema: constructorSchema })

      const first = await agent.invoke('First', { structuredOutputSchema: overrideSchema })
      expect(first.structuredOutput).toEqual({ value: 99 })

      const second = await agent.invoke('Second')
      expect(second.structuredOutput).toEqual({ name: 'Bob' })
    })

    it('honors AfterToolsEvent.endTurn over structured output', async () => {
      const schema = z.object({ name: z.string() })

      const model = new MockMessageModel()
        .addTurn({
          type: 'toolUseBlock',
          name: 'strands_structured_output',
          toolUseId: 'tool-1',
          input: { name: longAnswer },
        })
        .addTurn({ type: 'textBlock', text: 'Done' })

      const agent = new Agent({ model, structuredOutputSchema: schema, contextManager: 'auto' })
      agent.addHook(AfterToolsEvent, (event: AfterToolsEvent) => {
        event.endTurn = true
      })

      const result = await agent.invoke('Test')

      expect(result.stopReason).toBe('endTurn')
      expect(result.structuredOutput).toBeUndefined()
      expect(model.callCount).toBe(1)
    })
  })
})

describe('Agent._redactLastUserMessage', () => {
  const redactMessage = '[REDACTED]'

  it('redacts last user message with only text blocks', async () => {
    const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Response' })
    const agent = new Agent({ model })

    // Add a user message
    agent['messages'].push(
      new Message({
        role: 'user',
        content: [new TextBlock('sensitive content')],
      })
    )

    await agent['_redactLastUserMessage'](redactMessage)

    const lastMessage = agent['messages'][agent['messages'].length - 1]!
    expect(lastMessage.role).toBe('user')
    expect(lastMessage.content).toHaveLength(1)
    expect(lastMessage.content[0]!.type).toBe('textBlock')
    expect((lastMessage.content[0] as TextBlock).text).toBe(redactMessage)
  })

  it('preserves the durable tracking id when redacting', async () => {
    // Redaction rebuilds the message as a new Message that stays in history, so its tracking id
    // must survive.
    const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Response' })
    const agent = new Agent({ model })

    agent['messages'].push(
      new Message({
        role: 'user',
        content: [new TextBlock('sensitive content')],
        trackingId: 'durable-1',
      })
    )

    await agent['_redactLastUserMessage'](redactMessage)

    expect(agent['messages'][agent['messages'].length - 1]!.trackingId).toBe('durable-1')
  })

  it('preserves tool result blocks with redacted content', async () => {
    const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Response' })
    const agent = new Agent({ model })

    // Add a user message with tool result and text blocks
    agent['messages'].push(
      new Message({
        role: 'user',
        content: [
          new TextBlock('some text'),
          new ToolResultBlock({
            toolUseId: 'tool-1',
            status: 'success',
            content: [new TextBlock('tool result content')],
          }),
          new TextBlock('more text'),
          new ToolResultBlock({
            toolUseId: 'tool-2',
            status: 'error',
            content: [new TextBlock('error content')],
          }),
        ],
      })
    )

    await agent['_redactLastUserMessage'](redactMessage)

    const lastMessage = agent['messages'][agent['messages'].length - 1]!
    expect(lastMessage.role).toBe('user')
    expect(lastMessage.content).toHaveLength(2)

    // Only tool result blocks should remain
    expect(lastMessage.content[0]!.type).toBe('toolResultBlock')
    expect(lastMessage.content[1]!.type).toBe('toolResultBlock')

    // Tool result blocks should have redacted content but preserve structure
    const toolResult1 = lastMessage.content[0] as ToolResultBlock
    expect(toolResult1.toolUseId).toBe('tool-1')
    expect(toolResult1.status).toBe('success')
    expect(toolResult1.content).toHaveLength(1)
    expect((toolResult1.content[0] as TextBlock).text).toBe(redactMessage)

    const toolResult2 = lastMessage.content[1] as ToolResultBlock
    expect(toolResult2.toolUseId).toBe('tool-2')
    expect(toolResult2.status).toBe('error')
    expect(toolResult2.content).toHaveLength(1)
    expect((toolResult2.content[0] as TextBlock).text).toBe(redactMessage)
  })

  it('does not redact when there is no user message', async () => {
    using warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Response' })
    const agent = new Agent({ model })
    const assistantMessage = new Message({
      role: 'assistant',
      content: [new TextBlock('assistant response')],
    })
    agent['messages'].push(assistantMessage)

    await agent['_redactLastUserMessage'](redactMessage)

    expect(agent.messages).toEqual([assistantMessage])
    expect(warnSpy).toHaveBeenCalledWith('received input redaction but no user message found | redaction skipped')
  })

  it('redacts the user message when a hook appends an assistant message after it', async () => {
    const model = new TestModelProvider(async function* () {
      yield { type: 'modelMessageStartEvent', role: 'assistant' }
      yield { type: 'modelContentBlockStartEvent' }
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'INPUT BLOCKED!' } }
      yield { type: 'modelContentBlockStopEvent' }
      yield { type: 'modelMessageStopEvent', stopReason: 'guardrailIntervened' }
      yield { type: 'modelRedactionEvent', inputRedaction: { replaceContent: redactMessage } }
    })
    const agent = new Agent({ model, printer: false })
    const contextMessage = new Message({
      role: 'assistant',
      content: [new TextBlock('<user_context>likes cats</user_context>')],
    })
    agent.addHook(MessageAddedEvent, (event) => {
      if (event.message.role === 'user') {
        agent.messages.push(contextMessage)
      }
    })

    await agent.invoke('Tell me something bad')

    expect(agent.messages).toEqual([
      new Message({ role: 'user', content: [new TextBlock(redactMessage)], trackingId: anyTrackingId }),
      contextMessage,
      new Message({ role: 'assistant', content: [new TextBlock('INPUT BLOCKED!')], trackingId: anyTrackingId }),
    ])
  })

  it('handles empty messages array gracefully', async () => {
    using warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Response' })
    const agent = new Agent({ model })

    await expect(agent['_redactLastUserMessage'](redactMessage)).resolves.toBeUndefined()
    expect(agent['messages']).toHaveLength(0)
    expect(warnSpy).toHaveBeenCalledWith('received input redaction but no user message found | redaction skipped')
  })
})

describe('_estimateInputTokens', () => {
  function captureProjectedTokens(agent: Agent): Promise<number | undefined> {
    return new Promise((resolve) => {
      agent.addHook(BeforeModelCallEvent, (event) => {
        resolve(event.projectedInputTokens)
      })
    })
  }

  it('uses full estimation on cold start (no prior usage metadata)', async () => {
    const model = new MockMessageModel()
    model.addTurn({ type: 'textBlock', text: 'Hello' })
    const countTokensSpy = vi.spyOn(model, 'countTokens')
    countTokensSpy.mockResolvedValue(42)

    const agent = new Agent({ model, printer: false })
    const tokenPromise = captureProjectedTokens(agent)
    await agent.invoke('Hi')

    expect(await tokenPromise).toBe(42)
    expect(countTokensSpy).toHaveBeenCalledWith(expect.any(Array), expect.any(Object))
  })

  it('uses known baseline when no new messages after last assistant', async () => {
    const model = new MockMessageModel()
    model.addTurn({ type: 'textBlock', text: 'Hello' })

    const agent = new Agent({
      model,
      printer: false,
      messages: [
        new Message({ role: 'user', content: [new TextBlock('Hi')] }),
        new Message({
          role: 'assistant',
          content: [new TextBlock('Hello')],
          metadata: { usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } },
        }),
      ],
    })

    // Invoke with no args — no new user message appended, so the last assistant
    // message is still the final message and newMessages.length === 0
    const tokenPromise = captureProjectedTokens(agent)
    await agent.invoke([])

    // baseline = inputTokens(100) + outputTokens(20) = 120
    expect(await tokenPromise).toBe(120)
  })

  // Regression for #3546: on a disjoint provider (Bedrock/Anthropic) the cache read adds to inputTokens
  // and must be counted in the baseline, or a large cached prompt reads as a handful of tokens and
  // proactive compaction never fires.
  it('counts disjoint-provider cache reads in the known baseline', async () => {
    const model = new MockMessageModel()
    model.addTurn({ type: 'textBlock', text: 'Hello' })

    const agent = new Agent({
      model,
      printer: false,
      messages: [
        new Message({ role: 'user', content: [new TextBlock('Hi')] }),
        new Message({
          role: 'assistant',
          content: [new TextBlock('Hello')],
          metadata: {
            usage: { inputTokens: 10, outputTokens: 4, totalTokens: 5862, cacheReadInputTokens: 5848 },
          },
        }),
      ],
    })

    const tokenPromise = captureProjectedTokens(agent)
    await agent.invoke([])

    // baseline = total prompt (10 + 5848 cache read) + outputTokens(4) = 5862, not 14
    expect(await tokenPromise).toBe(5862)
  })

  it('returns undefined projectedInputTokens when estimation fails', async () => {
    const model = new MockMessageModel()
    model.addTurn({ type: 'textBlock', text: 'Hello' })
    vi.spyOn(model, 'countTokens').mockRejectedValue(new Error('API unavailable'))

    const agent = new Agent({ model, printer: false })
    const tokenPromise = captureProjectedTokens(agent)
    await agent.invoke('Hi')

    expect(await tokenPromise).toBeUndefined()
  })

  it('estimates delta for new messages after last assistant', async () => {
    const model = new MockMessageModel()
    model
      .addTurn([{ type: 'toolUseBlock', name: 'test', toolUseId: 'id-1', input: {} }], {
        usage: { inputTokens: 100, outputTokens: 30, totalTokens: 130 },
      })
      .addTurn({ type: 'textBlock', text: 'Done' })
    const countTokensSpy = vi.spyOn(model, 'countTokens')
    countTokensSpy.mockResolvedValue(50)

    const tool = createMockTool(
      'test',
      () =>
        new ToolResultBlock({
          toolUseId: 'id-1',
          status: 'success' as const,
          content: [new TextBlock('result')],
        })
    )
    const agent = new Agent({ model, tools: [tool], printer: false })

    // Capture the second BeforeModelCallEvent (after tool execution)
    let callCount = 0
    const tokenPromise = new Promise<number | undefined>((resolve) => {
      agent.addHook(BeforeModelCallEvent, (event) => {
        callCount++
        if (callCount === 2) resolve(event.projectedInputTokens)
      })
    })

    await agent.invoke('Use the tool')

    // baseline (100+30) + estimated delta (50) = 180
    expect(await tokenPromise).toBe(180)
    expect(countTokensSpy).toHaveBeenCalled()
  })

  it('uses baseline from prior invocation on second invoke', async () => {
    const model = new MockMessageModel()
    model
      .addTurn(
        { type: 'textBlock', text: 'First response' },
        { usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 } }
      )
      .addTurn({ type: 'textBlock', text: 'Second response' })
    const countTokensSpy = vi.spyOn(model, 'countTokens')
    countTokensSpy.mockResolvedValue(15)

    const agent = new Agent({ model, printer: false })
    await agent.invoke('First question')

    // Second invocation — the user message "Second question" is appended after
    // the assistant message with usage metadata, so it hits the baseline + delta path
    const tokenPromise = captureProjectedTokens(agent)
    await agent.invoke('Second question')

    // baseline (200+50) + estimated delta for new user message (15) = 265
    expect(await tokenPromise).toBe(265)
  })
})

describe('injected blocks', () => {
  it('sends an injected block to the model as text and keeps it in agent.messages', async () => {
    const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
    const streamSpy = vi.spyOn(model, 'stream')
    const agent = new Agent({ model, printer: false })

    await agent.invoke([
      new TextBlock('Refactor the tokenizer.'),
      new InjectedBlock({ text: 'reminder', source: 'test' }),
    ])

    const sentMessages = streamSpy.mock.calls[0]![0]
    expect(sentMessages[0]!.content).toEqual([new TextBlock('Refactor the tokenizer.'), new TextBlock('\n\nreminder')])
    expect(agent.messages[0]!.content).toEqual([
      new TextBlock('Refactor the tokenizer.'),
      new InjectedBlock({ text: 'reminder', source: 'test' }),
    ])
  })
})

describe('normalizeToolUseNames', () => {
  it('replaces invalid tool-use names with INVALID_TOOL_NAME before calling model', async () => {
    const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
    const streamSpy = vi.spyOn(model, 'stream')

    const agent = new Agent({
      model,
      printer: false,
      messages: [
        new Message({ role: 'user', content: [new TextBlock('do thing')] }),
        new Message({
          role: 'assistant',
          content: [new ToolUseBlock({ name: 'bad name!', toolUseId: 'tu-1', input: {} })],
        }),
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tu-1',
              status: 'success',
              content: [new TextBlock('result')],
            }),
          ],
        }),
      ],
    })

    await agent.invoke('continue')

    const sentMessages = streamSpy.mock.calls[0]?.[0] as Message[]
    const sentToolUse = sentMessages
      .find((m) => m.role === 'assistant')!
      .content.find((b) => b.type === 'toolUseBlock') as ToolUseBlock
    expect(sentToolUse).toStrictEqual(new ToolUseBlock({ name: 'INVALID_TOOL_NAME', toolUseId: 'tu-1', input: {} }))

    // Agent's stored history is not mutated.
    const storedToolUse = agent.messages
      .find((m) => m.role === 'assistant')!
      .content.find((b) => b.type === 'toolUseBlock') as ToolUseBlock
    expect(storedToolUse).toStrictEqual(new ToolUseBlock({ name: 'bad name!', toolUseId: 'tu-1', input: {} }))
  })

  it('preserves reasoningSignature on replaced tool-use blocks', async () => {
    const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
    const streamSpy = vi.spyOn(model, 'stream')

    const agent = new Agent({
      model,
      printer: false,
      messages: [
        new Message({ role: 'user', content: [new TextBlock('do thing')] }),
        new Message({
          role: 'assistant',
          content: [new ToolUseBlock({ name: 'bad!', toolUseId: 'tu-1', input: {}, reasoningSignature: 'sig-abc' })],
        }),
        new Message({
          role: 'user',
          content: [new ToolResultBlock({ toolUseId: 'tu-1', status: 'success', content: [new TextBlock('ok')] })],
        }),
      ],
    })

    await agent.invoke('continue')

    const sentMessages = streamSpy.mock.calls[0]?.[0] as Message[]
    const sentToolUse = sentMessages
      .find((m) => m.role === 'assistant')!
      .content.find((b) => b.type === 'toolUseBlock') as ToolUseBlock
    expect(sentToolUse).toStrictEqual(
      new ToolUseBlock({
        name: 'INVALID_TOOL_NAME',
        toolUseId: 'tu-1',
        input: {},
        reasoningSignature: 'sig-abc',
      })
    )
  })

  it('leaves valid names untouched', async () => {
    const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
    const streamSpy = vi.spyOn(model, 'stream')

    const agent = new Agent({
      model,
      printer: false,
      messages: [
        new Message({ role: 'user', content: [new TextBlock('do thing')] }),
        new Message({
          role: 'assistant',
          content: [new ToolUseBlock({ name: 'good_tool-1', toolUseId: 'tu-1', input: {} })],
        }),
        new Message({
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'tu-1',
              status: 'success',
              content: [new TextBlock('result')],
            }),
          ],
        }),
      ],
    })

    await agent.invoke('continue')

    const sentMessages = streamSpy.mock.calls[0]?.[0] as Message[]
    const sentToolUse = sentMessages
      .find((m) => m.role === 'assistant')!
      .content.find((b) => b.type === 'toolUseBlock') as ToolUseBlock
    expect(sentToolUse).toStrictEqual(new ToolUseBlock({ name: 'good_tool-1', toolUseId: 'tu-1', input: {} }))
  })

  // Guards against https://github.com/strands-agents/harness-sdk/issues/5763: an empty assistant turn
  // must not leave two user turns in a row once providers drop the empty message.
  describe('when history contains an empty assistant message', () => {
    it('sends it to the model as a blank text placeholder without changing stored history', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
      const streamSpy = vi.spyOn(model, 'stream')

      const agent = new Agent({
        model,
        printer: false,
        messages: [
          new Message({ role: 'user', content: [new TextBlock('Say hi')] }),
          new Message({ role: 'assistant', content: [] }),
        ],
      })

      await agent.invoke('continue')

      const sentMessages = streamSpy.mock.calls[0]?.[0] as Message[]
      expect(sentMessages.map((message) => ({ role: message.role, content: message.content }))).toStrictEqual([
        { role: 'user', content: [new TextBlock('Say hi')] },
        { role: 'assistant', content: [new TextBlock('[blank text]')] },
        { role: 'user', content: [new TextBlock('continue')] },
      ])
      expect(agent.messages[1]?.content).toStrictEqual([])
    })
  })

  describe('when the model stops on a refusal', () => {
    const placeholder = (stopReason: string): string =>
      `[This response was stopped by a safety filter (stop reason: ${stopReason}). Its partial output was removed from the conversation.]`

    it.each(['contentFiltered', 'refusal'] as const)(
      'should keep the partial %s output out of history and the next request',
      async (stopReason) => {
        const partial = new ReasoningBlock({ text: 'partial thought', signature: 'sig' })
        const model = new MockMessageModel()
          .addTurn([partial, new TextBlock('half an ans')], { stopReason })
          .addTurn(new TextBlock('ok'))
        const streamSpy = vi.spyOn(model, 'stream')
        const agent = new Agent({ model, printer: false })

        const first = await agent.invoke('first')
        await agent.invoke('second')

        const sentContent = (streamSpy.mock.calls[1]?.[0] as Message[]).flatMap((message) => message.content)
        expect({
          stopReason: first.stopReason,
          lastMessage: first.lastMessage.content,
          stored: agent.messages[1]?.content,
          sameTurnId: agent.messages[1]?.trackingId === first.lastMessage.trackingId,
          sentPlaceholder: sentContent.some(
            (block) => block.type === 'textBlock' && block.text === placeholder(stopReason)
          ),
          sentPartial: sentContent.some((block) => block === partial || JSON.stringify(block).includes('half an ans')),
        }).toStrictEqual({
          stopReason,
          lastMessage: [partial, new TextBlock('half an ans')],
          stored: [new TextBlock(placeholder(stopReason))],
          sameTurnId: true,
          sentPlaceholder: true,
          sentPartial: false,
        })
      }
    )
  })

  describe('MCP toolsChanged integration', () => {
    const createMcpClient = (): McpClient =>
      new McpClient({ transport: { start: vi.fn(), send: vi.fn(), close: vi.fn() } as never })
    const createMcpTool = (client: McpClient, name: string): McpTool =>
      new McpTool({ name, description: name, inputSchema: {}, client })
    const textModel = (): MockMessageModel => new MockMessageModel().addTurn({ type: 'textBlock', text: 'done' })

    it('applies a refresh at once while the agent is idle', async () => {
      const mcpClient = new McpClient({
        transport: { start: vi.fn(), send: vi.fn(), close: vi.fn() } as never,
      })

      const initialTools = [
        new McpTool({ name: 'tool_a', description: 'A', inputSchema: {}, client: mcpClient }),
        new McpTool({ name: 'tool_b', description: 'B', inputSchema: {}, client: mcpClient }),
      ]
      vi.spyOn(mcpClient, 'listTools').mockResolvedValue(initialTools)

      let capturedCallback: ((oldTools: string[], newTools: McpTool[]) => void) | undefined
      const setterSpy = vi
        .spyOn(McpClient.prototype, 'addToolsChangedListener')
        .mockImplementation((_consumerId, cb) => {
          capturedCallback = cb
        })

      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'done' })
      const agent = new Agent({ model, tools: [mcpClient] })
      await agent.initialize()

      expect(agent.tools.map((t) => t.name)).toEqual(['tool_a', 'tool_b'])
      expect(capturedCallback).toBeDefined()

      const newTools = [
        new McpTool({ name: 'tool_b', description: 'B-updated', inputSchema: {}, client: mcpClient }),
        new McpTool({ name: 'tool_c', description: 'C', inputSchema: {}, client: mcpClient }),
      ]

      capturedCallback!(['tool_a', 'tool_b'], newTools)
      expect(agent.tools.map((t) => t.name)).toEqual(['tool_b', 'tool_c'])

      const streamOptions: (StreamOptions | undefined)[] = []
      const originalStream = model.stream.bind(model)
      vi.spyOn(model, 'stream').mockImplementation((messages, options) => {
        streamOptions.push(options)
        return originalStream(messages, options)
      })
      await agent.invoke('go')

      expect(streamOptions[0]?.toolSpecs?.map((spec) => spec.name)).toEqual(['tool_b', 'tool_c'])
      expect(agent.tools.map((t) => t.name)).toEqual(['tool_b', 'tool_c'])
      expect(agent.tools.find((t) => t.name === 'tool_b')!.description).toBe('B-updated')

      setterSpy.mockRestore()
    })

    it('keeps the tool list a running tool batch started with', async () => {
      const mcpClient = createMcpClient()
      const mcpTool = createMcpTool(mcpClient, 'mcp_tool')
      vi.spyOn(mcpClient, 'listTools').mockResolvedValue([mcpTool])
      const callTool = vi.spyOn(mcpClient, 'callTool').mockResolvedValue({ content: [{ type: 'text', text: 'ran' }] })
      let refresh!: (oldTools: string[], newTools: McpTool[]) => void
      using _setterSpy = vi
        .spyOn(McpClient.prototype, 'addToolsChangedListener')
        .mockImplementation((_consumerId, cb) => {
          refresh = cb
        })
      const dropMcpTool = createMockTool('drop_mcp_tool', () => {
        refresh(['mcp_tool'], [])
        return new ToolResultBlock({ toolUseId: 'drop', status: 'success', content: [] })
      })
      const model = new MockMessageModel()
        .addTurn([
          { type: 'toolUseBlock', name: 'drop_mcp_tool', toolUseId: 'drop', input: {} },
          { type: 'toolUseBlock', name: 'mcp_tool', toolUseId: 'mcp', input: {} },
        ])
        .addTurn({ type: 'textBlock', text: 'done' })
      const streamOptions: (StreamOptions | undefined)[] = []
      const originalStream = model.stream.bind(model)
      vi.spyOn(model, 'stream').mockImplementation((messages, options) => {
        streamOptions.push(options)
        return originalStream(messages, options)
      })
      const agent = new Agent({ model, tools: [dropMcpTool, mcpClient], toolExecutor: 'sequential', printer: false })

      await agent.invoke('go')

      expect(callTool).toHaveBeenCalledTimes(1)
      expect(streamOptions.map((options) => options?.toolSpecs?.map((spec) => spec.name))).toEqual([
        ['drop_mcp_tool', 'mcp_tool'],
        ['drop_mcp_tool'],
      ])
    })

    it('keeps a pending refresh out of a model turn while another invocation starts and finishes', async () => {
      const client = createMcpClient()
      const oldTool = createMcpTool(client, 'old_tool')
      const newTool = createMcpTool(client, 'new_tool')
      vi.spyOn(client, 'listTools').mockResolvedValue([oldTool])
      const listener = vi.spyOn(client, 'addToolsChangedListener')
      const agent = new Agent({ model: textModel(), tools: [client], concurrentInvocationMode: 'unsafeReentrant' })

      for await (const event of agent.stream('First')) {
        if (!(event instanceof BeforeModelCallEvent)) continue
        const [, refresh] = listener.mock.calls[0]!
        refresh(['old_tool'], [newTool])
        await agent.invoke('Second')
        expect(agent.tools).toEqual([oldTool])
        break
      }
      expect(agent.tools).toEqual([newTool])
    })

    it('sends the tool list the BeforeModelCallEvent hooks saw', async () => {
      const mcpClient = createMcpClient()
      vi.spyOn(mcpClient, 'listTools').mockResolvedValue([createMcpTool(mcpClient, 'old_tool')])
      let refresh!: (oldTools: string[], newTools: McpTool[]) => void
      using _setterSpy = vi
        .spyOn(McpClient.prototype, 'addToolsChangedListener')
        .mockImplementation((_consumerId, cb) => {
          refresh = cb
        })
      const model = textModel()
      const streamOptions: (StreamOptions | undefined)[] = []
      const originalStream = model.stream.bind(model)
      vi.spyOn(model, 'stream').mockImplementation((messages, options) => {
        streamOptions.push(options)
        return originalStream(messages, options)
      })
      const agent = new Agent({ model, tools: [mcpClient], printer: false })
      const hookToolNames: string[][] = []
      agent.addHook(BeforeModelCallEvent, () => {
        hookToolNames.push(agent.tools.map((tool) => tool.name))
        if (hookToolNames.length === 1) refresh(['old_tool'], [createMcpTool(mcpClient, 'new_tool')])
      })

      await agent.invoke('go')
      const idleToolNames = agent.tools.map((tool) => tool.name)
      await agent.invoke('go')

      expect({
        idle: idleToolNames,
        hooks: hookToolNames,
        sent: streamOptions.map((options) => options?.toolSpecs?.map((spec) => spec.name)),
      }).toEqual({ idle: ['new_tool'], hooks: [['old_tool'], ['new_tool']], sent: [['old_tool'], ['new_tool']] })
    })

    it('registers clients in configured order when listTools resolves out of order', async () => {
      const clientA = createMcpClient()
      const clientB = createMcpClient()
      const toolA = createMcpTool(clientA, 'a_tool')
      const toolB = createMcpTool(clientB, 'b_tool')
      let resolveA!: (tools: McpTool[]) => void
      let resolveB!: (tools: McpTool[]) => void
      vi.spyOn(clientA, 'listTools').mockReturnValue(
        new Promise((resolve) => {
          resolveA = resolve
        })
      )
      vi.spyOn(clientB, 'listTools').mockReturnValue(
        new Promise((resolve) => {
          resolveB = resolve
        })
      )
      const agent = new Agent({ model: new MockMessageModel(), tools: [clientA, clientB], printer: false })

      const initialization = agent.initialize()
      resolveB([toolB])
      await Promise.resolve()
      resolveA([toolA])
      await initialization

      expect(agent.tools.map((tool) => tool.name)).toEqual(['a_tool', 'b_tool'])
    })

    it('keeps a refresh that arrives while another client is still listing tools', async () => {
      const clientA = createMcpClient()
      const clientB = createMcpClient()
      const initialA = createMcpTool(clientA, 'a_old')
      const refreshedA = createMcpTool(clientA, 'a_new')
      const toolB = createMcpTool(clientB, 'b_tool')
      let resolveA!: (tools: McpTool[]) => void
      let resolveB!: (tools: McpTool[]) => void
      vi.spyOn(clientA, 'listTools').mockReturnValue(
        new Promise((resolve) => {
          resolveA = resolve
        })
      )
      vi.spyOn(clientB, 'listTools').mockReturnValue(
        new Promise((resolve) => {
          resolveB = resolve
        })
      )
      const callbacks = new Map<McpClient, (oldTools: string[], newTools: McpTool[]) => void>()
      using _setterSpy = vi.spyOn(McpClient.prototype, 'addToolsChangedListener').mockImplementation(function (
        this: McpClient,
        _consumerId,
        callback
      ) {
        callbacks.set(this, callback)
      })
      const agent = new Agent({ model: new MockMessageModel(), tools: [clientA, clientB], printer: false })

      const initialization = agent.initialize()
      expect(callbacks.get(clientA)).toBeDefined()
      callbacks.get(clientA)!(['a_old'], [refreshedA])
      resolveA([initialA])
      resolveB([toolB])
      await initialization

      expect(agent.tools.map((tool) => tool.name)).toEqual(['a_new', 'b_tool'])
    })

    it('keeps refreshed tools in their client slot', async () => {
      const clientA = createMcpClient()
      const clientB = createMcpClient()
      vi.spyOn(clientA, 'listTools').mockResolvedValue([createMcpTool(clientA, 'a_tool')])
      vi.spyOn(clientB, 'listTools').mockResolvedValue([createMcpTool(clientB, 'b_tool')])
      const callbacks = new Map<McpClient, (oldTools: string[], newTools: McpTool[]) => void>()
      using _setterSpy = vi.spyOn(McpClient.prototype, 'addToolsChangedListener').mockImplementation(function (
        this: McpClient,
        _consumerId,
        callback
      ) {
        callbacks.set(this, callback)
      })
      const localTool = createMockTool(
        'local_tool',
        () => new ToolResultBlock({ toolUseId: 'local', status: 'success', content: [] })
      )
      const agent = new Agent({
        model: new MockMessageModel(),
        tools: [localTool, clientA, clientB],
        contextManager: 'auto',
        printer: false,
      })
      await agent.initialize()

      callbacks.get(clientA)!(['a_tool'], [createMcpTool(clientA, 'a_tool')])
      expect(agent.tools.map((tool) => tool.name)).toEqual(['local_tool', 'a_tool', 'b_tool', 'retrieve_context'])

      callbacks.get(clientA)!(['a_tool'], [createMcpTool(clientA, 'a_one'), createMcpTool(clientA, 'a_two')])
      expect(agent.tools.map((tool) => tool.name)).toEqual([
        'local_tool',
        'a_one',
        'a_two',
        'b_tool',
        'retrieve_context',
      ])
    })

    it("applies each client's latest pending refresh in configured order", async () => {
      const clientA = createMcpClient()
      const clientB = createMcpClient()
      vi.spyOn(clientA, 'listTools').mockResolvedValue([createMcpTool(clientA, 'a_tool')])
      vi.spyOn(clientB, 'listTools').mockResolvedValue([createMcpTool(clientB, 'b_tool')])
      const callbacks = new Map<McpClient, (oldTools: string[], newTools: McpTool[]) => void>()
      using _setterSpy = vi.spyOn(McpClient.prototype, 'addToolsChangedListener').mockImplementation(function (
        this: McpClient,
        _consumerId,
        callback
      ) {
        if (callback) callbacks.set(this, callback)
      })
      const localTool = createMockTool('local_tool', () => {
        callbacks.get(clientB)!(['b_tool'], [createMcpTool(clientB, 'b_one')])
        callbacks.get(clientA)!(['a_tool'], [createMcpTool(clientA, 'a_one')])
        callbacks.get(clientB)!(['b_tool'], [createMcpTool(clientB, 'b_two')])
        return new ToolResultBlock({ toolUseId: 'local', status: 'success', content: [] })
      })
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'local_tool', toolUseId: 'local', input: {} })
        .addTurn({ type: 'textBlock', text: 'done' })
      const streamOptions: (StreamOptions | undefined)[] = []
      const originalStream = model.stream.bind(model)
      vi.spyOn(model, 'stream').mockImplementation((messages, options) => {
        streamOptions.push(options)
        return originalStream(messages, options)
      })
      const agent = new Agent({ model, tools: [localTool, clientA, clientB], printer: false })

      await agent.invoke('go')

      expect(streamOptions.map((options) => options?.toolSpecs?.map((spec) => spec.name))).toEqual([
        ['local_tool', 'a_tool', 'b_tool'],
        ['local_tool', 'a_one', 'b_two'],
      ])
    })

    it('inserts tools from initially empty clients in configured order', async () => {
      const clientA = createMcpClient()
      const clientB = createMcpClient()
      vi.spyOn(clientA, 'listTools').mockResolvedValue([])
      vi.spyOn(clientB, 'listTools').mockResolvedValue([])
      const callbacks = new Map<McpClient, (oldTools: string[], newTools: McpTool[]) => void>()
      using _setterSpy = vi.spyOn(McpClient.prototype, 'addToolsChangedListener').mockImplementation(function (
        this: McpClient,
        _consumerId,
        callback
      ) {
        callbacks.set(this, callback)
      })
      const localTool = createMockTool(
        'local_tool',
        () => new ToolResultBlock({ toolUseId: 'local', status: 'success', content: [] })
      )
      const agent = new Agent({
        model: new MockMessageModel(),
        tools: [localTool, clientA, clientB],
        contextManager: 'auto',
        printer: false,
      })
      await agent.initialize()
      agent.toolRegistry.addOrReplace([
        createMockTool(
          'local_tool',
          () => new ToolResultBlock({ toolUseId: 'local-replacement', status: 'success', content: [] })
        ),
      ])

      callbacks.get(clientB)!([], [createMcpTool(clientB, 'b_tool')])
      expect(agent.tools.map((tool) => tool.name)).toEqual(['local_tool', 'b_tool', 'retrieve_context'])

      callbacks.get(clientA)!([], [createMcpTool(clientA, 'a_tool')])
      expect(agent.tools.map((tool) => tool.name)).toEqual(['local_tool', 'a_tool', 'b_tool', 'retrieve_context'])

      callbacks.get(clientA)!(['a_tool'], [])
      callbacks.get(clientA)!([], [createMcpTool(clientA, 'a_next')])
      expect(agent.tools.map((tool) => tool.name)).toEqual(['local_tool', 'a_next', 'b_tool', 'retrieve_context'])
    })

    describe('when a refreshed tool is invalid or taken', () => {
      /** An agent with one MCP tool, a user tool and the context manager's retrieval tool, plus its refresh callback. */
      async function setup(): Promise<{
        agent: Agent
        refresh: (oldTools: string[], newTools: McpTool[]) => void
        mcpTool: (name: string) => McpTool
        initial: McpTool
      }> {
        const mcpClient = new McpClient({ transport: { start: vi.fn(), send: vi.fn(), close: vi.fn() } as never })
        const mcpTool = (name: string): McpTool =>
          new McpTool({ name, description: `MCP ${name}`, inputSchema: {}, client: mcpClient })
        const initial = mcpTool('tool_a')
        vi.spyOn(mcpClient, 'listTools').mockResolvedValue([initial])
        let refresh: ((oldTools: string[], newTools: McpTool[]) => void) | undefined
        const setterSpy = vi
          .spyOn(McpClient.prototype, 'addToolsChangedListener')
          .mockImplementation((_consumerId, cb) => {
            refresh = cb
          })
        const agent = new Agent({
          model: new MockMessageModel(),
          tools: [
            mcpClient,
            createMockTool('shell', () => new ToolResultBlock({ toolUseId: 'shell', status: 'success', content: [] })),
          ],
          contextManager: 'auto',
          printer: false,
        })
        await agent.initialize()
        setterSpy.mockRestore()
        return { agent, refresh: refresh!, mcpTool, initial }
      }

      it.each(['retrieve_context', 'shell'])(
        'skips a refreshed tool that takes the name %s from another source and applies the rest',
        async (name) => {
          using warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
          const { agent, refresh, mcpTool } = await setup()
          const before = agent.toolRegistry.get(name)
          expect(before).toBeDefined()
          const [toolA, toolC] = [mcpTool('tool_a'), mcpTool('tool_c')]

          refresh(['tool_a'], [toolA, toolC, mcpTool(name)])

          expect(agent.toolRegistry.get(name)).toBe(before)
          expect(agent.toolRegistry.get('tool_a')).toBe(toolA)
          expect(agent.toolRegistry.get('tool_c')).toBe(toolC)
          expect(warnSpy).toHaveBeenCalledWith(
            `client=<strands-agents-ts-sdk>, tool_name=<${name}>, error=<Tool with name '${name}' already registered> | skipping refreshed mcp tool`
          )
        }
      )

      it('skips an invalid refreshed tool and removes the tools the server dropped', async () => {
        using _warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
        const { agent, refresh, mcpTool } = await setup()
        const toolC = mcpTool('tool_c')

        refresh(['tool_a'], [toolC, mcpTool('bad name!')])

        expect(agent.toolRegistry.get('tool_a')).toBeUndefined()
        expect(agent.toolRegistry.get('tool_c')).toBe(toolC)
        expect(agent.toolRegistry.get('bad name!')).toBeUndefined()
      })

      it('keeps the other source tool on the next refresh, though the client reports it as an old tool', async () => {
        using _warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
        const { agent, refresh, mcpTool } = await setup()
        const retrieval = agent.toolRegistry.get('retrieve_context')
        expect(retrieval).toBeDefined()
        refresh(['tool_a'], [mcpTool('tool_a'), mcpTool('retrieve_context')])

        refresh(['tool_a', 'retrieve_context'], [mcpTool('tool_d')])

        expect(agent.toolRegistry.get('retrieve_context')).toBe(retrieval)
        expect(agent.toolRegistry.get('tool_a')).toBeUndefined()
        expect(agent.toolRegistry.get('tool_d')?.description).toBe('MCP tool_d')
      })
    })

    describe('client ownership', () => {
      beforeEach(() => {
        vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined)
        vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined)
        vi.spyOn(Client.prototype, 'listTools').mockResolvedValue({ tools: [] })
      })

      afterEach(() => {
        vi.restoreAllMocks()
      })

      type TestTransport = {
        start: ReturnType<typeof vi.fn>
        send: ReturnType<typeof vi.fn>
        close: ReturnType<typeof vi.fn>
      }
      const createTransport = (): TestTransport => {
        let started = false
        return {
          start: vi.fn(async () => {
            if (started) throw new Error('transport already started!')
            started = true
          }),
          send: vi.fn(),
          close: vi.fn(),
        }
      }
      const createAgent = (client: McpClient): Agent => new Agent({ model: new MockMessageModel(), tools: [client] })
      const createFactoryClient = (continueOnError = false): { client: McpClient; transports: TestTransport[] } => {
        const transports: TestTransport[] = []
        const client = new McpClient({
          transport: () => {
            const transport = createTransport()
            transports.push(transport)
            return transport as never
          },
          continueOnError,
        })
        return { client, transports }
      }

      beforeEach(() => {
        vi.mocked(Client.prototype.connect).mockImplementation(async (transport) => {
          await transport.start()
        })
        vi.mocked(Client.prototype.listTools).mockResolvedValue({
          tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object' } }],
        })
      })

      const refreshTools = (client: McpClient): Promise<void> =>
        (client as unknown as { _handleToolsChanged(): Promise<void> })._handleToolsChanged()
      const serverTools = (...names: string[]): void => {
        vi.mocked(Client.prototype.listTools).mockResolvedValue({
          tools: names.map((name) => ({ name, description: name, inputSchema: { type: 'object' as const } })),
        })
      }
      const toolNames = (agent: Agent): string[] => agent.tools.map((tool) => tool.name)

      it('refreshes every agent sharing a client and stops refreshing one that shut down', async () => {
        const { client } = createFactoryClient()
        const parent = createAgent(client)
        const child = createAgent(client)
        await parent.initialize()
        await child.initialize()

        serverTools('second')
        await refreshTools(client)
        expect(toolNames(parent)).toEqual(['second'])
        expect(toolNames(child)).toEqual(['second'])

        await child.shutdown()
        serverTools('third')
        await refreshTools(client)
        expect(toolNames(parent)).toEqual(['third'])
        expect(toolNames(child)).toEqual(['second'])
        await parent.shutdown()
      })

      it('closes a connection its tool call reopened after the owner disconnected', async () => {
        vi.spyOn(Client.prototype, 'callTool').mockResolvedValue({ content: [] })
        const { client, transports } = createFactoryClient()
        const agent = createAgent(client)
        await agent.initialize()
        await client.disconnect()

        await client.callTool(agent.tools[0] as McpTool, {})
        expect(transports).toHaveLength(2)
        await agent.shutdown()

        expect(client.connectionState).toBe('disconnected')
        expect(transports[1]!.close).toHaveBeenCalledTimes(1)
      })

      it('leaves a connection the user opened after a failed tool-call reconnect', async () => {
        const { client } = createFactoryClient()
        const agent = createAgent(client)
        await agent.initialize()
        await client.disconnect()
        vi.mocked(Client.prototype.connect).mockRejectedValueOnce(new Error('connection refused'))

        await expect(client.callTool(agent.tools[0] as McpTool, {})).rejects.toThrow('connection refused')
        await client.connect(true)
        await agent.shutdown()

        expect(client.connectionState).toBe('connected')
      })

      it('leaves a connection the user opened after a failed tool load', async () => {
        const { client } = createFactoryClient()
        vi.mocked(Client.prototype.connect).mockRejectedValueOnce(new Error('connection refused'))
        const agent = createAgent(client)

        await expect(agent.initialize()).rejects.toThrow('connection refused')
        await client.connect(true)
        await agent.shutdown()

        expect(client.connectionState).toBe('connected')
      })

      describe('with a transport instance', () => {
        it('is not disconnected by an agent, so a second agent initializes with the same tools', async () => {
          const transport = createTransport()
          const client = new McpClient({ transport: transport as never })

          const first = createAgent(client)
          await first.initialize()
          await first.shutdown()
          expect(client.connectionState).toBe('connected')
          expect(transport.close).not.toHaveBeenCalled()

          const second = createAgent(client)
          await second.initialize()
          await second.shutdown()

          expect(second.toolRegistry.get('echo')).toBeDefined()
          expect(transport.close).not.toHaveBeenCalled()
          expect(Client.prototype.close).not.toHaveBeenCalled()
        })

        it('is not disconnected after a failed continueOnError connection', async () => {
          vi.mocked(Client.prototype.connect).mockRejectedValueOnce(new Error('connection refused'))
          using _warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
          const transport = createTransport()
          const client = new McpClient({ transport: transport as never, continueOnError: true })
          const agent = createAgent(client)
          await agent.initialize()
          expect(client.connectionState).toBe('failed')

          await agent.shutdown()

          expect(client.connectionState).toBe('failed')
          expect(transport.close).not.toHaveBeenCalled()
        })
      })

      describe('with a transport factory', () => {
        it('connects a client on initialize and closes its transport on shutdown', async () => {
          const { client, transports } = createFactoryClient()
          const agent = createAgent(client)

          await agent.initialize()
          expect(client.connectionState).toBe('connected')
          await agent.shutdown()

          expect(client.connectionState).toBe('disconnected')
          expect(transports).toHaveLength(1)
          expect(transports[0]!.close).toHaveBeenCalledTimes(1)
        })

        it('keeps a shared client connected until the last agent shuts down', async () => {
          const { client, transports } = createFactoryClient()
          const first = createAgent(client)
          const second = createAgent(client)
          await first.initialize()
          await second.initialize()

          await first.shutdown()
          expect(client.connectionState).toBe('connected')
          expect(transports[0]!.close).not.toHaveBeenCalled()

          await second.shutdown()
          expect(client.connectionState).toBe('disconnected')
          expect(transports[0]!.close).toHaveBeenCalledTimes(1)
        })

        it('builds one transport per connection and connects a later agent on a fresh one', async () => {
          const { client, transports } = createFactoryClient()
          const first = createAgent(client)
          await first.initialize()
          await first.shutdown()

          const second = createAgent(client)
          await second.initialize()

          expect(transports).toHaveLength(2)
          expect(transports[0]!.close).toHaveBeenCalledTimes(1)
          expect(transports[1]!.close).not.toHaveBeenCalled()
          expect(second.toolRegistry.get('echo')).toBeDefined()
          expect(client.connectionState).toBe('connected')
        })

        it('connects again for a later agent after a failed continueOnError connection', async () => {
          vi.mocked(Client.prototype.connect).mockRejectedValueOnce(new Error('connection refused'))
          using _warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
          const { client } = createFactoryClient(true)
          const first = createAgent(client)
          await first.initialize()
          expect(client.connectionState).toBe('failed')

          await first.shutdown()
          const second = createAgent(client)
          await second.initialize()

          expect(client.connectionState).toBe('connected')
          expect(Client.prototype.connect).toHaveBeenCalledTimes(2)
        })

        it('keeps the next agent connected while the previous agent shutdown is still closing', async () => {
          const { client, transports } = createFactoryClient()
          const first = createAgent(client)
          await first.initialize()
          let releaseClose!: () => void
          transports[0]!.close.mockReturnValue(
            new Promise<void>((resolve) => {
              releaseClose = resolve
            })
          )

          const second = createAgent(client)
          const settled = Promise.allSettled([first.shutdown(), second.initialize()])
          releaseClose()
          await settled

          expect(client.connectionState).toBe('connected')
          expect(second.toolRegistry.get('echo')).toBeDefined()
          expect(transports).toHaveLength(2)
          expect(transports[1]!.close).not.toHaveBeenCalled()
        })
      })

      it('does not disconnect a client the user connected', async () => {
        const { client, transports } = createFactoryClient()
        await client.connect()
        const agent = createAgent(client)

        await agent.initialize()
        await agent.shutdown()

        expect(client.connectionState).toBe('connected')
        expect(transports[0]!.close).not.toHaveBeenCalled()
      })

      it('does not disconnect a client whose user connect() is still in flight', async () => {
        const { client, transports } = createFactoryClient()
        const connecting = client.connect()
        const agent = createAgent(client)

        await agent.initialize()
        await agent.shutdown()
        await connecting

        expect(client.connectionState).toBe('connected')
        expect(transports[0]!.close).not.toHaveBeenCalled()
      })
    })
  })

  describe('limits', () => {
    const toolUseTurn = (
      toolUseId: string,
      usage: { inputTokens: number; outputTokens: number; totalTokens: number }
    ): Parameters<MockMessageModel['addTurn']> => [
      { type: 'toolUseBlock', name: 'loop', toolUseId, input: {} },
      { usage },
    ]

    const passthroughTool = (): ReturnType<typeof createMockTool> =>
      createMockTool(
        'loop',
        (context) =>
          new ToolResultBlock({
            toolUseId: context.toolUse.toolUseId,
            status: 'success' as const,
            content: [new TextBlock('ok')],
          })
      )

    describe('when limits.turns is reached', () => {
      it('runs the cycle to completion and bails at top of next iteration', async () => {
        const model = new MockMessageModel()
          .addTurn(...toolUseTurn('tool-1', { inputTokens: 10, outputTokens: 5, totalTokens: 15 }))
          .addTurn(...toolUseTurn('tool-2', { inputTokens: 20, outputTokens: 5, totalTokens: 25 }))

        const agent = new Agent({ model, tools: [passthroughTool()] })

        const result = await agent.invoke('go', { limits: { turns: 1 } })

        // Bail after tools — lastMessage is the user toolResult, so we don't
        // use expectAgentResult (which assumes role 'assistant').
        expect(result).toEqual(
          expect.objectContaining({
            type: 'agentResult',
            stopReason: 'limitTurns',
            lastMessage: expect.objectContaining({
              role: 'user',
              content: expect.arrayContaining([expect.any(ToolResultBlock)]),
            }),
            metrics: expectLoopMetrics({
              cycleCount: 1,
              toolNames: ['loop'],
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            }),
          })
        )
      })
    })

    describe('when limits is generous', () => {
      it('does not trip and the model ends naturally', async () => {
        const model = new MockMessageModel().addTurn(
          { type: 'textBlock', text: 'done' },
          { usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } }
        )
        const agent = new Agent({ model })

        const result = await agent.invoke('go', { limits: { turns: 5, outputTokens: 1000, totalTokens: 1000 } })

        expect(result).toEqual(
          expectAgentResult({
            stopReason: 'endTurn',
            messageText: 'done',
            cycleCount: 1,
            usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          })
        )
      })
    })

    describe('when limits.outputTokens is reached', () => {
      it('returns limitOutputTokens once cumulative outputTokens hits the limit', async () => {
        const model = new MockMessageModel()
          .addTurn(...toolUseTurn('tool-1', { inputTokens: 10, outputTokens: 60, totalTokens: 70 }))
          .addTurn(...toolUseTurn('tool-2', { inputTokens: 10, outputTokens: 60, totalTokens: 70 }))

        const agent = new Agent({ model, tools: [passthroughTool()] })

        const result = await agent.invoke('go', { limits: { outputTokens: 100 } })

        expect(result).toEqual(
          expect.objectContaining({
            type: 'agentResult',
            stopReason: 'limitOutputTokens',
            lastMessage: expect.objectContaining({
              role: 'user',
              content: expect.arrayContaining([expect.any(ToolResultBlock)]),
            }),
            metrics: expectLoopMetrics({
              cycleCount: 2,
              toolNames: ['loop'],
              usage: { inputTokens: 20, outputTokens: 120, totalTokens: 140 },
            }),
          })
        )
      })

      it('uses at-most (>=) semantics: stops when count exactly equals the limit', async () => {
        const model = new MockMessageModel()
          .addTurn(...toolUseTurn('tool-1', { inputTokens: 10, outputTokens: 100, totalTokens: 110 }))
          .addTurn(...toolUseTurn('tool-2', { inputTokens: 10, outputTokens: 100, totalTokens: 110 }))

        const agent = new Agent({ model, tools: [passthroughTool()] })

        const result = await agent.invoke('go', { limits: { outputTokens: 100 } })

        expect(result).toEqual(
          expect.objectContaining({
            type: 'agentResult',
            stopReason: 'limitOutputTokens',
            metrics: expectLoopMetrics({
              cycleCount: 1,
              toolNames: ['loop'],
              usage: { inputTokens: 10, outputTokens: 100, totalTokens: 110 },
            }),
          })
        )
      })
    })

    describe('when limits.totalTokens is reached', () => {
      it('returns limitTotalTokens once cumulative totalTokens hits the limit', async () => {
        const model = new MockMessageModel()
          .addTurn(...toolUseTurn('tool-1', { inputTokens: 200, outputTokens: 100, totalTokens: 300 }))
          .addTurn(...toolUseTurn('tool-2', { inputTokens: 200, outputTokens: 100, totalTokens: 300 }))

        const agent = new Agent({ model, tools: [passthroughTool()] })

        const result = await agent.invoke('go', { limits: { totalTokens: 500 } })

        expect(result).toEqual(
          expect.objectContaining({
            type: 'agentResult',
            stopReason: 'limitTotalTokens',
            lastMessage: expect.objectContaining({
              role: 'user',
              content: expect.arrayContaining([expect.any(ToolResultBlock)]),
            }),
            metrics: expectLoopMetrics({
              cycleCount: 2,
              toolNames: ['loop'],
              usage: { inputTokens: 400, outputTokens: 200, totalTokens: 600 },
            }),
          })
        )
      })
    })

    describe('when the model ends naturally on the same turn the limit would trip', () => {
      it('returns endTurn — the model answer wins', async () => {
        const model = new MockMessageModel().addTurn(
          { type: 'textBlock', text: 'final answer' },
          { usage: { inputTokens: 300, outputTokens: 300, totalTokens: 600 } }
        )
        const agent = new Agent({ model })

        const result = await agent.invoke('go', { limits: { totalTokens: 500 } })

        expect(result).toEqual(
          expectAgentResult({
            stopReason: 'endTurn',
            messageText: 'final answer',
            cycleCount: 1,
            usage: { inputTokens: 300, outputTokens: 300, totalTokens: 600 },
          })
        )
      })
    })

    describe('when multiple limits trip simultaneously', () => {
      const heavyUsage = { inputTokens: 100, outputTokens: 100, totalTokens: 200 }

      const buildAgent = (): Agent => {
        const model = new MockMessageModel()
          .addTurn(...toolUseTurn('tool-1', heavyUsage))
          .addTurn(...toolUseTurn('tool-2', heavyUsage))
        return new Agent({ model, tools: [passthroughTool()] })
      }

      it('prefers turns when all three trip', async () => {
        const result = await buildAgent().invoke('go', {
          limits: { turns: 1, totalTokens: 1, outputTokens: 1 },
        })

        expect(result).toEqual(
          expect.objectContaining({
            type: 'agentResult',
            stopReason: 'limitTurns',
            metrics: expectLoopMetrics({ cycleCount: 1, toolNames: ['loop'] }),
          })
        )
      })

      it('prefers totalTokens over outputTokens', async () => {
        const result = await buildAgent().invoke('go', { limits: { totalTokens: 1, outputTokens: 1 } })

        expect(result).toEqual(
          expect.objectContaining({
            type: 'agentResult',
            stopReason: 'limitTotalTokens',
            metrics: expectLoopMetrics({ cycleCount: 1, toolNames: ['loop'] }),
          })
        )
      })

      it('falls back to outputTokens when no higher-priority limit is set', async () => {
        const result = await buildAgent().invoke('go', { limits: { outputTokens: 1 } })

        expect(result).toEqual(
          expect.objectContaining({
            type: 'agentResult',
            stopReason: 'limitOutputTokens',
            metrics: expectLoopMetrics({ cycleCount: 1, toolNames: ['loop'] }),
          })
        )
      })
    })

    describe('when the same agent is reused across invocations', () => {
      it('scopes the limit to the current invocation, not lifetime', async () => {
        // Each turn uses 50 output tokens. With limits.outputTokens: 75, a single
        // invocation tolerates one turn but trips on the second. If the limit
        // were lifetime-scoped, the second `invoke()` would trip on its first
        // turn (75 cumulative across both calls).
        const model = new MockMessageModel()
          .addTurn(
            { type: 'textBlock', text: 'first' },
            { usage: { inputTokens: 10, outputTokens: 50, totalTokens: 60 } }
          )
          .addTurn(
            { type: 'textBlock', text: 'second' },
            { usage: { inputTokens: 10, outputTokens: 50, totalTokens: 60 } }
          )

        const agent = new Agent({ model })

        const r1 = await agent.invoke('go', { limits: { outputTokens: 75 } })
        expect(r1.stopReason).toBe('endTurn')
        expect(r1.metrics?.latestAgentInvocation?.cycles.length).toBe(1)

        const r2 = await agent.invoke('go again', { limits: { outputTokens: 75 } })
        expect(r2.stopReason).toBe('endTurn')
        expect(r2.metrics?.latestAgentInvocation?.cycles.length).toBe(1)
      })
    })

    describe('when a limit is invalid', () => {
      it.each([
        ['negative', { limits: { turns: -1 } }],
        ['zero', { limits: { turns: 0 } }],
        ['NaN', { limits: { outputTokens: NaN } }],
        ['Infinity', { limits: { totalTokens: Infinity } }],
        ['zero structured output attempts', { limits: { structuredOutputAttempts: 0 } }],
      ])('rejects %s with TypeError', async (_label, options) => {
        const agent = new Agent({ model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'never reached' }) })
        await expect(agent.invoke('go', options)).rejects.toThrow(TypeError)
      })
    })

    describe('when a limit key is unrecognized', () => {
      // Guards #4354: a mistyped limit name is rejected instead of silently applying no limit.
      it.each([
        ['maxTurns', { limits: { maxTurns: 3 } }],
        ['turn', { limits: { turn: 3 } }],
        ['a typo alongside a valid limit', { limits: { turns: 3, maxTokens: 100 } }],
      ])('rejects %s with TypeError', async (_label, options) => {
        const agent = new Agent({ model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'never reached' }) })
        await expect(agent.invoke('go', options as InvokeOptions)).rejects.toThrow(/not recognized/)
      })
    })

    describe('when invoked via stream()', () => {
      it('returns limitTurns as the generator return value', async () => {
        const model = new MockMessageModel()
          .addTurn(...toolUseTurn('tool-1', { inputTokens: 10, outputTokens: 5, totalTokens: 15 }))
          .addTurn(...toolUseTurn('tool-2', { inputTokens: 10, outputTokens: 5, totalTokens: 15 }))

        const agent = new Agent({ model, tools: [passthroughTool()] })

        const { result } = await collectGenerator(agent.stream('go', { limits: { turns: 1 } }))

        expect(result).toEqual(expect.objectContaining({ type: 'agentResult', stopReason: 'limitTurns' }))
      })
    })
  })

  describe('sessionId', () => {
    it('returns a stable 8-character string when no session manager is attached', () => {
      const agent = new Agent({ model: new MockMessageModel() })

      const first = agent.sessionId
      const second = agent.sessionId

      expect(first).toBe(second)
      expect(first).toHaveLength(8)
    })

    it('returns different IDs for different agent instances', () => {
      const agent1 = new Agent({ model: new MockMessageModel() })
      const agent2 = new Agent({ model: new MockMessageModel() })

      expect(agent1.sessionId).not.toBe(agent2.sessionId)
    })

    it('delegates to sessionManager when attached', () => {
      const sessionManager = new SessionManager({ sessionId: 'my-session' })
      const agent = new Agent({ model: new MockMessageModel(), sessionManager })

      expect(agent.sessionId).toBe('my-session')
    })
  })

  describe('agentMetadata', () => {
    class RecordingModel extends MockMessageModel {
      readonly receivedOptions: StreamOptions[] = []

      override async *stream(messages: Message[], options?: StreamOptions): AsyncGenerator<ModelStreamEvent> {
        this.receivedOptions.push(options ?? {})
        yield* super.stream(messages, options)
      }
    }

    it('forwards the session id to the model when a session manager is attached', async () => {
      const model = new RecordingModel().addTurn({ type: 'textBlock', text: 'ok' })
      const sessionManager = new SessionManager({ sessionId: 'my-session', storage: new InMemoryStorage() })
      const agent = new Agent({ model, sessionManager, printer: false })

      await agent.invoke('hi')

      expect(model.receivedOptions[0]?.agentMetadata).toEqual({ sessionId: 'my-session' })
    })

    it('sends no agent metadata when no session manager is attached', async () => {
      const model = new RecordingModel().addTurn({ type: 'textBlock', text: 'ok' })
      const agent = new Agent({ model, printer: false })

      await agent.invoke('hi')

      expect(model.receivedOptions).toHaveLength(1)
      expect(model.receivedOptions[0]?.agentMetadata).toBeUndefined()
    })

    it('routes each agent on its own session when one model is shared across sessions', async () => {
      // Guards against the cross-session cache bleed a construction-time key fill would introduce.
      const model = new RecordingModel().addTurn({ type: 'textBlock', text: 'ok' })
      const agentS1 = new Agent({
        model,
        sessionManager: new SessionManager({ sessionId: 's1', storage: new InMemoryStorage() }),
        printer: false,
      })
      const agentS2 = new Agent({
        model,
        sessionManager: new SessionManager({ sessionId: 's2', storage: new InMemoryStorage() }),
        printer: false,
      })

      await agentS1.invoke('hi')
      await agentS2.invoke('hi')

      const sessionIds = model.receivedOptions.map((options) => options.agentMetadata?.sessionId)
      expect(sessionIds).toEqual(['s1', 's2'])
    })
  })

  describe('shutdown and async disposal', () => {
    const searchOnlyStore = (): MemoryStore => ({
      name: 'notes',
      writable: false,
      search: vi.fn().mockResolvedValue([]),
    })

    it('flushes the memory manager when shutdown is called directly', async () => {
      const memoryManager = new MemoryManager({ stores: [searchOnlyStore()] })
      const flush = vi.spyOn(memoryManager, 'flush')
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, memoryManager })

      await agent.shutdown()

      expect(flush).toHaveBeenCalledTimes(1)
    })

    it('flushes the memory manager when an `await using` scope exits', async () => {
      const memoryManager = new MemoryManager({ stores: [searchOnlyStore()] })
      const flush = vi.spyOn(memoryManager, 'flush')
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })

      {
        await using agent = new Agent({ model, memoryManager })
        await agent.invoke('Test prompt')
        expect(flush).not.toHaveBeenCalled()
      }

      expect(flush).toHaveBeenCalledTimes(1)
    })

    it('flushes even when the scope exits via a thrown error', async () => {
      const memoryManager = new MemoryManager({ stores: [searchOnlyStore()] })
      const flush = vi.spyOn(memoryManager, 'flush')

      await expect(
        (async () => {
          await using agent = new Agent({ model: new MockMessageModel(), memoryManager })
          void agent
          throw new Error('boom')
        })()
      ).rejects.toThrow('boom')

      expect(flush).toHaveBeenCalledTimes(1)
    })

    it('is a no-op when no memory manager is configured', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })

      await expect(
        (async () => {
          await using agent = new Agent({ model })
          await agent.invoke('Test prompt')
        })()
      ).resolves.toBeUndefined()
    })
  })

  describe('tool providers', () => {
    class TestProvider extends ToolProvider {
      readonly consumers = new Set<string>()
      readonly addConsumer = vi.fn((id: string): void | Promise<void> => void this.consumers.add(id))
      readonly removeConsumer = vi.fn(async (id: string): Promise<void> => void this.consumers.delete(id))
      readonly loadTools = vi.fn(async (): Promise<Tool[]> => this.tools)

      constructor(private readonly tools: Tool[]) {
        super()
      }
    }

    it('adds the agent as a consumer and registers provider tools on initialize', async () => {
      const provider = new TestProvider([createRandomTool('provided')])
      const agent = new Agent({ model: new MockMessageModel(), tools: [provider] })

      await agent.initialize()

      expect(agent.tools.map((t) => t.name)).toEqual(['provided'])
      expect(provider.addConsumer).toHaveBeenCalledTimes(1)
      expect(provider.addConsumer.mock.invocationCallOrder[0]).toBeLessThan(
        provider.loadTools.mock.invocationCallOrder[0]!
      )
    })

    it('collects providers nested in sub-arrays', async () => {
      const provider = new TestProvider([createRandomTool('nested')])
      const agent = new Agent({ model: new MockMessageModel(), tools: [[createRandomTool('plain'), [provider]]] })

      await agent.initialize()

      expect(agent.tools.map((t) => t.name)).toEqual(['plain', 'nested'])
    })

    it('registers tools in provider config order', async () => {
      const providerA = new TestProvider([createRandomTool('a1'), createRandomTool('a2')])
      const providerB = new TestProvider([createRandomTool('b1')])
      const agent = new Agent({ model: new MockMessageModel(), tools: [providerA, providerB] })

      await agent.initialize()

      expect(agent.tools.map((t) => t.name)).toEqual(['a1', 'a2', 'b1'])
    })

    it('awaits an async addConsumer before loading tools', async () => {
      const provider = new TestProvider([createRandomTool('provided')])
      let addFinished = false
      provider.addConsumer.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        addFinished = true
      })
      provider.loadTools.mockImplementation(async () => {
        expect(addFinished).toBe(true)
        return [createRandomTool('provided')]
      })
      const agent = new Agent({ model: new MockMessageModel(), tools: [provider] })

      await agent.initialize()

      expect(addFinished).toBe(true)
      expect(agent.tools.map((t) => t.name)).toEqual(['provided'])
    })

    it('rejects initialize when addConsumer rejects', async () => {
      const provider = new TestProvider([])
      provider.addConsumer.mockRejectedValue(new Error('add failed'))
      const agent = new Agent({ model: new MockMessageModel(), tools: [provider] })

      await expect(agent.initialize()).rejects.toThrow('add failed')

      expect(provider.loadTools).not.toHaveBeenCalled()
    })

    it('does not load providers twice when initialize is called twice', async () => {
      const provider = new TestProvider([createRandomTool('provided')])
      const agent = new Agent({ model: new MockMessageModel(), tools: [provider] })

      await agent.initialize()
      await agent.initialize()

      expect(provider.loadTools).toHaveBeenCalledTimes(1)
    })

    it('removes the same consumer id on shutdown and removes nothing on a second shutdown', async () => {
      const provider = new TestProvider([createRandomTool('provided')])
      const agent = new Agent({ model: new MockMessageModel(), tools: [provider] })
      await agent.initialize()
      const consumerId = provider.addConsumer.mock.calls[0]![0]

      await agent.shutdown()

      expect(provider.removeConsumer).toHaveBeenCalledWith(consumerId)
      expect(provider.consumers.size).toBe(0)
      await expect(agent.shutdown()).resolves.toBeUndefined()
      expect(provider.removeConsumer).toHaveBeenCalledTimes(1)
    })

    it('releases only the consumers it added when loadTools rejects, and reuses the id on retry', async () => {
      const first = new TestProvider([])
      const second = new TestProvider([])
      second.loadTools.mockRejectedValueOnce(new Error('load failed'))
      const agent = new Agent({ model: new MockMessageModel(), tools: [first, second] })

      await expect(agent.initialize()).rejects.toThrow('load failed')
      await agent.shutdown()

      const consumerId = first.addConsumer.mock.calls[0]![0]
      expect(first.removeConsumer).toHaveBeenCalledExactlyOnceWith(consumerId)
      expect(second.removeConsumer).toHaveBeenCalledExactlyOnceWith(consumerId)

      await agent.initialize()

      expect(first.addConsumer).toHaveBeenLastCalledWith(consumerId)
      expect(second.addConsumer).toHaveBeenLastCalledWith(consumerId)
    })

    it('gives each agent a distinct consumer id', async () => {
      const provider = new TestProvider([])
      await new Agent({ model: new MockMessageModel(), tools: [provider] }).initialize()
      await new Agent({ model: new MockMessageModel(), tools: [provider] }).initialize()

      expect(provider.consumers.size).toBe(2)
    })

    it('flushes the memory manager and rethrows when removeConsumer rejects', async () => {
      const memoryManager = new MemoryManager({
        stores: [{ name: 'notes', writable: false, search: vi.fn().mockResolvedValue([]) }],
      })
      const flush = vi.spyOn(memoryManager, 'flush')
      const failing = new TestProvider([])
      failing.removeConsumer.mockRejectedValue(new Error('remove failed'))
      const healthy = new TestProvider([])
      const agent = new Agent({ model: new MockMessageModel(), memoryManager, tools: [failing, healthy] })
      await agent.initialize()

      await expect(agent.shutdown()).rejects.toThrow('remove failed')

      expect(flush).toHaveBeenCalledTimes(1)
      expect(healthy.removeConsumer).toHaveBeenCalledTimes(1)
    })

    it('logs each rejected removal and still rethrows the first', async () => {
      using warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const first = new TestProvider([])
      first.removeConsumer.mockRejectedValue(new Error('first failed'))
      const second = new TestProvider([])
      second.removeConsumer.mockRejectedValue(new Error('second failed'))
      const agent = new Agent({ model: new MockMessageModel(), tools: [first, second] })
      await agent.initialize()

      await expect(agent.shutdown()).rejects.toThrow('first failed')

      expect(warnSpy).toHaveBeenCalledTimes(2)
      expect(warnSpy).toHaveBeenCalledWith(
        'provider=<TestProvider>, error=<Error: first failed> | failed to remove tool provider consumer'
      )
      expect(warnSpy).toHaveBeenCalledWith(
        'provider=<TestProvider>, error=<Error: second failed> | failed to remove tool provider consumer'
      )
    })

    it('flushes the memory manager while a removeConsumer never settles', async () => {
      const memoryManager = new MemoryManager({
        stores: [{ name: 'notes', writable: false, search: vi.fn().mockResolvedValue([]) }],
      })
      const flush = vi.spyOn(memoryManager, 'flush')
      const hung = new TestProvider([])
      hung.removeConsumer.mockReturnValue(new Promise<void>(() => {}))
      const agent = new Agent({ model: new MockMessageModel(), memoryManager, tools: [hung] })
      await agent.initialize()

      void agent.shutdown()

      expect(flush).toHaveBeenCalledTimes(1)
    })

    it('does not add consumers or load tools when shutdown runs before initialize', async () => {
      const provider = new TestProvider([createRandomTool('provided')])
      const agent = new Agent({ model: new MockMessageModel(), tools: [provider] })

      await expect(agent.shutdown()).resolves.toBeUndefined()

      expect(provider.addConsumer).not.toHaveBeenCalled()
      expect(provider.loadTools).not.toHaveBeenCalled()
      expect(provider.removeConsumer).not.toHaveBeenCalled()
    })

    it('treats a structurally similar object as an ordinary tool, not a provider', () => {
      const lookalike = { loadTools: vi.fn(), addConsumer: vi.fn(), removeConsumer: vi.fn() }

      expect(() => new Agent({ model: new MockMessageModel(), tools: [lookalike as unknown as Tool] })).toThrow(
        'Tool name must be a string'
      )
    })
  })
})
