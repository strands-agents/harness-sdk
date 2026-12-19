import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { A2AExpressServer } from '../express-server.js'
import { Agent } from '../../agent/agent.js'
import { AgentResult } from '../../types/agent.js'
import type { InvokableAgent } from '../../types/agent.js'
import { Message, TextBlock } from '../../types/messages.js'
import { Interrupt } from '../../interrupt.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'

// These tests go through the real `jsonRpcHandler` of `@a2a-js/sdk` 1.x, with nothing mocked. Two fixes depend on
// the order in which that handler parses the body, calls the user builder and reads the body, and on how it settles
// the event bus of a parked task. A mocked handler would keep passing if the SDK changed either.

/** An agent that stops on an interrupt, which parks the task on `input-required`. */
const interruptingAgent: InvokableAgent = {
  id: 'parking-agent',
  name: 'Parking Agent',
  invoke: vi.fn(),
  // eslint-disable-next-line require-yield
  async *stream() {
    return new AgentResult({
      stopReason: 'interrupt',
      lastMessage: new Message({ role: 'assistant', content: [new TextBlock('')] }),
      invocationState: {},
      interrupts: [new Interrupt({ id: 'int-1', name: 'approve', source: 'tool' })],
    })
  },
}

/** A raw 0.3 JSON-RPC request, which carries no `A2A-Version` header. */
async function rpc(port: number, method: string, params: unknown): Promise<Response> {
  return globalThis.fetch(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(3000),
  })
}

const userMessage = (messageId: string, text: string): Record<string, unknown> => ({
  kind: 'message',
  messageId,
  role: 'user',
  parts: [{ kind: 'text', text }],
})

describe('A2AExpressServer behind the real 1.x JSON-RPC handler', () => {
  const abort = new AbortController()

  // The ports the OS bound, read after each server is serving.
  let answerPort = 0
  let parkingPort = 0

  beforeAll(async () => {
    const answering = new A2AExpressServer({
      agentFactory: () =>
        new Agent({ model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'pong' }), printer: false }),
      name: 'Answer Agent',
      port: 0,
    })
    await answering.serve({ signal: abort.signal })
    answerPort = answering.port
    const parking = new A2AExpressServer({
      agentFactory: () => interruptingAgent,
      name: 'Parking Agent',
      port: 0,
    })
    await parking.serve({ signal: abort.signal })
    parkingPort = parking.port
  })

  afterAll(() => abort.abort())

  it('answers a 0.3 message/send whose configuration has no blocking', async () => {
    const response = await rpc(answerPort, 'message/send', {
      message: userMessage('m-1', 'ping'),
      configuration: { acceptedOutputModes: ['text/plain'] },
    })
    const { result } = (await response.json()) as {
      result: { status: { state: string }; artifacts: { parts: { text: string }[] }[] }
    }

    expect(result.status.state).toBe('completed')
    expect(result.artifacts[0]?.parts.map((part) => part.text)).toContain('pong')
  })

  it('keeps a 0.3 message/send that asks for blocking: false non-blocking', async () => {
    const response = await rpc(answerPort, 'message/send', {
      message: userMessage('m-2', 'ping'),
      configuration: { blocking: false },
    })
    const { result } = (await response.json()) as { result: { status: { state: string } } }

    expect(result.status.state).toBe('working')
  })

  it('ends a 0.3 tasks/resubscribe on a parked task', async () => {
    const sent = await rpc(parkingPort, 'message/send', {
      message: userMessage('m-3', 'launch'),
      configuration: { blocking: true },
    })
    const { result } = (await sent.json()) as { result: { id: string; status: { state: string } } }
    expect(result.status.state).toBe('input-required')

    // The SDK keeps the bus of an interrupted task open by default, so this body would never end and the
    // request would abort at the timeout.
    const response = await rpc(parkingPort, 'tasks/resubscribe', { id: result.id })
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(await response.text()).toContain('"state":"input-required"')
  })
})
