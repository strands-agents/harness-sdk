import { describe, expect, it, vi } from 'vitest'

import { Agent } from '../../../agent/agent.js'
import { MockMessageModel } from '../../../__fixtures__/mock-message-model.js'
import { createMockTool } from '../../../__fixtures__/tool-helpers.js'
import { logger } from '../../../logging/logger.js'
import { AfterToolCallEvent, BeforeToolCallEvent, ToolStreamUpdateEvent } from '../../../hooks/events.js'
import { ExecuteToolStage } from '../../../middleware/stages.js'
import { MiddlewareRegistry } from '../../../middleware/registry.js'
import { Meter } from '../../../telemetry/meter.js'
import { Tracer } from '../../../telemetry/tracer.js'
import { Message, TextBlock, ToolResultBlock, ToolUseBlock } from '../../../types/messages.js'
import { FunctionTool } from '../../function-tool.js'
import { ConcurrentToolExecutor } from '../concurrent.js'
import { SequentialToolExecutor } from '../sequential.js'

import type { ToolExecutorOptions } from '../executor.js'
import type { AgentStreamEvent } from '../../../types/agent.js'

function createOptions(
  agent: Agent,
  cancelSignal: AbortSignal,
  middlewareRegistry = new MiddlewareRegistry()
): ToolExecutorOptions {
  return {
    agent,
    middlewareRegistry,
    tracer: new Tracer(),
    meter: new Meter(),
    cancelSignal,
  }
}

async function runExecutor(
  executor: SequentialToolExecutor | ConcurrentToolExecutor,
  options: ToolExecutorOptions,
  toolUseBlocks: ToolUseBlock[],
  onEvent?: (event: AgentStreamEvent) => void
): Promise<ToolResultBlock[]> {
  const toolResultBlocks: ToolResultBlock[] = []
  const assistantMessage = new Message({ role: 'assistant', content: toolUseBlocks })
  const generator = executor.execute(options, {
    toolUseBlocks,
    toolResultBlocks,
    invocationState: {},
    assistantMessage,
  })

  let next = await generator.next()
  while (!next.done) {
    onEvent?.(next.value)
    next = await generator.next()
  }

  return toolResultBlocks
}

describe('ToolExecutor cancellation signal', () => {
  it('keeps middleware and tools on the supplied execution signal', async () => {
    const executionController = new AbortController()
    const replacementSignal = new AbortController().signal
    let middlewareSignal: AbortSignal | undefined
    let toolSignal: AbortSignal | undefined
    const tool = createMockTool('probe', (context) => {
      toolSignal = context.cancelSignal
      return 'ok'
    })
    const agent = new Agent({ model: new MockMessageModel(), tools: [tool], printer: false })
    const middlewareRegistry = new MiddlewareRegistry()
    middlewareRegistry.add(ExecuteToolStage, async function* (context, next) {
      middlewareSignal = context.cancelSignal
      return yield* next({ ...context, cancelSignal: replacementSignal })
    })

    const results = await runExecutor(
      new SequentialToolExecutor(),
      createOptions(agent, executionController.signal, middlewareRegistry),
      [new ToolUseBlock({ name: 'probe', toolUseId: 'probe-1', input: {} })]
    )

    expect(executionController.signal).not.toBe(agent.cancelSignal)
    expect({
      middlewareSignal,
      toolSignal,
      resultStatus: results[0]?.status,
    }).toEqual({
      middlewareSignal: executionController.signal,
      toolSignal: executionController.signal,
      resultStatus: 'success',
    })
  })

  it('uses the supplied signal between sequential tool executions', async () => {
    const executionController = new AbortController()
    const executedTools: string[] = []
    const firstTool = createMockTool('first', () => {
      executedTools.push('first')
      executionController.abort()
      return 'done'
    })
    const secondTool = createMockTool('second', () => {
      executedTools.push('second')
      return 'unexpected'
    })
    const agent = new Agent({
      model: new MockMessageModel(),
      tools: [firstTool, secondTool],
      printer: false,
    })

    const results = await runExecutor(new SequentialToolExecutor(), createOptions(agent, executionController.signal), [
      new ToolUseBlock({ name: 'first', toolUseId: 'first-1', input: {} }),
      new ToolUseBlock({ name: 'second', toolUseId: 'second-1', input: {} }),
    ])

    expect(agent.cancelSignal.aborted).toBe(false)
    expect(executedTools).toEqual(['first'])
    expect(results).toEqual([
      new ToolResultBlock({
        toolUseId: 'first-1',
        status: 'success',
        content: [new TextBlock('done')],
      }),
      new ToolResultBlock({
        toolUseId: 'second-1',
        status: 'error',
        content: [new TextBlock('Tool execution cancelled')],
      }),
    ])
  })

  it('does not retry after the supplied signal is aborted', async () => {
    const executionController = new AbortController()
    let toolCallCount = 0
    const tool = createMockTool('retryable', () => {
      toolCallCount += 1
      return 'done'
    })
    const agent = new Agent({ model: new MockMessageModel(), tools: [tool], printer: false })
    let afterToolCallCount = 0

    await runExecutor(
      new SequentialToolExecutor(),
      createOptions(agent, executionController.signal),
      [new ToolUseBlock({ name: 'retryable', toolUseId: 'retry-1', input: {} })],
      (event) => {
        if (event instanceof AfterToolCallEvent && afterToolCallCount === 0) {
          afterToolCallCount += 1
          executionController.abort()
          event.retry = true
        }
      }
    )

    expect(agent.cancelSignal.aborted).toBe(false)
    expect(toolCallCount).toBe(1)
    expect(afterToolCallCount).toBe(1)
  })

  for (const [label, createExecutor] of [
    ['sequential', () => new SequentialToolExecutor()],
    ['concurrent', () => new ConcurrentToolExecutor()],
  ] as const) {
    it(`skips the tool when cancel arrives during BeforeToolCallEvent (${label}) (#5665)`, async () => {
      const executionController = new AbortController()
      let toolCallCount = 0
      const tool = createMockTool('marker', () => {
        toolCallCount += 1
        return 'wrote'
      })
      const agent = new Agent({ model: new MockMessageModel(), tools: [tool], printer: false })

      const results = await runExecutor(
        createExecutor(),
        createOptions(agent, executionController.signal),
        [new ToolUseBlock({ name: 'marker', toolUseId: 'marker-1', input: {} })],
        (event) => {
          if (event instanceof BeforeToolCallEvent) {
            executionController.abort()
          }
        }
      )

      expect(toolCallCount).toBe(0)
      expect(results).toEqual([
        new ToolResultBlock({
          toolUseId: 'marker-1',
          status: 'error',
          content: [new TextBlock('Tool execution cancelled')],
        }),
      ])
    })
  }

  it('keeps the hook cancel message when the signal is also aborted', async () => {
    const executionController = new AbortController()
    const tool = createMockTool('marker', () => 'wrote')
    const agent = new Agent({ model: new MockMessageModel(), tools: [tool], printer: false })

    const results = await runExecutor(
      new SequentialToolExecutor(),
      createOptions(agent, executionController.signal),
      [new ToolUseBlock({ name: 'marker', toolUseId: 'marker-1', input: {} })],
      (event) => {
        if (event instanceof BeforeToolCallEvent) {
          event.cancel = 'hook cancel message'
          executionController.abort()
        }
      }
    )

    expect(results).toEqual([
      new ToolResultBlock({
        toolUseId: 'marker-1',
        status: 'error',
        content: [new TextBlock('hook cancel message')],
      }),
    ])
  })
})

describe('ToolExecutor early exit', () => {
  it.each([
    ['sequential', new SequentialToolExecutor()],
    ['concurrent', new ConcurrentToolExecutor()],
  ])('closes the tool stream early without waiting for its cleanup (%s)', async (_label, executor) => {
    let closed = false
    const tool = new FunctionTool({
      name: 'streamer',
      description: 'Streams until closed',
      inputSchema: { type: 'object' },
      callback: async function* () {
        try {
          yield 'first'
          yield 'second'
          return 'unreachable'
        } finally {
          await new Promise((resolve) => globalThis.setTimeout(resolve, 100))
          closed = true
          // eslint-disable-next-line no-unsafe-finally
          throw new Error('cleanup failed')
        }
      },
    })
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const agent = new Agent({ model: new MockMessageModel(), tools: [tool], printer: false })
    const toolUseBlocks = [new ToolUseBlock({ name: 'streamer', toolUseId: 'streamer-1', input: {} })]
    const generator = executor.execute(createOptions(agent, new AbortController().signal), {
      toolUseBlocks,
      toolResultBlocks: [],
      invocationState: {},
      assistantMessage: new Message({ role: 'assistant', content: toolUseBlocks }),
    })

    let next = await generator.next()
    while (!next.done && !(next.value instanceof ToolStreamUpdateEvent)) {
      next = await generator.next()
    }
    await generator.return(undefined as never)
    expect(closed).toBe(false)
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        'tool=<streamer>, error=<cleanup failed> | tool stream cleanup failed after early close'
      )
    )
    expect(closed).toBe(true)
    warn.mockRestore()
  })
})
