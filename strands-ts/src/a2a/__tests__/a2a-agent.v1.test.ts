import { describe, expect, it, vi, beforeEach } from 'vitest'
import { A2AAgent } from '../a2a-agent.js'
import { A2AStreamUpdateEvent, A2AResultEvent } from '../events.js'
import { Role, TaskState } from '@a2a-js/sdk'
import type { AgentCard, Part, StreamResponse } from '@a2a-js/sdk'
import { TextBlock, Message } from '../../types/messages.js'
import type { InvokeArgs } from '../../types/agent.js'
import { dataPart, newMessage, newTask, textPart, urlPart } from '../__fixtures__/protocol-v1.js'

// Mock the A2A SDK client
const mockSendMessageStream = vi.fn()
const mockGetAgentCard = vi.fn()
const mockCreateFromAgentCard = vi.fn()
const mockResolve = vi.fn()

vi.mock('@a2a-js/sdk/client', () => ({
  ClientFactory: class MockClientFactory {
    constructor(readonly options?: unknown) {}
    async createFromUrl(): Promise<never> {
      throw new Error('Strands resolves the card and calls createFromAgentCard')
    }
    async createFromAgentCard(...args: unknown[]): Promise<{
      sendMessageStream: typeof mockSendMessageStream
      getAgentCard: typeof mockGetAgentCard
    }> {
      mockCreateFromAgentCard(this, ...args)
      return {
        sendMessageStream: mockSendMessageStream,
        getAgentCard: mockGetAgentCard,
      }
    }
  },
  ClientFactoryOptions: {
    default: { transports: [] },
    createFrom: (original: object, overrides: object) => ({ ...original, ...overrides }),
  },
  DefaultAgentCardResolver: class {
    constructor(readonly options: unknown) {}
    async resolve(...args: unknown[]): Promise<AgentCard> {
      mockResolve(this.options, ...args)
      return mockAgentCard
    }
  },
  JsonRpcTransportFactory: class {
    constructor(readonly options: unknown) {}
  },
  RestTransportFactory: class {
    constructor(readonly options: unknown) {}
  },
}))

const mockAgentCard: AgentCard = {
  name: 'Remote Agent',
  description: 'A remote agent for testing',
  version: '1.0.0',
  supportedInterfaces: [
    { url: 'http://localhost:9000', protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '1.0' },
  ],
  provider: undefined,
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain'],
  skills: [],
  capabilities: { extensions: [] },
  securitySchemes: {},
  securityRequirements: [],
  signatures: [],
}

function agentMessage(parts: Part[]): StreamResponse {
  return { payload: { $case: 'message', value: newMessage('msg-1', parts, { role: Role.ROLE_AGENT }) } }
}

function taskEvent(state: TaskState, texts: string[][] = [], statusText?: string): StreamResponse {
  const task = newTask(
    'task-1',
    'ctx-1',
    state,
    statusText === undefined ? undefined : newMessage('msg-2', [textPart(statusText)], { role: Role.ROLE_AGENT })
  )
  task.artifacts = texts.map((parts, index) => ({
    artifactId: `art-${index + 1}`,
    name: '',
    description: '',
    parts: parts.map((text) => textPart(text)),
    metadata: undefined,
    extensions: [],
  }))
  return { payload: { $case: 'task', value: task } }
}

function artifactEvent(text: string, append: boolean, lastChunk: boolean): StreamResponse {
  return {
    payload: {
      $case: 'artifactUpdate',
      value: {
        taskId: 'task-1',
        contextId: 'ctx-1',
        artifact: {
          artifactId: 'art-1',
          name: '',
          description: '',
          parts: [textPart(text)],
          metadata: undefined,
          extensions: [],
        },
        append,
        lastChunk,
        metadata: undefined,
      },
    },
  }
}

function statusEvent(state: TaskState, statusText?: string): StreamResponse {
  return {
    payload: {
      $case: 'statusUpdate',
      value: {
        taskId: 'task-1',
        contextId: 'ctx-1',
        status: {
          state,
          message:
            statusText === undefined
              ? undefined
              : newMessage('msg-1', [textPart(statusText)], { role: Role.ROLE_AGENT }),
          timestamp: undefined,
        },
        metadata: undefined,
      },
    },
  }
}

function createMockTaskResponse(): StreamResponse {
  return taskEvent(TaskState.TASK_STATE_COMPLETED, [['Agent response']])
}

async function* mockStream(...events: unknown[]): AsyncGenerator<unknown, void, undefined> {
  for (const event of events) {
    yield event
  }
}

async function collectStream(
  gen: AsyncGenerator<unknown, unknown, undefined>
): Promise<{ events: unknown[]; result: unknown }> {
  const events: unknown[] = []
  let next = await gen.next()
  while (!next.done) {
    events.push(next.value)
    next = await gen.next()
  }
  return { events, result: next.value }
}

describe('A2AAgent', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetAgentCard.mockResolvedValue(mockAgentCard)
    mockSendMessageStream.mockReturnValue(mockStream(createMockTaskResponse()))
  })

  describe('identity properties', () => {
    it('defaults id to the URL when not provided', () => {
      const agent = new A2AAgent({ url: 'http://localhost:9000' })
      expect(agent.id).toBe('http://localhost:9000')
    })

    it('uses provided id from config', () => {
      const agent = new A2AAgent({ url: 'http://localhost:9000', id: 'custom-id' })
      expect(agent.id).toBe('custom-id')
    })

    it('uses provided name and description from config', () => {
      const agent = new A2AAgent({ url: 'http://localhost:9000', name: 'My Agent', description: 'Does things' })
      expect(agent.name).toBe('My Agent')
      expect(agent.description).toBe('Does things')
    })

    it('has undefined name and description when not provided in config', () => {
      const agent = new A2AAgent({ url: 'http://localhost:9000' })
      expect(agent.name).toBeUndefined()
      expect(agent.description).toBeUndefined()
    })

    it('populates name and description from agent card on first connection', async () => {
      const agent = new A2AAgent({ url: 'http://localhost:9000' })
      expect(agent.name).toBeUndefined()
      expect(agent.description).toBeUndefined()

      await agent.invoke('Hello')

      expect(agent.name).toBe('Remote Agent')
      expect(agent.description).toBe('A remote agent for testing')
    })

    it('does not overwrite config-provided name and description with agent card values', async () => {
      const agent = new A2AAgent({
        url: 'http://localhost:9000',
        name: 'Custom Name',
        description: 'Custom description',
      })

      await agent.invoke('Hello')

      expect(agent.name).toBe('Custom Name')
      expect(agent.description).toBe('Custom description')
    })
  })

  describe('invoke', () => {
    it('returns AgentResult with response text', async () => {
      const agent = new A2AAgent({ url: 'http://localhost:9000' })

      const result = await agent.invoke('Hello')

      expect(result.stopReason).toBe('endTurn')
      expect(result.lastMessage.role).toBe('assistant')
      expect(result.lastMessage.content).toHaveLength(1)
      expect(result.lastMessage.content[0]).toBeInstanceOf(TextBlock)
      expect((result.lastMessage.content[0] as TextBlock).text).toBe('Agent response')
    })

    it.each([
      { desc: 'string', args: 'Hello from string', expectedText: 'Hello from string' },
      { desc: 'ContentBlock[]', args: [new TextBlock('Hello from blocks')], expectedText: 'Hello from blocks' },
      { desc: 'ContentBlockData[]', args: [{ text: 'Hello from data' }], expectedText: 'Hello from data' },
      {
        desc: 'multiple ContentBlocks joined with newline',
        args: [new TextBlock('Line 1'), new TextBlock('Line 2')],
        expectedText: 'Line 1\nLine 2',
      },
      {
        desc: 'Message[] (last user message)',
        args: [
          new Message({ role: 'user', content: [new TextBlock('First')] }),
          new Message({ role: 'assistant', content: [new TextBlock('Response')] }),
          new Message({ role: 'user', content: [new TextBlock('Second')] }),
        ],
        expectedText: 'Second',
      },
      {
        desc: 'MessageData[] (plain objects)',
        args: [{ role: 'user', content: [{ text: 'From plain data' }] }],
        expectedText: 'From plain data',
      },
      {
        desc: 'Message[] with no user messages',
        args: [new Message({ role: 'assistant', content: [new TextBlock('No user')] })],
        expectedText: '',
      },
      { desc: 'empty array', args: [] as TextBlock[], expectedText: '' },
    ])('sends correct parts for $desc input', async ({ args, expectedText }) => {
      const agent = new A2AAgent({ url: 'http://localhost:9000' })

      await agent.invoke(args as InvokeArgs)

      expect(mockSendMessageStream).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.objectContaining({
            parts: [textPart(expectedText)],
          }),
        })
      )
    })

    it('auto-connects on first invoke', async () => {
      const agent = new A2AAgent({ url: 'http://localhost:9000' })
      await agent.invoke('Hello')
      expect(mockGetAgentCard).toHaveBeenCalledOnce()
    })

    it('uses custom clientFactory when provided', async () => {
      const customSendMessageStream = vi.fn().mockReturnValue(mockStream(createMockTaskResponse()))
      const customGetAgentCard = vi.fn().mockResolvedValue(mockAgentCard)
      const customCreateFromUrl = vi.fn().mockResolvedValue({
        sendMessageStream: customSendMessageStream,
        getAgentCard: customGetAgentCard,
      })
      const customFactory = { createFromUrl: customCreateFromUrl }

      const agent = new A2AAgent({
        url: 'http://localhost:9000',
        clientFactory: customFactory as never,
      })

      await agent.invoke('Hello')

      expect(customCreateFromUrl).toHaveBeenCalledWith('http://localhost:9000', undefined)
      expect(mockCreateFromAgentCard).not.toHaveBeenCalled()
      expect(customGetAgentCard).toHaveBeenCalledOnce()
      expect(customSendMessageStream).toHaveBeenCalledOnce()
      // Default mock should not have been called
      expect(mockSendMessageStream).not.toHaveBeenCalled()
    })
  })

  describe('stream', () => {
    it('yields A2AStreamUpdateEvent for each A2A event and A2AResultEvent at the end', async () => {
      const task = createMockTaskResponse()
      mockSendMessageStream.mockReturnValue(mockStream(task))

      const agent = new A2AAgent({ url: 'http://localhost:9000' })
      const { events, result } = await collectStream(agent.stream('Hello'))

      expect(events).toHaveLength(2)
      expect(events[0]).toBeInstanceOf(A2AStreamUpdateEvent)
      expect((events[0] as A2AStreamUpdateEvent).event).toStrictEqual(task)
      expect(events[1]).toBeInstanceOf(A2AResultEvent)
      expect((result as { stopReason: string }).stopReason).toBe('endTurn')
    })

    it('yields multiple A2AStreamUpdateEvents for streamed artifact chunks', async () => {
      mockSendMessageStream.mockReturnValue(
        mockStream(
          artifactEvent('Hello ', false, false),
          artifactEvent('World', true, true),
          statusEvent(TaskState.TASK_STATE_COMPLETED, 'Final answer')
        )
      )
      const agent = new A2AAgent({ url: 'http://localhost:9000' })
      const { events } = await collectStream(agent.stream('Hello'))

      // 3 A2AStreamUpdateEvents + 1 A2AResultEvent
      expect(events).toHaveLength(4)
      expect(events[0]).toBeInstanceOf(A2AStreamUpdateEvent)
      expect(events[1]).toBeInstanceOf(A2AStreamUpdateEvent)
      expect(events[2]).toBeInstanceOf(A2AStreamUpdateEvent)
      expect(events[3]).toBeInstanceOf(A2AResultEvent)

      // Final result built from last complete event (status update with completed state)
      const resultEvent = events[3] as A2AResultEvent
      expect((resultEvent.result.lastMessage.content[0] as TextBlock).text).toBe('Final answer')
    })

    it('falls back to the accumulated artifact text when the last event carries none', async () => {
      mockSendMessageStream.mockReturnValue(
        mockStream(
          artifactEvent('Hello ', false, false),
          artifactEvent('World', true, false),
          statusEvent(TaskState.TASK_STATE_WORKING)
        )
      )
      const agent = new A2AAgent({ url: 'http://localhost:9000' })

      const result = await agent.invoke('Hello')

      expect((result.lastMessage.content[0] as TextBlock).text).toBe('Hello World')
    })

    it('yields A2AStreamUpdateEvent for Message response', async () => {
      mockSendMessageStream.mockReturnValue(mockStream(agentMessage([textPart('Direct response')])))

      const agent = new A2AAgent({ url: 'http://localhost:9000' })
      const { events } = await collectStream(agent.stream('Hello'))

      expect(events).toHaveLength(2)
      expect(events[0]).toBeInstanceOf(A2AStreamUpdateEvent)
      expect((events[0] as A2AStreamUpdateEvent).event.payload?.$case).toBe('message')

      const resultEvent = events[1] as A2AResultEvent
      expect((resultEvent.result.lastMessage.content[0] as TextBlock).text).toBe('Direct response')
    })

    it('builds result from a status update with completed state', async () => {
      mockSendMessageStream.mockReturnValue(mockStream(statusEvent(TaskState.TASK_STATE_COMPLETED, 'Status text')))

      const agent = new A2AAgent({ url: 'http://localhost:9000' })
      const { events } = await collectStream(agent.stream('Hello'))

      const resultEvent = events[1] as A2AResultEvent
      expect((resultEvent.result.lastMessage.content[0] as TextBlock).text).toBe('Status text')
    })

    it('returns empty text when no events are received', async () => {
      mockSendMessageStream.mockReturnValue(mockStream())

      const agent = new A2AAgent({ url: 'http://localhost:9000' })
      const { events, result } = await collectStream(agent.stream('Hello'))

      expect(events).toHaveLength(1) // only A2AResultEvent
      expect(events[0]).toBeInstanceOf(A2AResultEvent)
      expect((result as { lastMessage: Message }).lastMessage.content[0]).toBeInstanceOf(TextBlock)
      expect(((result as { lastMessage: Message }).lastMessage.content[0] as TextBlock).text).toBe('')
    })
  })

  describe('response extraction', () => {
    it('extracts text from Task response', async () => {
      const agent = new A2AAgent({ url: 'http://localhost:9000' })
      const result = await agent.invoke('Hello')
      expect((result.lastMessage.content[0] as TextBlock).text).toBe('Agent response')
    })

    it('extracts text from Message response', async () => {
      mockSendMessageStream.mockReturnValue(mockStream(agentMessage([textPart('Direct response')])))
      const agent = new A2AAgent({ url: 'http://localhost:9000' })
      const result = await agent.invoke('Hello')
      expect((result.lastMessage.content[0] as TextBlock).text).toBe('Direct response')
    })
  })
})

describe('response text extraction via invoke', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetAgentCard.mockResolvedValue(mockAgentCard)
  })

  async function textOfInvoke(event: StreamResponse): Promise<string> {
    mockSendMessageStream.mockReturnValue(mockStream(event))
    const result = await new A2AAgent({ url: 'http://localhost:9000' }).invoke('Hello')
    return (result.lastMessage.content[0] as TextBlock).text
  }

  it('joins multiple text parts from Task artifacts', async () => {
    expect(await textOfInvoke(taskEvent(TaskState.TASK_STATE_COMPLETED, [['Part 1', 'Part 2']]))).toBe('Part 1\nPart 2')
  })

  it('joins text from multiple Task artifacts', async () => {
    expect(await textOfInvoke(taskEvent(TaskState.TASK_STATE_COMPLETED, [['First'], ['Second']]))).toBe('First\nSecond')
  })

  it('falls back to Task status message when no artifacts', async () => {
    expect(await textOfInvoke(taskEvent(TaskState.TASK_STATE_COMPLETED, [], 'Status text'))).toBe('Status text')
  })

  it('keeps the status message of a task that stopped for input, after its artifacts', async () => {
    const event = taskEvent(TaskState.TASK_STATE_INPUT_REQUIRED, [['Draft']], 'Agent requires input: approve')

    expect(await textOfInvoke(event)).toBe('Draft\nAgent requires input: approve')
  })

  it('returns empty text for Task with no text content', async () => {
    expect(await textOfInvoke(taskEvent(TaskState.TASK_STATE_COMPLETED))).toBe('')
  })

  it('extracts text from Message parts, ignoring non-text parts', async () => {
    const parts = [textPart('Hello'), urlPart('file://test.txt'), dataPart({ a: 1 }), textPart('World')]

    expect(await textOfInvoke(agentMessage(parts))).toBe('Hello\nWorld')
  })
})

describe('default client factory', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetAgentCard.mockResolvedValue(mockAgentCard)
    mockSendMessageStream.mockReturnValue(mockStream(createMockTaskResponse()))
  })

  it('enables the 0.3 compat layer on the card resolver and both transports', async () => {
    await new A2AAgent({ url: 'http://localhost:9000' }).invoke('Hello')

    const [factory, card] = mockCreateFromAgentCard.mock.calls[0]! as [
      { options: { cardResolver: { options: unknown }; transports: { options: unknown }[] } },
      AgentCard,
    ]
    const compat = { legacyCompat: { enabled: true } }
    // The factory is used as it was built; only the card is resolved with a fetch kept on the card's origin.
    expect(factory.options.cardResolver.options).toStrictEqual(compat)
    expect(factory.options.transports.map((transport) => transport.options)).toStrictEqual([compat, compat])
    expect(mockResolve).toHaveBeenCalledWith(
      { ...compat, fetchImpl: expect.any(Function) },
      'http://localhost:9000',
      undefined
    )
    expect(card).toStrictEqual(mockAgentCard)
  })

  it('sends a 1.0 user message with the text part', async () => {
    await new A2AAgent({ url: 'http://localhost:9000' }).invoke('Hello')

    expect(mockSendMessageStream).toHaveBeenCalledWith({
      tenant: '',
      message: {
        messageId: expect.any(String),
        contextId: '',
        taskId: '',
        role: Role.ROLE_USER,
        parts: [textPart('Hello')],
        metadata: undefined,
        extensions: [],
        referenceTaskIds: [],
      },
      configuration: undefined,
      metadata: undefined,
    })
  })
})
