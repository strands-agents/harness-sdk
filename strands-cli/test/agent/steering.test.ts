import {
  Agent,
  Model,
  tool,
  type BeforeModelCallEvent,
  type LocalAgent,
  type Message,
  type ModelStreamEvent,
  type StreamOptions,
  type Tool,
} from '@strands-agents/sdk'
import { describe, expect, it, vi } from 'vitest'

import { StrandsChatBackend } from '../../src/agent/backend.js'
import { InputKeptError, LiveSteering, readPeerMessageMetadata, type PeerMessage } from '../../src/agent/messaging.js'
import type { ChatEvent, ChatRunResult } from '../../src/agent/types.js'
import { AgentModelRuntime } from '../../src/model/runtime.js'

const { signal: cancelSignal } = new AbortController()

describe('LiveSteering', () => {
  it('delivers waiting messages together and in order, apart from user text, and later those that do not fit', () => {
    const steering = new LiveSteering()
    const agent = { messages: [], cancelSignal } as unknown as LocalAgent
    const first = peer('agent-2', 'Reviewer', 'Parser is ready.')
    const second = peer('agent-3', 'Tester', '2'.repeat(50_000))
    const third = peer('agent-2', 'Reviewer', '3'.repeat(50_000))
    for (const input of [first, second, 'my own direction', third]) steering.enqueue(agent, input)
    const senders = (): PeerMessage[][] =>
      agent.messages.map((message) => readPeerMessageMetadata(message.metadata?.custom))

    deliver(steering, agent)
    expect(senders()).toEqual([[first, second], []])
    expect(messageText(agent.messages[1]!)).toBe('my own direction')

    deliver(steering, agent)
    expect(senders()).toEqual([[first, second], [], [third]])
    expect(steering.drain(agent)).toEqual([])
  })
})

describe('user text while the agent works', () => {
  /** Runs an agent whose first answer or tool never ends by itself. */
  function busyAgent(work: 'answer' | 'tool') {
    const requests: Message[][] = []
    class BusyModel extends ScriptedModel {
      override async *stream(
        messages: readonly Message[] = [],
        options?: StreamOptions
      ): AsyncIterable<ModelStreamEvent> {
        requests.push([...messages])
        if (this.calls > 0 || work === 'tool') return yield* super.stream()
        this.calls++
        yield { type: 'modelMessageStartEvent', role: 'assistant' }
        yield { type: 'modelContentBlockStartEvent' }
        yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'Half an answer' } }
        await new Promise((_resolve, reject) => options?.cancelSignal?.addEventListener('abort', reject))
      }
    }
    const busy = vi.fn(() => new Promise<string>(() => {}))
    const steering = new LiveSteering()
    const agent = new Agent({
      model: new BusyModel(async (call) => (call === 1 ? { tool: 'busy' } : { text: 'done' })),
      tools: [
        tool({ name: 'busy', description: 'Never ends and ignores the cancel.', inputSchema: {}, callback: busy }),
      ],
      interventions: [steering],
      printer: false,
    })
    const backend = new StrandsChatBackend(new AgentModelRuntime(agent), { steering })
    const stream = backend.stream('first')
    const events: ChatEvent[] = []
    const turn = (async () => {
      let next = await stream.next()
      for (; !next.done; next = await stream.next()) events.push(next.value)
      return next.value
    })()
    const started = vi.waitFor(() =>
      work === 'tool'
        ? expect(busy).toHaveBeenCalled()
        : expect(events).toContainEqual({ type: 'textDelta', text: 'Half an answer' })
    )
    return { agent, backend, requests, started, turn }
  }

  it.each(['answer', 'tool'] as const)('cuts off a running %s, and gives the model the text once', async (work) => {
    const { backend, requests, started, turn } = busyAgent(work)
    await started
    const consumed = vi.fn()
    expect(backend.queueSteering('use the other file', consumed)).toBe(true)

    expect(await turn).toMatchObject({ stopReason: 'endTurn' })
    expect(consumed).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(2)
    expect(requests[1]!.filter((message) => messageText(message) === 'use the other file')).toHaveLength(1)
    if (work === 'answer') expect(messageText(requests[1]![1]!)).toBe('Half an answer\n\n[Cancelled by user]')
    else expect(requests[1]![2]!.content).toMatchObject([{ type: 'toolResultBlock', status: 'error' }])
  })
})

describe('peer turns that do not finish', () => {
  const define = (name: string, callback: () => Promise<string>): Tool =>
    tool({ name, description: name, inputSchema: { type: 'object', properties: {} }, callback })
  const message = peer('agent-2', 'Reviewer', 'Parser is ready.')
  const run = async (stream: AsyncGenerator<unknown, ChatRunResult, undefined>): Promise<ChatRunResult> => {
    let next = await stream.next()
    while (!next.done) next = await stream.next()
    return next.value
  }

  it('says that a failed turn left its input in the history while background tasks run', async () => {
    const model = new ScriptedModel(async (call) => {
      if (call === 1) return { tool: 'slow' }
      if (call === 2) return { text: 'started' }
      throw new Error('provider unavailable')
    })
    const agent = new Agent({
      model,
      printer: false,
      retryStrategy: null,
      backgroundTasks: { always: ['slow'], waitForCompletion: false },
      tools: [define('slow', () => new Promise(() => {}))],
    })
    const backend = new StrandsChatBackend(new AgentModelRuntime(agent))
    try {
      await run(backend.stream('start'))
      await expect(run(backend.streamPeer(message))).rejects.toBeInstanceOf(InputKeptError)
      expect(agent.messages.flatMap((item) => readPeerMessageMetadata(item.metadata?.custom))).toEqual([message])
    } finally {
      await agent.shutdown()
    }
  })

  it('keeps the finished work of a turn whose credentials expired, so that the next message goes on from it', async () => {
    const model = new ScriptedModel(async (call) => {
      if (call === 2) throw new Error('The security token included in the request is expired')
      return call === 1 ? { tool: 'edit' } : { text: 'done' }
    })
    const agent = new Agent({ model, printer: false, tools: [define('edit', async () => 'edited the file')] })
    const backend = new StrandsChatBackend(new AgentModelRuntime(agent))

    await expect(run(backend.stream('fix it'))).rejects.toBeInstanceOf(InputKeptError)
    await run(backend.stream('Continue'))

    expect(agent.messages.map(({ role }) => role).join()).toBe('user,assistant,user,assistant,user,assistant')
    expect(JSON.stringify(agent.messages)).toContain('edited the file')
  })
})

class ScriptedModel extends Model {
  calls = 0

  constructor(private readonly _reply: (call: number) => Promise<{ text: string } | { tool: string }>) {
    super()
  }

  getConfig() {
    return { modelId: 'scripted', contextWindowLimit: 10_000 }
  }

  updateConfig(): void {}

  async *stream(): AsyncIterable<ModelStreamEvent> {
    const reply = await this._reply(++this.calls)
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    if ('tool' in reply) {
      yield {
        type: 'modelContentBlockStartEvent',
        start: { type: 'toolUseStart', name: reply.tool, toolUseId: `call-${this.calls}` },
      }
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: '{}' } }
    } else {
      yield { type: 'modelContentBlockStartEvent' }
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: reply.text } }
    }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'tool' in reply ? 'toolUse' : 'endTurn' }
  }
}

function peer(id: string, name: string, body: string): PeerMessage {
  return { from: { id, name }, body }
}

function deliver(steering: LiveSteering, agent: LocalAgent): void {
  const event = { type: 'beforeModelCallEvent', agent } as unknown as BeforeModelCallEvent
  const action = steering.beforeModelCall(event)
  if (action.type !== 'transform') throw new Error('Expected steering to add messages.')
  action.apply(event)
}

function messageText(message: Message): string {
  return message.content.flatMap((block) => (block.type === 'textBlock' ? [block.text] : [])).join('')
}
