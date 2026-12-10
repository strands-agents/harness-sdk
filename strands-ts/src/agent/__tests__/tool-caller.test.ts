import { describe, expect, it } from 'vitest'
import { Agent } from '../agent.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'
import { createMockTool } from '../../__fixtures__/tool-helpers.js'
import { Message, ToolResultBlock, TextBlock, ToolUseBlock } from '../../types/messages.js'
import { ConcurrentInvocationError, ToolNotFoundError } from '../../errors.js'
import { ToolStreamEvent } from '../../tools/tool.js'
import type { ToolContext } from '../../tools/tool.js'
import { MessageAddedEvent } from '../../hooks/events.js'
import { anyTrackingId } from '../../__fixtures__/message-helpers.js'

const successResult = (): ToolResultBlock =>
  new ToolResultBlock({ toolUseId: 'test-id', status: 'success', content: [new TextBlock('done')] })

/** A tool that signals when it starts and finishes only once released, so a test controls the overlap. */
function createGatedTool(name: string, finish: () => ToolResultBlock = successResult) {
  let signalStarted!: () => void
  let release!: () => void
  const started = new Promise<void>((resolve) => (signalStarted = resolve))
  const gate = new Promise<void>((resolve) => (release = resolve))
  const tool = createMockTool(name, () => {
    // eslint-disable-next-line require-yield
    return (async function* (): AsyncGenerator<never, ToolResultBlock, never> {
      signalStarted()
      await gate
      return finish()
    })()
  })
  return { tool, started, release }
}

describe('ToolCaller', () => {
  describe('basic tool calling via .invoke()', () => {
    it('calls a tool by name and returns the result', async () => {
      const tool = createMockTool(
        'calculator',
        () =>
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('8')],
          })
      )
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [tool] })

      const result = await agent.tool.calculator!.invoke({ a: 5, b: 3 })

      expect(result).toStrictEqual(
        new ToolResultBlock({
          toolUseId: 'test-id',
          status: 'success',
          content: [new TextBlock('8')],
        })
      )
    })

    it('calls a tool with empty input when no input provided', async () => {
      const tool = createMockTool(
        'ping',
        () =>
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('pong')],
          })
      )
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [tool] })

      const result = await agent.tool.ping!.invoke()

      expect(result).toStrictEqual(
        new ToolResultBlock({
          toolUseId: 'test-id',
          status: 'success',
          content: [new TextBlock('pong')],
        })
      )
    })

    it('passes agent.cancelSignal to direct tool calls', async () => {
      let receivedSignal: AbortSignal | undefined
      const tool = createMockTool('probe', (context) => {
        receivedSignal = context.cancelSignal
        return new ToolResultBlock({
          toolUseId: context.toolUse.toolUseId,
          status: 'success',
          content: [],
        })
      })
      const agent = new Agent({
        model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'unused' }),
        tools: [tool],
      })

      await agent.tool.probe!.invoke({})

      expect(receivedSignal).toBe(agent.cancelSignal)
    })

    it('throws when tool is not found', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [] })

      await expect(agent.tool.nonexistent!.invoke()).rejects.toThrow(ToolNotFoundError)
      await expect(agent.tool.nonexistent!.invoke()).rejects.toThrow("Tool 'nonexistent' not found")
    })
  })

  describe('underscore-to-hyphen normalization', () => {
    it('resolves underscore names to hyphenated tool names', async () => {
      const tool = createMockTool(
        'my-tool',
        () =>
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('ok')],
          })
      )
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [tool] })

      const result = await agent.tool.my_tool!.invoke()

      expect(result.status).toBe('success')
    })

    it('prefers exact name match over normalized match', async () => {
      const exactTool = createMockTool(
        'my_tool',
        () =>
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('exact')],
          })
      )
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [exactTool] })

      const result = await agent.tool.my_tool!.invoke()

      expect(result).toStrictEqual(
        new ToolResultBlock({
          toolUseId: 'test-id',
          status: 'success',
          content: [new TextBlock('exact')],
        })
      )
    })
  })

  describe('case-insensitive name resolution', () => {
    it('resolves tool names case-insensitively', async () => {
      const tool = createMockTool(
        'MyTool',
        () =>
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('ok')],
          })
      )
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [tool] })

      const result = await agent.tool.mytool!.invoke()

      expect(result.status).toBe('success')
    })

    it('prefers exact match over case-insensitive match', async () => {
      const exactTool = createMockTool(
        'myTool',
        () =>
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('exact')],
          })
      )
      const upperTool = createMockTool(
        'MYTOOL',
        () =>
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('upper')],
          })
      )
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [exactTool, upperTool] })

      const result = await agent.tool.myTool!.invoke()

      expect(result.content[0]).toStrictEqual(new TextBlock('exact'))
    })
  })

  describe('message history recording', () => {
    it('records tool call in message history by default', async () => {
      const tool = createMockTool(
        'calculator',
        () =>
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('8')],
          })
      )
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [tool] })

      await agent.tool.calculator!.invoke({ a: 5, b: 3 })

      // Per TESTING.md, prefer full-object assertions over per-field checks.
      // toolUseId is non-deterministic (UUID), so use expect.stringMatching.
      expect(agent.messages).toEqual([
        new Message({
          trackingId: anyTrackingId,
          role: 'assistant',
          content: [
            new ToolUseBlock({
              toolUseId: expect.stringMatching(/^tooluse_/) as unknown as string,
              name: 'calculator',
              input: { a: 5, b: 3 },
            }),
          ],
        }),
        new Message({
          trackingId: anyTrackingId,
          role: 'user',
          content: [
            new ToolResultBlock({
              toolUseId: 'test-id',
              status: 'success',
              content: [new TextBlock('8')],
            }),
          ],
        }),
        new Message({
          trackingId: anyTrackingId,
          role: 'assistant',
          content: [new TextBlock('agent.tool.calculator was called.')],
        }),
      ])
    })

    it('does not record when recordDirectToolCall is false per-call', async () => {
      const tool = createMockTool(
        'calculator',
        () =>
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('8')],
          })
      )
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [tool] })

      await agent.tool.calculator!.invoke({ a: 5, b: 3 }, { recordDirectToolCall: false })

      expect(agent.messages).toHaveLength(0)
    })

    it('records when explicitly set to true per-call', async () => {
      const tool = createMockTool(
        'calculator',
        () =>
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('8')],
          })
      )
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [tool] })

      await agent.tool.calculator!.invoke({ a: 5, b: 3 }, { recordDirectToolCall: true })

      expect(agent.messages).toHaveLength(3)
    })

    it('records full input without filtering', async () => {
      const tool = createMockTool(
        'my-tool',
        () =>
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('ok')],
          })
      )
      Object.defineProperty(tool, 'toolSpec', {
        value: {
          name: 'my-tool',
          description: 'Tool with strict schema',
          inputSchema: {
            type: 'object',
            properties: {
              allowed: { type: 'string' },
            },
          },
        },
      })
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [tool] })

      await agent.tool.my_tool!.invoke({ allowed: 'yes', extra: 'also-recorded' })

      // Input is recorded as-is — no filtering
      const recToolUseBlock = agent.messages[0]!.content[0] as ToolUseBlock
      expect(recToolUseBlock).toBeInstanceOf(ToolUseBlock)
      expect(recToolUseBlock.input).toStrictEqual({ allowed: 'yes', extra: 'also-recorded' })
    })
  })

  describe('concurrency protection', () => {
    // Recorded direct calls cannot alter an active invocation's history (#4572).
    it('keeps invocation history separate while a recorded direct tool call is running', async () => {
      let signalStarted!: () => void
      let releaseTool!: () => void
      const started = new Promise<void>((resolve) => (signalStarted = resolve))
      const toolGate = new Promise<void>((resolve) => (releaseTool = resolve))
      const tool = createMockTool('slow-tool', () => {
        // eslint-disable-next-line require-yield
        return (async function* (): AsyncGenerator<never, ToolResultBlock, never> {
          signalStarted()
          await toolGate
          return new ToolResultBlock({ toolUseId: 'test-id', status: 'success', content: [] })
        })()
      })
      const agent = new Agent({
        model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' }),
        tools: [tool],
      })

      const directCall = agent.tool.slow_tool!.invoke()
      await started

      await expect(agent.invoke('Hi')).rejects.toThrow(ConcurrentInvocationError)
      await expect(agent.tool.slow_tool!.invoke()).rejects.toThrow(ConcurrentInvocationError)
      expect(agent.messages).toHaveLength(0)

      releaseTool()
      await directCall
      expect(agent.messages).toHaveLength(3)
      await expect(agent.invoke('Hi')).resolves.toMatchObject({ stopReason: 'endTurn' })
    })

    it('releases the direct tool lock when its stream is closed', async () => {
      const tool = {
        name: 'streamer',
        description: 'Streams one progress event',
        toolSpec: {
          name: 'streamer',
          description: 'Streams one progress event',
          inputSchema: { type: 'object' as const },
        },
        async *stream(): AsyncGenerator<ToolStreamEvent, ToolResultBlock, undefined> {
          yield new ToolStreamEvent({ data: 'started' })
          return new ToolResultBlock({ toolUseId: 'test-id', status: 'success', content: [] })
        },
      }
      const agent = new Agent({
        model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' }),
        tools: [tool],
      })
      const stream = agent.tool.streamer!.stream()

      await stream.next()
      await expect(agent.invoke('Hi')).rejects.toThrow(ConcurrentInvocationError)
      await stream.return(new ToolResultBlock({ toolUseId: 'test-id', status: 'success', content: [] }))
      await expect(agent.invoke('Hi')).resolves.toMatchObject({ stopReason: 'endTurn' })
    })

    it('rejects a recorded direct tool call that a tool makes during an invocation', async () => {
      const calls: { recorded?: unknown; unrecorded?: unknown } = {}
      const inner = createMockTool('inner', successResult)
      const outer = createMockTool('outer', () => {
        // eslint-disable-next-line require-yield
        return (async function* (): AsyncGenerator<never, ToolResultBlock, never> {
          calls.recorded = await agent.tool.inner!.invoke().catch((error: unknown) => error)
          calls.unrecorded = await agent.tool.inner!.invoke({}, { recordDirectToolCall: false })
          return successResult()
        })()
      })
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'outer', toolUseId: 'tool-1', input: {} })
        .addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [inner, outer], printer: false })

      await agent.invoke('Hi')

      expect(calls.recorded).toStrictEqual(
        new ConcurrentInvocationError(
          'Direct tool call cannot be made while the agent is in the middle of an invocation or another recorded direct tool call. ' +
            'Set recordDirectToolCall: false to allow direct tool calls during agent invocation.'
        )
      )
      expect(calls.unrecorded).toStrictEqual(successResult())
      // Only the invocation wrote history: prompt, tool use, tool result, answer.
      expect(agent.messages.map((message) => message.role)).toStrictEqual(['user', 'assistant', 'user', 'assistant'])

      await agent.tool.inner!.invoke()
      expect(agent.messages).toHaveLength(7)
    })

    it('runs an unrecorded direct tool call without taking or releasing the reservation', async () => {
      const recorded = createGatedTool('recorded-tool')
      const background = createGatedTool('background-tool')
      const agent = new Agent({
        model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' }),
        tools: [recorded.tool, background.tool, createMockTool('unrecorded-tool', successResult)],
        printer: false,
      })

      const recordedCall = agent.tool.recorded_tool!.invoke()
      await recorded.started
      await expect(agent.tool.unrecorded_tool!.invoke({}, { recordDirectToolCall: false })).resolves.toStrictEqual(
        successResult()
      )

      // The recorded call still owns the history after the unrecorded call returned.
      await expect(agent.invoke('Hi')).rejects.toThrow(ConcurrentInvocationError)
      expect(agent.messages).toHaveLength(0)
      recorded.release()
      await recordedCall
      expect(agent.messages).toHaveLength(3)

      const backgroundCall = agent.tool.background_tool!.invoke({}, { recordDirectToolCall: false })
      await background.started
      await expect(agent.invoke('Hi')).resolves.toMatchObject({ stopReason: 'endTurn' })
      background.release()
      await backgroundCall
      expect(agent.messages).toHaveLength(5)
    })

    it('keeps the reservation of the first recorded direct tool call when a second one is rejected', async () => {
      const first = createGatedTool('first-tool')
      const second = createMockTool('second-tool', successResult)
      const agent = new Agent({
        model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' }),
        tools: [first.tool, second],
        printer: false,
      })

      const firstCall = agent.tool.first_tool!.invoke()
      await first.started

      await expect(agent.tool.second_tool!.invoke()).rejects.toThrow('another recorded direct tool call')
      await expect(agent.tool.second_tool!.stream().next()).rejects.toThrow(ConcurrentInvocationError)
      await expect(agent.invoke('Hi')).rejects.toThrow(ConcurrentInvocationError)

      first.release()
      await firstCall
      await agent.tool.second_tool!.invoke()
      const recordedToolNames = agent.messages.flatMap((message) =>
        message.content.flatMap((block) => (block instanceof ToolUseBlock ? [block.name] : []))
      )
      expect(recordedToolNames).toStrictEqual(['first-tool', 'second-tool'])
      expect(agent.messages).toHaveLength(6)
    })

    it('releases the reservation when the tool throws or is not found', async () => {
      const failing = createGatedTool('failing-tool', () => {
        throw new Error('Boom!')
      })
      const agent = new Agent({
        model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' }),
        tools: [failing.tool],
        printer: false,
      })

      const failingCall = agent.tool.failing_tool!.invoke()
      await failing.started
      await expect(agent.invoke('Hi')).rejects.toThrow(ConcurrentInvocationError)
      failing.release()
      await expect(failingCall).rejects.toThrow('Boom!')
      expect(agent.messages).toHaveLength(0)
      await expect(agent.invoke('Hi')).resolves.toMatchObject({ stopReason: 'endTurn' })

      await expect(agent.tool.missing!.invoke()).rejects.toThrow(ToolNotFoundError)
      await expect(agent.invoke('Hi')).resolves.toMatchObject({ stopReason: 'endTurn' })
    })

    it('holds the reservation through the history append and releases it when a hook throws', async () => {
      const agent = new Agent({
        model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' }),
        tools: [createMockTool('calculator', successResult)],
        printer: false,
      })
      let invokeDuringAppend: unknown
      const removeHook = agent.addHook(MessageAddedEvent, async () => {
        removeHook()
        invokeDuringAppend = await agent.invoke('Hi').catch((error: unknown) => error)
        throw new Error('hook failed')
      })

      await expect(agent.tool.calculator!.invoke()).rejects.toThrow('hook failed')

      expect(invokeDuringAppend).toBeInstanceOf(ConcurrentInvocationError)
      await expect(agent.invoke('Hi')).resolves.toMatchObject({ stopReason: 'endTurn' })
    })

    it('throws ConcurrentInvocationError when agent is invoking and recording is enabled', async () => {
      const tool = createMockTool(
        'slow-tool',
        () =>
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('done')],
          })
      )
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [tool] })

      // Simulate the agent being in the middle of an invocation by mocking isInvoking
      Object.defineProperty(agent, 'isInvoking', { get: () => true })

      await expect(agent.tool.slow_tool!.invoke()).rejects.toThrow(ConcurrentInvocationError)
      await expect(agent.tool.slow_tool!.invoke()).rejects.toThrow(
        'Direct tool call cannot be made while the agent is in the middle of an invocation'
      )
    })

    it('allows direct tool call during invocation when recordDirectToolCall is false', async () => {
      const tool = createMockTool(
        'quick-tool',
        () =>
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('ok')],
          })
      )
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [tool] })

      // Simulate the agent being in the middle of an invocation
      Object.defineProperty(agent, 'isInvoking', { get: () => true })

      // Should NOT throw when recording is disabled
      const result = await agent.tool.quick_tool!.invoke({}, { recordDirectToolCall: false })
      expect(result.status).toBe('success')
    })

    it('isInvoking is false on a fresh agent', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model })

      expect(agent.isInvoking).toBe(false)
    })
  })

  describe('tool error handling', () => {
    it('propagates errors when tool throws', async () => {
      const throwingTool = createMockTool('thrower', () => {
        throw new Error('Boom!')
      })
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [throwingTool] })

      await expect(agent.tool.thrower!.invoke()).rejects.toThrow('Boom!')
    })
  })

  describe('agent.tool accessor', () => {
    it('is accessible as a property', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model })

      expect(agent.tool).toBeDefined()
    })

    it('returns same instance on multiple accesses', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model })

      expect(agent.tool).toBe(agent.tool)
    })

    it('returns a ToolHandle with invoke and stream methods', () => {
      const tool = createMockTool(
        'calculator',
        () =>
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('ok')],
          })
      )
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [tool] })

      const handle = agent.tool.calculator!
      expect(typeof handle.invoke).toBe('function')
      expect(typeof handle.stream).toBe('function')
    })
  })

  describe('tool use ID generation', () => {
    it('generates unique tool use IDs using crypto.randomUUID', async () => {
      const tool = createMockTool(
        'id-tool',
        () =>
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('ok')],
          })
      )
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [tool] })

      await agent.tool.id_tool!.invoke()
      await agent.tool.id_tool!.invoke()

      // Each call records 3 messages: [0]=assistant(toolUse), [1]=user(toolResult), [2]=assistant(ack)
      // Second call: [3]=assistant(toolUse), [4]=user(toolResult), [5]=assistant(ack)
      expect(agent.messages).toHaveLength(6)

      const toolUse1 = agent.messages[0]!.content[0] as ToolUseBlock
      const toolUse2 = agent.messages[3]!.content[0] as ToolUseBlock

      // Verify both are ToolUseBlocks at the correct indices
      expect(toolUse1).toBeInstanceOf(ToolUseBlock)
      expect(toolUse2).toBeInstanceOf(ToolUseBlock)

      // Verify IDs are unique and follow the expected format
      expect(toolUse1.toolUseId).toMatch(/^tooluse_/)
      expect(toolUse2.toolUseId).toMatch(/^tooluse_/)
      expect(toolUse1.toolUseId).not.toBe(toolUse2.toolUseId)
    })
  })

  describe('streaming via .stream()', () => {
    it('yields intermediate events and returns final result', async () => {
      const yields: string[] = []
      const streamingTool = {
        name: 'streamer',
        description: 'A tool that yields progress events',
        toolSpec: {
          name: 'streamer',
          description: 'A tool that yields progress events',
          inputSchema: { type: 'object' as const, properties: {} },
        },
        async *stream(): AsyncGenerator<ToolStreamEvent, ToolResultBlock, undefined> {
          yields.push('first')
          yield new ToolStreamEvent({ data: 'step 1' })
          yields.push('second')
          yield new ToolStreamEvent({ data: 'step 2' })
          yields.push('third')
          yield new ToolStreamEvent({ data: 'step 3' })
          return new ToolResultBlock({
            toolUseId: 'stream-id',
            status: 'success',
            content: [new TextBlock('complete')],
          })
        },
      }
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [streamingTool] })

      const events: ToolStreamEvent[] = []
      const gen = agent.tool.streamer!.stream()
      let result = await gen.next()
      while (!result.done) {
        events.push(result.value)
        result = await gen.next()
      }
      const finalResult = result.value

      expect(finalResult.status).toBe('success')
      expect(finalResult.content[0]).toStrictEqual(new TextBlock('complete'))
      // Verify all yields were consumed (generator fully iterated)
      expect(yields).toStrictEqual(['first', 'second', 'third'])
      // Verify we received all 3 stream events
      expect(events).toHaveLength(3)
    })

    it('invoke() also fully consumes multi-yield generator', async () => {
      const yields: string[] = []
      const streamingTool = {
        name: 'streamer',
        description: 'A tool that yields progress events',
        toolSpec: {
          name: 'streamer',
          description: 'A tool that yields progress events',
          inputSchema: { type: 'object' as const, properties: {} },
        },
        async *stream(): AsyncGenerator<ToolStreamEvent, ToolResultBlock, undefined> {
          yields.push('first')
          yield new ToolStreamEvent({ data: 'step 1' })
          yields.push('second')
          yield new ToolStreamEvent({ data: 'step 2' })
          yields.push('third')
          yield new ToolStreamEvent({ data: 'step 3' })
          return new ToolResultBlock({
            toolUseId: 'stream-id',
            status: 'success',
            content: [new TextBlock('complete')],
          })
        },
      }
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [streamingTool] })

      const result = await agent.tool.streamer!.invoke()

      expect(result.status).toBe('success')
      expect(result.content[0]).toStrictEqual(new TextBlock('complete'))
      // Verify all yields were consumed even when using .invoke()
      expect(yields).toStrictEqual(['first', 'second', 'third'])
    })
  })

  describe('tool input passthrough', () => {
    it('passes ALL parameters to tool execution', async () => {
      let receivedInput: unknown = null
      const tool = createMockTool(
        'capture-tool',
        () =>
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('captured')],
          })
      )
      // Override stream to capture input
      const originalStream = tool.stream.bind(tool)
      tool.stream = function (context: ToolContext) {
        receivedInput = context.toolUse.input
        return originalStream(context)
      }
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [tool] })

      await agent.tool.capture_tool!.invoke({ allowed: 'yes', extra: 'should-pass-through' })

      // Tool receives ALL parameters
      expect(receivedInput).toStrictEqual({ allowed: 'yes', extra: 'should-pass-through' })
    })
  })

  describe('dynamically added tools', () => {
    it('can call a tool that was added after agent creation', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const agent = new Agent({ model, tools: [] })

      // Add tool after creation
      const laterTool = createMockTool(
        'later-tool',
        () =>
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('dynamic')],
          })
      )
      agent.toolRegistry.add(laterTool)

      const result = await agent.tool.later_tool!.invoke()

      expect(result.status).toBe('success')
      expect(result.content[0]).toStrictEqual(new TextBlock('dynamic'))
    })
  })
})

describe('MessageAddedEvent hooks', () => {
  it('fires MessageAddedEvent for each message recorded during direct tool call', async () => {
    const { MessageAddedEvent } = await import('../../hooks/events.js')

    const tool = createMockTool(
      'calculator',
      () =>
        new ToolResultBlock({
          toolUseId: 'test-id',
          status: 'success',
          content: [new TextBlock('8')],
        })
    )
    const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
    const agent = new Agent({ model, tools: [tool] })

    const firedEvents: InstanceType<typeof MessageAddedEvent>[] = []
    agent.addHook(MessageAddedEvent, (event) => {
      firedEvents.push(event)
    })

    await agent.tool.calculator!.invoke({ a: 5, b: 3 })

    // Should fire 3 MessageAddedEvents (one per recorded message).
    // Use full-object assertions per TESTING.md.
    expect(firedEvents).toHaveLength(3)
    expect(firedEvents[0]!.message).toEqual(
      new Message({
        trackingId: anyTrackingId,
        role: 'assistant',
        content: [
          new ToolUseBlock({
            toolUseId: expect.stringMatching(/^tooluse_/) as unknown as string,
            name: 'calculator',
            input: { a: 5, b: 3 },
          }),
        ],
      })
    )
    expect(firedEvents[1]!.message).toEqual(
      new Message({
        trackingId: anyTrackingId,
        role: 'user',
        content: [
          new ToolResultBlock({
            toolUseId: 'test-id',
            status: 'success',
            content: [new TextBlock('8')],
          }),
        ],
      })
    )
    expect(firedEvents[2]!.message).toEqual(
      new Message({
        trackingId: anyTrackingId,
        role: 'assistant',
        content: [new TextBlock('agent.tool.calculator was called.')],
      })
    )
  })

  it('does not fire MessageAddedEvent when recordDirectToolCall is false', async () => {
    const { MessageAddedEvent } = await import('../../hooks/events.js')

    const tool = createMockTool(
      'calculator',
      () =>
        new ToolResultBlock({
          toolUseId: 'test-id',
          status: 'success',
          content: [new TextBlock('8')],
        })
    )
    const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
    const agent = new Agent({ model, tools: [tool] })

    const firedEvents: InstanceType<typeof MessageAddedEvent>[] = []
    agent.addHook(MessageAddedEvent, (event) => {
      firedEvents.push(event)
    })

    await agent.tool.calculator!.invoke({ a: 5, b: 3 }, { recordDirectToolCall: false })

    // No events should fire when recording is disabled
    expect(firedEvents).toHaveLength(0)
  })
})
