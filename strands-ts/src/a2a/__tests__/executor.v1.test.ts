import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { A2AExecutor } from '../executor.js'
import { DefaultRequestHandler, InMemoryTaskStore, RequestContext, ServerCallContext } from '@a2a-js/sdk/server'
import type { AgentExecutionEvent, ExecutionEventBus } from '@a2a-js/sdk/server'
import { RequestMalformedError, toJsonRpcError } from '@a2a-js/sdk/errors'
import { Role, TaskState } from '@a2a-js/sdk'
import type {
  AgentCard,
  Message as A2AMessage,
  Part,
  SendMessageRequest,
  Task,
  TaskArtifactUpdateEvent,
  TaskStatusUpdateEvent,
} from '@a2a-js/sdk'
import {
  dataPart,
  newMessage,
  newRequestContext,
  newTask,
  rawPart,
  textPart,
  urlPart,
} from '../__fixtures__/protocol-v1.js'
import { Agent } from '../../agent/agent.js'
import type { InvokableAgent } from '../../types/agent.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'
import { MockSnapshotStorage } from '../../__fixtures__/mock-storage-provider.js'
import { createMockAgent } from '../../__fixtures__/agent-helpers.js'
import { createMockTool } from '../../__fixtures__/tool-helpers.js'
import { SessionManager } from '../../session/session-manager.js'
import { TextBlock } from '../../types/messages.js'
import { ImageBlock } from '../../types/media.js'
import { ContentBlockEvent, ModelStreamUpdateEvent } from '../../hooks/events.js'
import { AgentResult } from '../../types/agent.js'
import { Interrupt } from '../../interrupt.js'
import { Message } from '../../types/messages.js'
import type { ModelStreamEvent } from '../../models/streaming.js'
import type { JSONValue } from '../../types/json.js'

function createMockEventBus(): ExecutionEventBus & { events: AgentExecutionEvent[] } {
  const events: AgentExecutionEvent[] = []
  return {
    events,
    publish: vi.fn((event) => {
      events.push(event)
    }),
    on: vi.fn().mockReturnThis(),
    off: vi.fn().mockReturnThis(),
    once: vi.fn().mockReturnThis(),
    removeAllListeners: vi.fn().mockReturnThis(),
    finished: vi.fn(),
  }
}

function createRequestContext(text: string, taskId: string = 'task-1'): RequestContext {
  return newRequestContext(newMessage('msg-1', [textPart(text)]), { taskId, contextId: 'ctx-1' })
}

/** The request context of `context` with the stored task the request handler loaded. */
function withTask(context: RequestContext, task: Task): RequestContext {
  return new RequestContext(context.request, context.taskId, context.contextId, context.context, task)
}

const REFUSED_NO_INTERRUPT = 'Message refused: Received interrupt responses but no interrupt is pending'

/** The artifact updates published on the bus, in order. */
function artifactUpdates(eventBus: { events: AgentExecutionEvent[] }): TaskArtifactUpdateEvent[] {
  return eventBus.events.flatMap((event) => (event.kind === 'artifactUpdate' ? [event.data] : []))
}

/** The status updates published on the bus, in order. */
function statusUpdates(eventBus: { events: AgentExecutionEvent[] }): TaskStatusUpdateEvent[] {
  return eventBus.events.flatMap((event) => (event.kind === 'statusUpdate' ? [event.data] : []))
}

/** The state of each status update published on the bus. */
function statesOf(eventBus: { events: AgentExecutionEvent[] }): (TaskState | undefined)[] {
  return statusUpdates(eventBus).map((update) => update.status?.state)
}

/** The parts of an update's status message. */
function statusParts(update: TaskStatusUpdateEvent): Part[] {
  return update.status?.message?.parts ?? []
}

/** The text of every text part of an artifact. */
function textOf(parts: Part[]): string[] {
  return parts.flatMap((part) => (part.content?.$case === 'text' ? [part.content.value] : []))
}

/** The interrupts a parked task advertises in its data part, as a client reads them. */
function advertisedInterrupts(update: TaskStatusUpdateEvent): { interruptId: string }[] {
  const part = statusParts(update).find((candidate) => candidate.content?.$case === 'data')
  return (part?.content?.value as { interrupts: { interruptId: string }[] }).interrupts
}

describe('A2AExecutor', () => {
  describe('execute', () => {
    it('streams text deltas as artifact chunks and publishes completed status', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Agent response' })
      const agent = new Agent({ model, printer: false })
      const executor = new A2AExecutor({ agent })
      const eventBus = createMockEventBus()

      await executor.execute(createRequestContext('Hello agent'), eventBus)

      // First event registers the task with the ResultManager
      expect(eventBus.events[0]).toStrictEqual({
        kind: 'task',
        data: {
          id: 'task-1',
          contextId: 'ctx-1',
          status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: expect.any(String) },
          artifacts: [],
          history: [expect.objectContaining({ messageId: 'msg-1' })],
          metadata: undefined,
        },
      })

      const artifactEvents = artifactUpdates(eventBus)
      const statusEvents = statusUpdates(eventBus)

      // Should have at least 2 artifact events (text delta + lastChunk)
      expect(artifactEvents.length).toBeGreaterThanOrEqual(2)

      // First artifact: text delta, creates new artifact
      expect(artifactEvents[0]).toStrictEqual({
        taskId: 'task-1',
        contextId: 'ctx-1',
        append: false,
        lastChunk: false,
        metadata: undefined,
        artifact: {
          artifactId: expect.any(String),
          name: '',
          description: '',
          parts: [textPart('Agent response')],
          metadata: undefined,
          extensions: [],
        },
      })

      // Last artifact: lastChunk marker, appends to existing artifact
      expect(artifactEvents[artifactEvents.length - 1]).toStrictEqual(
        expect.objectContaining({ append: true, lastChunk: true })
      )

      // All artifact events share the same artifactId
      const artifactId = artifactEvents[0]!.artifact!.artifactId
      for (const event of artifactEvents) {
        expect(event.artifact!.artifactId).toBe(artifactId)
      }

      // Only completed status — no working status (A2A-compliant streaming)
      expect(statusEvents).toStrictEqual([
        {
          taskId: 'task-1',
          contextId: 'ctx-1',
          status: { state: TaskState.TASK_STATE_COMPLETED, message: undefined, timestamp: expect.any(String) },
          metadata: undefined,
        },
      ])
    })

    it('sets append to true for subsequent chunks after the first', async () => {
      const model = new MockMessageModel().addTurn([
        { type: 'textBlock', text: 'First' },
        { type: 'textBlock', text: 'Second' },
      ])
      const agent = new Agent({ model, printer: false })
      const executor = new A2AExecutor({ agent })
      const eventBus = createMockEventBus()

      await executor.execute(createRequestContext('Hello'), eventBus)

      const artifactEvents = artifactUpdates(eventBus)

      // 2 text deltas + 1 lastChunk
      expect(artifactEvents).toHaveLength(3)
      expect(artifactEvents.map((e) => e.append)).toStrictEqual([false, true, true])
      expect(artifactEvents[2]!.lastChunk).toBe(true)
    })

    it('converts A2A parts to content blocks and passes to stream', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Response' })
      const agent = new Agent({ model, printer: false })
      vi.spyOn(agent, 'stream')
      const executor = new A2AExecutor({ agent })
      const eventBus = createMockEventBus()

      const context = newRequestContext(
        newMessage('msg-1', [textPart('Line 1'), urlPart('file://test.txt'), textPart('Line 2')]),
        { taskId: 'task-1', contextId: 'ctx-1' }
      )

      await executor.execute(context, eventBus)

      expect(agent.stream).toHaveBeenCalledWith(
        [new TextBlock('Line 1'), new TextBlock('[File: file (file://test.txt)]'), new TextBlock('Line 2')],
        { invocationState: { a2aRequestContext: context } }
      )
    })

    it('forwards the A2A request context to the agent via invocationState', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Response' })
      const agent = new Agent({ model, printer: false })
      const streamSpy = vi.spyOn(agent, 'stream')
      const executor = new A2AExecutor({ agent })
      const eventBus = createMockEventBus()
      const context = createRequestContext('hello', 'task-42')

      await executor.execute(context, eventBus)

      expect(streamSpy).toHaveBeenCalledTimes(1)
      const [, options] = streamSpy.mock.calls[0]!
      expect(options?.invocationState).toEqual({ a2aRequestContext: context })
    })

    it('re-throws when agent throws, publishing only the initial task event', async () => {
      const model = new MockMessageModel().addTurn(new Error('Agent failed'))
      const agent = new Agent({ model, printer: false })
      const executor = new A2AExecutor({ agent })
      const eventBus = createMockEventBus()

      await expect(executor.execute(createRequestContext('Hello'), eventBus)).rejects.toThrow('Agent failed')

      // Only the initial task registration event is published before the error
      expect(eventBus.events.map((event) => event.kind)).toStrictEqual(['task'])
    })

    // The 1.x SDK reads and writes raw parts with the Node `Buffer` global, which a browser does not have.
    it.skipIf(typeof globalThis.Buffer === 'undefined')(
      'publishes image content blocks as separate file artifacts',
      async () => {
        const imageBytes = new Uint8Array([137, 80, 78, 71])
        const mockAgent: InvokableAgent = {
          id: 'test-agent',
          name: 'Test Agent',
          invoke: vi.fn(),
          async *stream() {
            const agent = createMockAgent()
            // Text delta
            yield new ModelStreamUpdateEvent({
              agent,
              event: { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'Here is the image:' } },
              invocationState: {},
            })
            // Image content block
            yield new ContentBlockEvent({
              agent,
              contentBlock: new ImageBlock({ format: 'png', source: { bytes: imageBytes } }),
              invocationState: {},
            })
            return new AgentResult({
              stopReason: 'endTurn',
              lastMessage: new Message({ role: 'assistant', content: [new TextBlock('Here is the image:')] }),
              invocationState: {},
            })
          },
        }

        const executor = new A2AExecutor({ agentFactory: () => mockAgent })
        const eventBus = createMockEventBus()

        await executor.execute(createRequestContext('Generate an image'), eventBus)

        const artifactEvents = artifactUpdates(eventBus)

        // text delta + image artifact + final text lastChunk = 3
        expect(artifactEvents).toHaveLength(3)

        // First: text delta
        expect(artifactEvents[0]!.artifact!.parts).toStrictEqual([textPart('Here is the image:')])

        // Second: image as file part with its own artifactId
        expect(artifactEvents[1]!.artifact!.artifactId).not.toBe(artifactEvents[0]!.artifact!.artifactId)
        expect(artifactEvents[1]!.lastChunk).toBe(true)
        expect(artifactEvents[1]!.append).toBe(false)
        expect(artifactEvents[1]!.artifact!.parts).toStrictEqual([rawPart(imageBytes, 'image/png')])

        // Third: final text lastChunk
        expect(artifactEvents[2]!.lastChunk).toBe(true)
      }
    )

    it('throws RequestMalformedError when parts produce no content blocks', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Response' })
      const agent = new Agent({ model, printer: false })
      const executor = new A2AExecutor({ agent })
      const eventBus = createMockEventBus()

      const context = newRequestContext(newMessage('msg-1', []), { taskId: 'task-1', contextId: 'ctx-1' })

      await expect(executor.execute(context, eventBus)).rejects.toThrow(RequestMalformedError)
      await expect(executor.execute(context, eventBus)).rejects.toThrow('No content blocks available')
      // On the JSON-RPC wire the refusal is invalid request (-32600), as it is on 0.3.
      const error = await executor.execute(context, eventBus).catch((caught: unknown) => caught)
      expect(toJsonRpcError(error).code).toBe(-32600)
      expect(eventBus.events).toStrictEqual([])
    })
  })

  describe('cancelTask', () => {
    it('throws UnsupportedOperationError', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: '' })
      const agent = new Agent({ model, printer: false })
      const executor = new A2AExecutor({ agent })
      const eventBus = createMockEventBus()

      await expect(executor.cancelTask('task-1', eventBus)).rejects.toThrow('Task cancellation is not supported')
      expect(eventBus.events).toStrictEqual([])
    })
  })
})

// ============================================================================
// Per-context conversation isolation
//
// These tests drive a real Agent (with a deterministic echo model) through a
// single executor across two distinct A2A contextIds, asserting that no
// conversation state leaks between contexts, while a single context still
// accumulates its own history across turns.
// ============================================================================

/**
 * Deterministic, network-free model that echoes the latest user text prefixed
 * with `ECHO[<history-length>]`, so tests can observe per-context history growth.
 */
class EchoModel extends MockMessageModel {
  override async *stream(messages: Message[]): AsyncGenerator<ModelStreamEvent> {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')
    const lastText = lastUser?.content.find((b): b is TextBlock => b.type === 'textBlock')?.text ?? ''
    const reply = `ECHO[${messages.length}]: ${lastText}`
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    yield { type: 'modelContentBlockStartEvent' }
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: reply } }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
  }
}

function makeEchoAgent(): Agent {
  return new Agent({ model: new EchoModel(), printer: false })
}

function ctxRequest(contextId: string, taskId: string, text: string): RequestContext {
  return newRequestContext(newMessage(`msg-${taskId}`, [textPart(text)]), { taskId, contextId })
}

function artifactTexts(eventBus: ReturnType<typeof createMockEventBus>): string[] {
  return artifactUpdates(eventBus).flatMap((update) => textOf(update.artifact?.parts ?? []))
}

describe('A2AExecutor context isolation', () => {
  describe('constructor validation', () => {
    it('throws when neither agent nor agentFactory is provided', () => {
      expect(() => new A2AExecutor()).toThrow("Provide exactly one of 'agent' or 'agentFactory'.")
    })

    it('throws when both agent and agentFactory are provided', () => {
      const agent = new Agent({ model: new MockMessageModel(), printer: false })
      expect(() => new A2AExecutor({ agent, agentFactory: () => agent })).toThrow(
        "Provide exactly one of 'agent' or 'agentFactory'."
      )
    })

    it('throws when maxContexts is less than 1', () => {
      expect(() => new A2AExecutor({ agentFactory: makeEchoAgent, maxContexts: 0 })).toThrow(
        'maxContexts must be at least 1'
      )
    })
  })

  describe('factory mode', () => {
    it('builds one agent per context and reuses it within a context', async () => {
      const built: string[] = []
      const agentsByContext = new Map<string, Agent>()
      const executor = new A2AExecutor({
        agentFactory: (contextId) => {
          built.push(contextId)
          const agent = makeEchoAgent()
          agentsByContext.set(contextId, agent)
          return agent
        },
      })

      await executor.execute(ctxRequest('ctx-A', 'a-1', 'first'), createMockEventBus())
      await executor.execute(ctxRequest('ctx-A', 'a-2', 'second'), createMockEventBus())
      await executor.execute(ctxRequest('ctx-B', 'b-1', 'first'), createMockEventBus())

      // Factory invoked once per distinct context, not per request.
      expect(built).toStrictEqual(['ctx-A', 'ctx-B'])
      // Distinct Agent instances per context.
      expect(agentsByContext.get('ctx-A')).not.toBe(agentsByContext.get('ctx-B'))
    })

    it('isolates history across contexts and continues it within one', async () => {
      const executor = new A2AExecutor({ agentFactory: makeEchoAgent })

      // ctx-A turn 1: just the user message in history -> ECHO[1].
      let bus = createMockEventBus()
      await executor.execute(ctxRequest('ctx-A', 'a-1', 'SECRET-AAAA'), bus)
      expect(artifactTexts(bus).some((t) => t.includes('ECHO[1]:') && t.includes('SECRET-AAAA'))).toBe(true)

      // ctx-A turn 2: history now has user1, assistant1, user2 -> ECHO[3].
      bus = createMockEventBus()
      await executor.execute(ctxRequest('ctx-A', 'a-2', 'again'), bus)
      expect(artifactTexts(bus).some((t) => t.includes('ECHO[3]:'))).toBe(true)

      // ctx-B is independent -> starts fresh, never sees ctx-A's secret.
      bus = createMockEventBus()
      await executor.execute(ctxRequest('ctx-B', 'b-1', 'hello'), bus)
      const textsB = artifactTexts(bus)
      expect(textsB.some((t) => t.includes('ECHO[1]:'))).toBe(true)
      expect(textsB.some((t) => t.includes('SECRET-AAAA'))).toBe(false)
    })

    it('evicts the least-recently-used context beyond maxContexts', async () => {
      const built: string[] = []
      const executor = new A2AExecutor({
        agentFactory: (contextId) => {
          built.push(contextId)
          return makeEchoAgent()
        },
        maxContexts: 2,
      })

      await executor.execute(ctxRequest('ctx-A', 'a-1', 'hi'), createMockEventBus())
      await executor.execute(ctxRequest('ctx-B', 'b-1', 'hi'), createMockEventBus())
      await executor.execute(ctxRequest('ctx-A', 'a-2', 'again'), createMockEventBus()) // touch A
      await executor.execute(ctxRequest('ctx-C', 'c-1', 'hi'), createMockEventBus()) // evicts B

      // B was evicted, so reusing it rebuilds a fresh agent (factory called again for B).
      await executor.execute(ctxRequest('ctx-B', 'b-2', 'hi'), createMockEventBus())
      expect(built).toStrictEqual(['ctx-A', 'ctx-B', 'ctx-C', 'ctx-B'])
    })
  })

  describe('single-agent mode (deprecated)', () => {
    it('isolates history across contexts via snapshot swapping', async () => {
      const executor = new A2AExecutor({ agent: makeEchoAgent() })

      let bus = createMockEventBus()
      await executor.execute(ctxRequest('ctx-A', 'a-1', 'SECRET-AAAA'), bus)
      expect(artifactTexts(bus).some((t) => t.includes('ECHO[1]:') && t.includes('SECRET-AAAA'))).toBe(true)

      // ctx-A continues -> ECHO[3].
      bus = createMockEventBus()
      await executor.execute(ctxRequest('ctx-A', 'a-2', 'again'), bus)
      expect(artifactTexts(bus).some((t) => t.includes('ECHO[3]:'))).toBe(true)

      // ctx-B starts fresh and never sees ctx-A's secret.
      bus = createMockEventBus()
      await executor.execute(ctxRequest('ctx-B', 'b-1', 'hello'), bus)
      const textsB = artifactTexts(bus)
      expect(textsB.some((t) => t.includes('ECHO[1]:'))).toBe(true)
      expect(textsB.some((t) => t.includes('SECRET-AAAA'))).toBe(false)
    })

    it('throws when a single agent has a sessionManager', () => {
      const agent = makeEchoAgent()
      ;(agent as unknown as { sessionManager: unknown }).sessionManager = {}
      expect(() => new A2AExecutor({ agent })).toThrow('sessionManager is not supported')
    })
  })

  describe('interrupts', () => {
    function interruptingAgent(interrupts?: Interrupt[]): InvokableAgent {
      return {
        id: 'test-agent',
        name: 'Test Agent',
        invoke: vi.fn(),
        // An agent that stops on an interrupt emits no stream events, only the result.
        // eslint-disable-next-line require-yield
        async *stream() {
          return new AgentResult({
            stopReason: 'interrupt',
            lastMessage: new Message({ role: 'assistant', content: [new TextBlock('')] }),
            invocationState: {},
            ...(interrupts !== undefined && { interrupts }),
          })
        },
      }
    }

    async function runInterrupting(interrupts?: Interrupt[]) {
      const executor = new A2AExecutor({ agentFactory: () => interruptingAgent(interrupts) })
      const eventBus = createMockEventBus()
      await executor.execute(createRequestContext('create the spring campaign'), eventBus)
      return statusUpdates(eventBus)
    }

    it('parks the task instead of reporting it completed', async () => {
      const statuses = await runInterrupting([new Interrupt({ id: 'int-1', name: 'approve', source: 'tool' })])

      expect(statuses.map((event) => event.status?.state)).toStrictEqual([TaskState.TASK_STATE_INPUT_REQUIRED])
    })

    it('advertises each interrupt id so a client can answer it', async () => {
      const statuses = await runInterrupting([
        new Interrupt({ id: 'int-1', name: 'approve', reason: { campaign: 'spring' }, source: 'tool' }),
        new Interrupt({ id: 'int-2', name: 'confirm', source: 'tool' }),
      ])

      const dataParts = statusParts(statuses[0]!).filter((part) => part.content?.$case === 'data')
      expect(dataParts).toHaveLength(1)
      expect(dataParts[0]).toStrictEqual(
        dataPart({
          interrupts: [
            { interruptId: 'int-1', name: 'approve', reason: { campaign: 'spring' } },
            { interruptId: 'int-2', name: 'confirm', reason: null },
          ],
        })
      )
      expect(statusParts(statuses[0]!)[0]).toStrictEqual(
        textPart('Agent requires input:\n- approve: {"campaign":"spring"}\n- confirm')
      )
    })

    it('keeps the human-readable text part first', async () => {
      const statuses = await runInterrupting([
        new Interrupt({ id: 'int-1', name: 'approve', reason: 'needs sign-off', source: 'tool' }),
      ])

      expect(statusParts(statuses[0]!)[0]).toStrictEqual(textPart('Agent requires input:\n- approve: "needs sign-off"'))
    })

    it.each([
      { desc: 'a BigInt reason as a string', reason: 10n, wire: '10', text: 'Agent requires input:\n- approve: "10"' },
      { desc: 'a function reason as null', reason: () => 'x', wire: null, text: 'Agent requires input:\n- approve' },
      { desc: 'NaN as a string', reason: NaN, wire: 'NaN', text: 'Agent requires input:\n- approve: "NaN"' },
      {
        desc: 'Infinity as a string',
        reason: Infinity,
        wire: 'Infinity',
        text: 'Agent requires input:\n- approve: "Infinity"',
      },
      {
        desc: '-Infinity as a string',
        reason: -Infinity,
        wire: '-Infinity',
        text: 'Agent requires input:\n- approve: "-Infinity"',
      },
      {
        desc: 'a structured reason with its shape intact',
        reason: { limit: Infinity, note: 'cap' },
        wire: { limit: Infinity, note: 'cap' },
        text: 'Agent requires input:\n- approve: {"limit":null,"note":"cap"}',
      },
    ])('advertises $desc', async ({ reason, wire, text }) => {
      const statuses = await runInterrupting([
        new Interrupt({ id: 'int-1', name: 'approve', reason: reason as unknown as JSONValue, source: 'tool' }),
      ])

      expect(statusParts(statuses[0]!)).toStrictEqual([
        textPart(text),
        dataPart({ interrupts: [{ interruptId: 'int-1', name: 'approve', reason: wire }] }),
      ])
    })

    it.each([
      { desc: 'an empty interrupt list', interrupts: [] },
      { desc: 'no interrupt list', interrupts: undefined },
    ])('still parks the task when the result has $desc', async ({ interrupts }) => {
      const statuses = await runInterrupting(interrupts)

      expect(statuses.map((event) => event.status?.state)).toStrictEqual([TaskState.TASK_STATE_INPUT_REQUIRED])
      expect(statusParts(statuses[0]!)).toStrictEqual([textPart('Agent requires additional input to continue')])
    })

    it('reports a normal completion as completed', async () => {
      const executor = new A2AExecutor({ agentFactory: () => makeEchoAgent() })
      const eventBus = createMockEventBus()

      await executor.execute(createRequestContext('hello'), eventBus)

      expect(statesOf(eventBus)).toStrictEqual([TaskState.TASK_STATE_COMPLETED])
    })

    it('advertises the id a real agent is actually waiting on', async () => {
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'createCampaign', toolUseId: 'tool-1', input: {} })
        .addTurn({ type: 'textBlock', text: 'Campaign is live.' })
      const tool = createMockTool('createCampaign', (context) => {
        context.interrupt({ name: 'approveCampaign', reason: { campaign: 'spring-launch' } })
      })
      const agent = new Agent({ model, tools: [tool], printer: false })

      const executor = new A2AExecutor({ agentFactory: () => agent })
      const eventBus = createMockEventBus()
      await executor.execute(createRequestContext('create the spring-launch campaign'), eventBus)

      const statuses = statusUpdates(eventBus)
      expect(statesOf(eventBus)).toStrictEqual([TaskState.TASK_STATE_INPUT_REQUIRED])

      // The interrupts reach the client only in the status message, never as an artifact.
      expect(eventBus.events.map((event) => event.kind)).toStrictEqual(['task', 'statusUpdate'])

      // Read the advertised interrupts the way a client would, with no access to server internals.
      const advertised = advertisedInterrupts(statuses[0]!)

      // The advertised id must be the one the agent parked, or the client cannot answer it.
      const parked = (agent as unknown as { _interruptState: { interrupts: Record<string, unknown> } })._interruptState
      expect(Object.keys(parked.interrupts)).toStrictEqual([advertised[0]!.interruptId])
    })

    beforeEach(() => {
      resumedWith.length = 0
    })

    function resumeContext(interruptId: string, response: unknown): RequestContext {
      return newRequestContext(
        newMessage('msg-2', [dataPart({ interruptResponse: { interruptId, response } } as JSONValue)]),
        { taskId: 'task-1', contextId: 'ctx-1' }
      )
    }

    /** Records what the paused tool receives when it resumes, so the payload can be asserted. */
    const resumedWith: unknown[] = []

    function campaignAgent(): Agent {
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'createCampaign', toolUseId: 'tool-1', input: {} })
        .addTurn({ type: 'textBlock', text: 'Campaign is live.' })
      const tool = createMockTool('createCampaign', (context) => {
        const approval = context.interrupt({ name: 'approveCampaign', reason: { campaign: 'spring-launch' } })
        resumedWith.push(approval)
      })
      return new Agent({ model, tools: [tool], printer: false })
    }

    /** Runs the first turn and returns the interrupt id a client would read off the wire. */
    async function parkAndReadId(executor: A2AExecutor): Promise<string> {
      const eventBus = createMockEventBus()
      await executor.execute(createRequestContext('create the spring-launch campaign'), eventBus)
      return advertisedInterrupts(statusUpdates(eventBus)[0]!)[0]!.interruptId
    }

    it.each([
      ['factory', (): A2AExecutor => new A2AExecutor({ agentFactory: () => campaignAgent() })],
      ['single-agent', (): A2AExecutor => new A2AExecutor({ agent: campaignAgent() })],
    ])('completes the round trip when the advertised id is answered (%s mode)', async (_mode, createExecutor) => {
      const executor = createExecutor()
      const interruptId = await parkAndReadId(executor)

      const eventBus = createMockEventBus()
      await executor.execute(resumeContext(interruptId, { approved: true }), eventBus)

      expect(statesOf(eventBus)).toStrictEqual([TaskState.TASK_STATE_COMPLETED])

      // The paused tool resumed with the client's answer, not merely with the task marked done.
      expect(resumedWith).toStrictEqual([{ approved: true }])
    })

    it('resumes an interrupt that a new agent restores from its session', async () => {
      const storage = new MockSnapshotStorage()
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'createCampaign', toolUseId: 'tool-1', input: {} })
        .addTurn({ type: 'textBlock', text: 'Campaign is live.' })
      const tool = createMockTool('createCampaign', (context) => {
        resumedWith.push(context.interrupt({ name: 'approveCampaign' }))
      })
      // A new executor per request stands in for a server restart.
      const createExecutor = (): A2AExecutor =>
        new A2AExecutor({
          agentFactory: (contextId) =>
            new Agent({
              model,
              tools: [tool],
              printer: false,
              sessionManager: new SessionManager({ sessionId: contextId, storage: { snapshot: storage } }),
            }),
        })
      const interruptId = await parkAndReadId(createExecutor())

      const eventBus = createMockEventBus()
      await createExecutor().execute(resumeContext(interruptId, { approved: true }), eventBus)

      expect(statesOf(eventBus)).toStrictEqual([TaskState.TASK_STATE_COMPLETED])
      expect(resumedWith).toStrictEqual([{ approved: true }])
    })

    it('refuses an id the agent is not waiting on and still accepts the right one', async () => {
      const executor = new A2AExecutor({ agentFactory: () => campaignAgent() })
      const interruptId = await parkAndReadId(executor)

      await expect(
        executor.execute(resumeContext('guessed-id', { approved: true }), createMockEventBus())
      ).rejects.toThrow('No pending interrupt matches id(s): guessed-id')

      // The refused answer must not have consumed the interrupt.
      const eventBus = createMockEventBus()
      await executor.execute(resumeContext(interruptId, { approved: true }), eventBus)
      expect(statesOf(eventBus)).toStrictEqual([TaskState.TASK_STATE_COMPLETED])
    })

    it('refuses an answer on a new task, publishing only the initial task event', async () => {
      const executor = new A2AExecutor({ agentFactory: () => campaignAgent() })
      await parkAndReadId(executor)

      const eventBus = createMockEventBus()
      await expect(executor.execute(resumeContext('guessed-id', { approved: true }), eventBus)).rejects.toThrow(
        'No pending interrupt matches id(s): guessed-id'
      )

      expect(eventBus.events.map((event) => event.kind)).toStrictEqual(['task'])
    })

    it('refuses a second answer sent while the first resumes the task, without parking the task again', async () => {
      const executor = new A2AExecutor({ agentFactory: () => campaignAgent() })
      const interruptId = await parkAndReadId(executor)
      // The request handler loaded the task for both answers while it still waited.
      const task: Task = newTask('task-1', 'ctx-1', TaskState.TASK_STATE_INPUT_REQUIRED)
      const firstBus = createMockEventBus()
      const secondBus = createMockEventBus()

      await Promise.all([
        executor.execute(withTask(resumeContext(interruptId, { approved: true }), task), firstBus),
        executor.execute(withTask(resumeContext(interruptId, { approved: false }), task), secondBus),
      ])

      expect(firstBus.events.at(-1)).toMatchObject({
        kind: 'statusUpdate',
        data: { status: { state: TaskState.TASK_STATE_COMPLETED } },
      })
      expect(secondBus.events).toStrictEqual([
        {
          kind: 'message',
          data: newMessage(expect.any(String), [textPart(REFUSED_NO_INTERRUPT)], {
            role: Role.ROLE_AGENT,
            taskId: 'task-1',
            contextId: 'ctx-1',
          }),
        },
      ])
      expect(resumedWith).toStrictEqual([{ approved: true }])
    })

    it('refuses an answer with a plain message when the server no longer holds the interrupt', async () => {
      const executor = new A2AExecutor({ agentFactory: () => campaignAgent(), maxContexts: 1 })
      const interruptId = await parkAndReadId(executor)
      // A request on another context evicts ctx-1, so its next agent is built without the parked interrupt.
      await executor.execute(
        newRequestContext(newMessage('msg-3', [textPart('hi')]), { taskId: 'task-2', contextId: 'ctx-2' }),
        createMockEventBus()
      )
      // The task store still holds the task as waiting.
      const task: Task = newTask('task-1', 'ctx-1', TaskState.TASK_STATE_INPUT_REQUIRED)
      const eventBus = createMockEventBus()

      await executor.execute(withTask(resumeContext(interruptId, { approved: true }), task), eventBus)

      expect(eventBus.events).toStrictEqual([
        {
          kind: 'message',
          data: newMessage(expect.any(String), [textPart(REFUSED_NO_INTERRUPT)], {
            role: Role.ROLE_AGENT,
            taskId: 'task-1',
            contextId: 'ctx-1',
          }),
        },
      ])
      expect(resumedWith).toStrictEqual([])
    })

    it('rethrows a failed run even when the task was waiting for input', async () => {
      const model = new MockMessageModel().addTurn(new Error('Agent failed'))
      const executor = new A2AExecutor({ agentFactory: () => new Agent({ model, printer: false }) })
      const task: Task = newTask('task-1', 'ctx-1', TaskState.TASK_STATE_INPUT_REQUIRED)

      await expect(
        executor.execute(withTask(createRequestContext('Hello'), task), createMockEventBus())
      ).rejects.toThrow('Agent failed')
    })

    it('rethrows an A2AError raised by the run instead of refusing the message', async () => {
      const agent: InvokableAgent = {
        id: 'failing-agent',
        name: 'Failing Agent',
        invoke: vi.fn(),
        // eslint-disable-next-line require-yield
        async *stream() {
          throw new RequestMalformedError('Bad tool input')
        },
      }
      const executor = new A2AExecutor({ agentFactory: () => agent })
      const task: Task = newTask('task-1', 'ctx-1', TaskState.TASK_STATE_INPUT_REQUIRED)
      const eventBus = createMockEventBus()

      await expect(executor.execute(withTask(createRequestContext('Hello'), task), eventBus)).rejects.toThrow(
        'Bad tool input'
      )

      // The task moves to working by a task event, since a stream must open with one.
      expect(eventBus.events).toStrictEqual([
        {
          kind: 'task',
          data: {
            ...newTask('task-1', 'ctx-1', TaskState.TASK_STATE_WORKING),
            status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: expect.any(String) },
          },
        },
      ])
    })

    it('refuses a null response', async () => {
      const executor = new A2AExecutor({ agentFactory: () => campaignAgent() })
      const interruptId = await parkAndReadId(executor)

      await expect(executor.execute(resumeContext(interruptId, null), createMockEventBus())).rejects.toThrow(
        `Interrupt response for '${interruptId}' must provide a non-null 'response'`
      )
    })

    it('refuses a fresh conversational turn while the task is parked', async () => {
      const executor = new A2AExecutor({ agentFactory: () => campaignAgent() })
      await parkAndReadId(executor)

      await expect(executor.execute(createRequestContext('never mind'), createMockEventBus())).rejects.toThrow(
        'Task is awaiting an interrupt response and cannot accept a new message'
      )
    })

    it('refuses interrupt responses when nothing is pending', async () => {
      const executor = new A2AExecutor({ agentFactory: () => campaignAgent() })

      await expect(executor.execute(resumeContext('int-1', { approved: true }), createMockEventBus())).rejects.toThrow(
        'Received interrupt responses but no interrupt is pending'
      )
    })

    it('refuses an interrupt id that only exists on Object.prototype', async () => {
      onTestFinished(() => {
        delete (Object.prototype as { response?: unknown }).response
      })
      const executor = new A2AExecutor({ agentFactory: () => campaignAgent() })
      await parkAndReadId(executor)

      await expect(
        executor.execute(resumeContext('__proto__', { approved: true }), createMockEventBus())
      ).rejects.toThrow('No pending interrupt matches id(s): __proto__')
      expect(({} as { response?: unknown }).response).toBeUndefined()
    })

    it('leaves an ordinary data part on the generic content path', async () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'ok' })
      const agent = new Agent({ model, printer: false })
      vi.spyOn(agent, 'stream')
      const executor = new A2AExecutor({ agent })

      await executor.execute(
        newRequestContext(newMessage('msg-1', [dataPart({ campaign: 'spring', budget: 100 })]), {
          taskId: 'task-1',
          contextId: 'ctx-1',
        }),
        createMockEventBus()
      )

      expect(agent.stream).toHaveBeenCalledWith(
        [new TextBlock('[Structured Data]\n' + JSON.stringify({ campaign: 'spring', budget: 100 }, null, 2))],
        expect.anything()
      )
    })

    describe('behind the A2A request handler', () => {
      const card: AgentCard = {
        name: 'Campaign Agent',
        description: '',
        version: '0.0.1',
        supportedInterfaces: [],
        provider: undefined,
        defaultInputModes: ['text/plain'],
        defaultOutputModes: ['text/plain'],
        skills: [],
        capabilities: { streaming: true, extensions: [] },
        securitySchemes: {},
        securityRequirements: [],
        signatures: [],
      }

      function userMessage(messageId: string, parts: Part[], taskId?: string): A2AMessage {
        return newMessage(messageId, parts, { contextId: 'ctx-1', ...(taskId !== undefined && { taskId }) })
      }

      function request(message: A2AMessage, returnImmediately = false): SendMessageRequest {
        return {
          tenant: '',
          message,
          configuration: { acceptedOutputModes: [], taskPushNotificationConfig: undefined, returnImmediately },
          metadata: undefined,
        }
      }

      function answer(interruptId: string, response: unknown): Part {
        return dataPart({ interruptResponse: { interruptId, response } } as JSONValue)
      }

      /** Sends the first turn, which parks the task on the campaign approval. */
      async function park(handler: DefaultRequestHandler): Promise<Task> {
        const text = 'create the spring-launch campaign'
        return (await handler.sendMessage(
          request(userMessage('msg-1', [textPart(text)])),
          new ServerCallContext()
        )) as Task
      }

      /** The data parts of a parked task's status message, read the way a client would. */
      function advertisement(task: Task): Part[] {
        return (task.status?.message?.parts ?? []).filter((part) => part.content?.$case === 'data')
      }

      function advertisedId(task: Task): string {
        const [part] = advertisement(task)
        return (part!.content!.value as { interrupts: { interruptId: string }[] }).interrupts[0]!.interruptId
      }

      /** Builds a handler whose first run holds the context until the test finishes. */
      async function createBusyHandler(): Promise<DefaultRequestHandler> {
        let finishRun!: () => void
        const runCanFinish = new Promise<void>((resolve) => {
          finishRun = resolve
        })
        onTestFinished(() => finishRun())
        const agent: InvokableAgent = {
          id: 'busy-agent',
          name: 'Busy Agent',
          invoke: vi.fn(),
          // eslint-disable-next-line require-yield
          async *stream() {
            await runCanFinish
            return new AgentResult({
              stopReason: 'endTurn',
              lastMessage: new Message({ role: 'assistant', content: [new TextBlock('done')] }),
              invocationState: {},
            })
          },
        }
        const handler = new DefaultRequestHandler(
          card,
          new InMemoryTaskStore(),
          new A2AExecutor({ agentFactory: () => agent })
        )
        await handler.sendMessage(request(userMessage('msg-1', [textPart('first')]), true), new ServerCallContext())
        return handler
      }

      it.each([
        ['an unknown id', (_interruptId: string) => [answer('guessed-id', { approved: true })]],
        ['a null response', (interruptId: string) => [answer(interruptId, null)]],
        ['a duplicate answer', (interruptId: string) => [answer(interruptId, true), answer(interruptId, false)]],
        ['a new conversational turn', (_interruptId: string): Part[] => [textPart('never mind')]],
      ])('keeps the task answerable after refusing %s', async (_refusal, refusedParts) => {
        const handler = new DefaultRequestHandler(
          card,
          new InMemoryTaskStore(),
          new A2AExecutor({ agentFactory: () => campaignAgent() })
        )
        const parked = await park(handler)
        const interruptId = advertisedId(parked)

        const refused = (await handler.sendMessage(
          request(userMessage('msg-2', refusedParts(interruptId), parked.id)),
          new ServerCallContext()
        )) as Task
        expect(refused.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED)
        expect(refused.status?.message).toMatchObject({
          role: Role.ROLE_AGENT,
          taskId: parked.id,
          contextId: 'ctx-1',
          parts: [textPart(expect.stringMatching(/^Message refused: /)), ...advertisement(parked)],
        })

        const resumed = (await handler.sendMessage(
          request(userMessage('msg-3', [answer(interruptId, { approved: true })], parked.id)),
          new ServerCallContext()
        )) as Task
        expect(resumed.status?.state).toBe(TaskState.TASK_STATE_COMPLETED)
        expect(resumedWith).toStrictEqual([{ approved: true }])
      })

      it('keeps the task history when an answer resumes it', async () => {
        const taskStore = new InMemoryTaskStore()
        const handler = new DefaultRequestHandler(
          card,
          taskStore,
          new A2AExecutor({ agentFactory: () => campaignAgent() })
        )
        const parked = await park(handler)

        const stream = handler.sendMessageStream(
          request(userMessage('msg-2', [answer(advertisedId(parked), { approved: true })], parked.id)),
          new ServerCallContext()
        )
        expect((await stream.next()).value).toMatchObject({
          payload: { $case: 'task', value: { status: { state: TaskState.TASK_STATE_WORKING } } },
        })
        for await (const _event of stream) {
          // Drain the stream so the run has finished when the store is read.
        }

        const stored = await taskStore.load(parked.id, new ServerCallContext())
        expect(stored?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED)
        expect(stored?.history.map((message) => message.messageId)).toStrictEqual([
          'msg-1',
          parked.status?.message?.messageId,
          'msg-2',
        ])
      })

      it('streams a refusal of a parked task, opening with the task', async () => {
        const handler = new DefaultRequestHandler(
          card,
          new InMemoryTaskStore(),
          new A2AExecutor({ agentFactory: () => campaignAgent() })
        )
        const parked = await park(handler)

        const kinds: (string | undefined)[] = []
        for await (const event of handler.sendMessageStream(
          request(userMessage('msg-2', [textPart('never mind')], parked.id)),
          new ServerCallContext()
        )) {
          kinds.push(event.payload?.$case)
        }

        expect(kinds).toStrictEqual(['task', 'statusUpdate'])
      })

      it('acknowledges a new message while an earlier run holds the context', async () => {
        const handler = await createBusyHandler()
        const message = userMessage('msg-2', [textPart('second')])

        let acknowledgement: Task | A2AMessage | undefined
        void handler.sendMessage(request(message, true), new ServerCallContext()).then((result) => {
          acknowledgement = result
        })

        await expect.poll(() => acknowledgement).toBeDefined()
        expect(acknowledgement).toMatchObject({
          contextId: 'ctx-1',
          status: { state: TaskState.TASK_STATE_WORKING },
          history: [{ messageId: message.messageId }],
        })
      })

      it('streams the task event first while an earlier run holds the context', async () => {
        const handler = await createBusyHandler()
        const stream = handler.sendMessageStream(
          request(userMessage('msg-2', [textPart('second')])),
          new ServerCallContext()
        )

        let firstEvent: unknown
        void stream.next().then((result) => {
          firstEvent = result.value
        })

        await expect.poll(() => firstEvent).toBeDefined()
        expect(firstEvent).toMatchObject({
          payload: { $case: 'task', value: { contextId: 'ctx-1', status: { state: TaskState.TASK_STATE_WORKING } } },
        })
      })
    })
  })
})
