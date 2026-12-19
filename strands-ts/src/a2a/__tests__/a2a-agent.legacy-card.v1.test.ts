import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
} from '@a2a-js/sdk/client'
import { A2AAgent } from '../a2a-agent.js'

/** The card that Strands SDK releases up to 1.29.0 serve: 0.2.0, a top-level `url`, no `supportedInterfaces`. */
const CARD_0_2 = {
  name: 'Released Agent',
  description: 'A server from a released Strands SDK',
  url: 'http://localhost:9402/',
  version: '0.0.1',
  protocolVersion: '0.2.0',
  capabilities: { streaming: true },
  defaultInputModes: ['text'],
  defaultOutputModes: ['text'],
  skills: [],
}

/** Serves the card, and answers JSON-RPC like a 0.3 server; records the methods it was asked for. */
function stubServer(methods: string[]): typeof globalThis.fetch {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (init?.method !== 'POST') return Response.json(CARD_0_2)
    const body = JSON.parse(String(init.body)) as { id: string; method: string }
    methods.push(body.method)
    const result = { kind: 'message', messageId: 'm1', role: 'agent', parts: [{ kind: 'text', text: 'pong' }] }
    const rpc = { jsonrpc: '2.0', id: body.id, result }
    if (body.method === 'message/stream') {
      return new Response(`data: ${JSON.stringify(rpc)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    }
    return Response.json(rpc)
  }) as typeof globalThis.fetch
}

describe('A2AAgent against a server whose card declares protocolVersion 0.2.0', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends 0.3 JSON-RPC through the default client factory', async () => {
    const methods: string[] = []
    vi.stubGlobal('fetch', stubServer(methods))

    const result = await new A2AAgent({ url: 'http://localhost:9402' }).invoke('ping')

    expect(methods).toStrictEqual(['message/stream'])
    expect(result.lastMessage.content).toStrictEqual([expect.objectContaining({ text: 'pong' })])
  })

  it('sends 0.3 JSON-RPC through a user-supplied client factory and keeps its fetch', async () => {
    const methods: string[] = []
    const fetchImpl = stubServer(methods)
    const legacyCompat = { enabled: true }
    const clientFactory = new ClientFactory(
      ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
        cardResolver: new DefaultAgentCardResolver({ fetchImpl, legacyCompat }),
        transports: [new JsonRpcTransportFactory({ fetchImpl, legacyCompat })],
      })
    )

    const result = await new A2AAgent({ url: 'http://localhost:9402', clientFactory }).invoke('ping')

    expect(methods).toStrictEqual(['message/stream'])
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(result.lastMessage.content).toStrictEqual([expect.objectContaining({ text: 'pong' })])
  })
})
