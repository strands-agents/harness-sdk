import { afterEach, describe, expect, it } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { A2AAgent } from '../a2a-agent.js'
import { A2AExpressServer } from '../express-server.js'
import { Agent } from '../../agent/agent.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'
import { major } from '../__fixtures__/protocol.js'

/**
 * Wire-level checks of the A2A 0.3 compat layer: a real HTTP server and client on 127.0.0.1, with
 * the 0.3 peer written by hand as plain JSON so that it does not share code with the SDK under test.
 */

const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

async function serveStrands(reply: string): Promise<string> {
  const abort = new AbortController()
  closers.push(() => abort.abort())
  const server = new A2AExpressServer({
    agentFactory: () =>
      new Agent({ model: new MockMessageModel().addTurn({ type: 'textBlock', text: reply }), printer: false }),
    name: 'Strands Agent',
    port: 0,
  })
  await server.serve({ signal: abort.signal })
  return `http://127.0.0.1:${server.port}`
}

function rpc(method: string, params: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }
}

describe('A2AExpressServer with a 0.3 peer', () => {
  it('answers a 0.3 message/send with a 0.3 task', async () => {
    const url = await serveStrands('pong')

    const response = await globalThis.fetch(
      url,
      rpc('message/send', {
        message: { kind: 'message', messageId: 'm-1', role: 'user', parts: [{ kind: 'text', text: 'ping' }] },
      })
    )
    const body = (await response.json()) as { result: Record<string, unknown> }

    expect(body.result).toMatchObject({ kind: 'task', status: { state: 'completed' } })
    expect(JSON.stringify(body.result)).toContain('{"kind":"text","text":"pong"}')
  })

  it.skipIf(major !== 'v1')('answers a 1.0 SendMessage with a 1.0 task', async () => {
    const url = await serveStrands('pong')

    const response = await globalThis.fetch(
      url,
      rpc(
        'SendMessage',
        { message: { messageId: 'm-1', role: 'ROLE_USER', parts: [{ text: 'ping' }] } },
        { 'A2A-Version': '1.0' }
      )
    )
    const body = (await response.json()) as { result: { task: Record<string, unknown> } }

    expect(body.result.task).toMatchObject({ status: { state: 'TASK_STATE_COMPLETED' } })
    expect(JSON.stringify(body.result.task)).toContain('{"text":"pong"}')
  })

  it('serves the 0.3 card to a peer that sends no version', async () => {
    const url = await serveStrands('pong')

    const legacy = (await (await globalThis.fetch(`${url}/.well-known/agent-card.json`)).json()) as Record<
      string,
      unknown
    >

    // The SDK derives the 0.3 card of 1.x; with 0.3 installed Strands adds the fields itself.
    expect(legacy).toMatchObject({
      name: 'Strands Agent',
      url,
      protocolVersion: major === 'v1' ? '0.3' : '0.3.0',
    })
  })

  it.skipIf(major !== 'v0_3')('lists only its 0.3 interface when it speaks 0.3 only', async () => {
    const url = await serveStrands('pong')

    const card = (await (await globalThis.fetch(`${url}/.well-known/agent-card.json`)).json()) as {
      supportedInterfaces: unknown[]
    }

    // A 1.x client prefers this list, so a 1.0 entry would send it to a protocol the server does not speak.
    expect(card.supportedInterfaces).toStrictEqual([
      { url, protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '0.3' },
    ])
  })

  it.skipIf(major !== 'v1')('serves the 1.0 card to a peer that asks for it', async () => {
    const url = await serveStrands('pong')

    const current = (await (
      await globalThis.fetch(`${url}/.well-known/agent-card.json`, { headers: { 'A2A-Version': '1.0' } })
    ).json()) as { supportedInterfaces: unknown[] }

    expect(current.supportedInterfaces).toStrictEqual([
      { url, protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '1.0' },
      { url, protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '0.3' },
    ])
  })

  it.skipIf(major !== 'v1')('refuses a 1.0 request for a version the card does not list', async () => {
    const url = await serveStrands('pong')

    const response = await globalThis.fetch(url, rpc('SendMessage', { message: {} }, { 'A2A-Version': '2.0' }))
    const body = (await response.json()) as { error: { code: number } }

    expect(body.error.code).toBe(-32009)
  })
})

/** Serves a hand-written A2A 0.3 agent, streaming or not, that answers every message with `reply`. */
async function serveLegacyPeer(reply: string, streaming: boolean): Promise<string> {
  const app = express()
  app.use(express.json())
  let baseUrl = ''
  app.get('/.well-known/agent-card.json', (_request, response) => {
    response.json({
      name: 'Legacy Agent',
      description: 'An A2A 0.3 agent',
      url: baseUrl,
      version: '1.0.0',
      protocolVersion: '0.3.0',
      preferredTransport: 'JSONRPC',
      capabilities: { streaming },
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: [],
    })
  })
  app.post('/', (request, response) => {
    const { id, method } = request.body as { id: number; method: string }
    const message = { kind: 'message', messageId: 'reply-1', role: 'agent', parts: [{ kind: 'text', text: reply }] }
    if (method === 'message/stream') {
      response.setHeader('content-type', 'text/event-stream')
      response.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result: message })}\n\n`)
      response.end()
    } else if (method === 'message/send') {
      response.json({ jsonrpc: '2.0', id, result: message })
    } else {
      response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } })
    }
  })
  const server: Server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  closers.push(() => server.close())
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return baseUrl
}

describe('A2AAgent with a 0.3 peer', () => {
  it.each([
    ['streaming', true],
    ['non-streaming', false],
  ])('invokes a %s 0.3 agent', async (_mode, streaming) => {
    const url = await serveLegacyPeer('hello from 0.3', streaming)
    const agent = new A2AAgent({ url })

    const result = await agent.invoke('hi')

    expect(result.toString()).toContain('hello from 0.3')
    expect(agent.name).toBe('Legacy Agent')
  })

  it('invokes a Strands server over 1.0', async () => {
    const url = await serveStrands('hello from 1.0')

    const result = await new A2AAgent({ url }).invoke('hi')

    expect(result.toString()).toContain('hello from 1.0')
  })
})
