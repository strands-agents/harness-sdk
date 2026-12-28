import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import type { IncomingHttpHeaders, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  ClientFactory,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
  RestTransportFactory,
  createAuthenticatingFetchWithRetry,
} from '@a2a-js/sdk/client'
import { A2AAgent } from '../../../a2a/a2a-agent.js'
import { makeA2AClient } from '../a2a-client.js'
import { Agent } from '../../../agent/agent.js'
import { MockMessageModel } from '../../../__fixtures__/mock-message-model.js'
import { configureLogging, logger } from '../../../logging/logger.js'
import type { Logger } from '../../../logging/types.js'
import { major } from '../../../a2a/__fixtures__/protocol.js'

/**
 * The credentials of an A2A client stay on the origin of its agent card, on the installed `@a2a-js/sdk` major:
 * a card interface on another origin is skipped, a redirect off the origin fails, and a non-A2A error body
 * is withheld. Peers are hand-written 0.3 JSON-RPC servers on 127.0.0.1, which both majors' clients speak.
 * The "away" peer listens on another port, so another origin; it must never see a request.
 */

const HEADER_SENTINEL = 'header-sentinel-7f3a'
const BODY_SENTINEL = 'BODY-SENTINEL-INTERNAL-ONLY-c41d'
const CARD_PATH = '/.well-known/agent-card.json'

interface Seen {
  readonly method: string
  readonly path: string
  readonly headers: IncomingHttpHeaders
  readonly body: string
}

type Route = (seen: Seen, res: ServerResponse) => void

interface Peer {
  readonly url: string
  readonly seen: Seen[]
  routes: Map<string, Route>
}

const closers: (() => void)[] = []
const logs: string[] = []
let originalLogger: Logger

beforeEach(() => {
  originalLogger = logger
  const capture = (...args: unknown[]): void => {
    logs.push(args.map(String).join(' '))
  }
  configureLogging({ debug: capture, info: capture, warn: capture, error: capture })
})

afterEach(() => {
  configureLogging(originalLogger)
  logs.splice(0)
  for (const close of closers.splice(0)) close()
})

async function peer(): Promise<Peer> {
  const seen: Seen[] = []
  const state: Peer = { url: '', seen, routes: new Map() }
  const server = createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => (body += chunk))
    req.on('end', () => {
      const entry = { method: req.method ?? '', path: req.url ?? '', headers: req.headers, body }
      seen.push(entry)
      const route = state.routes.get(`${entry.method} ${entry.path}`)
      if (route === undefined) {
        res.writeHead(404).end()
      } else {
        route(entry, res)
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  closers.push(() => {
    server.closeAllConnections()
    server.close()
  })
  return Object.assign(state, { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

function redirect(res: ServerResponse, status: number, location: string): void {
  res.writeHead(status, { location }).end()
}

/** A 0.3 card whose main interface is `url`. */
function card(url: string, fields: Record<string, unknown> = {}): Route {
  return (_seen, res) =>
    json(res, 200, {
      name: 'Peer',
      description: 'A hand-written 0.3 peer',
      version: '1.0.0',
      protocolVersion: '0.3.0',
      url,
      preferredTransport: 'JSONRPC',
      capabilities: { streaming: false },
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: [],
      ...fields,
    })
}

/** Answers a 0.3 `message/send` with an agent message. */
const pong: Route = (seen, res) => {
  const { id } = JSON.parse(seen.body) as { id: number }
  json(res, 200, {
    jsonrpc: '2.0',
    id,
    result: { kind: 'message', messageId: 'r-1', role: 'agent', parts: [{ kind: 'text', text: 'pong' }] },
  })
}

/** A factory whose fetch adds the sentinel credentials, built the way the a2a-client README shows. */
function authFactory(): ClientFactory {
  const authFetch = createAuthenticatingFetchWithRetry(globalThis.fetch, {
    headers: async () => ({ authorization: `Bearer ${HEADER_SENTINEL}`, 'x-api-key': HEADER_SENTINEL }),
    shouldRetryWithHeaders: async () => undefined,
  })
  // 0.3 ignores `legacyCompat`; 1.x needs it to reach a 0.3 peer.
  const legacyCompat = { enabled: true }
  return new ClientFactory({
    cardResolver: new DefaultAgentCardResolver({ fetchImpl: authFetch, legacyCompat }),
    transports: [
      new JsonRpcTransportFactory({ fetchImpl: authFetch, legacyCompat }),
      new RestTransportFactory({ fetchImpl: authFetch, legacyCompat }),
    ],
  })
}

/** A stand-in with no public `options`, which Strands uses through its own `createFromUrl`. */
function opaqueFactory(): ClientFactory {
  const inner = authFactory()
  return { createFromUrl: (url: string, path?: string) => inner.createFromUrl(url, path) } as unknown as ClientFactory
}

const factories: [string, () => ClientFactory | undefined][] = [
  ['the default factory', () => undefined],
  ['a custom factory', authFactory],
]

function agentAt(url: string, clientFactory: ClientFactory | undefined): A2AAgent {
  return new A2AAgent({ url, ...(clientFactory !== undefined && { clientFactory }) })
}

function sentinelsIn(text: string): string[] {
  return [HEADER_SENTINEL, BODY_SENTINEL].filter((sentinel) => text.includes(sentinel))
}

describe(`A2A requests on @a2a-js/sdk ${major}`, () => {
  let home: Peer
  let away: Peer

  beforeEach(async () => {
    home = await peer()
    away = await peer()
    away.routes.set(`GET ${CARD_PATH}`, card(`${away.url}/`))
    away.routes.set('POST /', pong)
  })

  afterEach(() => {
    expect(away.seen).toStrictEqual([])
    expect(sentinelsIn(logs.join('\n'))).toStrictEqual([])
  })

  describe.each(factories)('with %s', (_name, makeFactory) => {
    it('uses an interface on another path of the card origin', async () => {
      home.routes.set(`GET ${CARD_PATH}`, card(`${home.url}/rpc/v2`))
      home.routes.set('POST /rpc/v2', pong)

      const result = await agentAt(home.url, makeFactory()).invoke('ping')

      expect(result.toString()).toBe('pong')
    })

    it('refuses a card whose only interface is on another origin', async () => {
      home.routes.set(`GET ${CARD_PATH}`, card(`${away.url}/`))

      await expect(agentAt(home.url, makeFactory()).invoke('ping')).rejects.toThrow(
        `Agent card lists no interface on ${home.url}`
      )
    })

    it('skips the interface on another origin and uses the one on the card origin', async () => {
      home.routes.set(
        `GET ${CARD_PATH}`,
        card(`${away.url}/`, {
          preferredTransport: 'HTTP+JSON',
          additionalInterfaces: [{ transport: 'JSONRPC', url: `${home.url}/rpc` }],
        })
      )
      home.routes.set('POST /rpc', pong)

      const result = await agentAt(home.url, makeFactory()).invoke('ping')

      expect(result.toString()).toBe('pong')
      expect(logs.join('\n')).toContain(`trusted_origin=<${home.url}> | skipping an agent card interface`)
    })

    it.each([
      ['userinfo', (url: string) => url.replace('http://', 'http://user:pw@')],
      ['localhost for 127.0.0.1', (url: string) => url.replace('127.0.0.1', 'localhost')],
      ['https for http', (url: string) => url.replace('http://', 'https://')],
      ['a malformed URL', () => 'http://[not-a-host'],
    ])('refuses an interface with %s', async (_case, rewrite) => {
      home.routes.set(`GET ${CARD_PATH}`, card(rewrite(home.url)))

      await expect(agentAt(home.url, makeFactory()).invoke('ping')).rejects.toThrow('lists no interface on')
      expect(home.seen.map((seen) => seen.method)).toStrictEqual(['GET'])
    })

    it('follows a card redirect on the card origin', async () => {
      home.routes.set(`GET ${CARD_PATH}`, (_seen, res) => redirect(res, 301, '/cards/real.json'))
      home.routes.set('GET /cards/real.json', card(`${home.url}/`))
      home.routes.set('POST /', pong)

      const result = await agentAt(home.url, makeFactory()).invoke('ping')

      expect(result.toString()).toBe('pong')
    })

    it.each([301, 302, 303, 307, 308])('refuses a %d card redirect to another origin', async (status) => {
      home.routes.set(`GET ${CARD_PATH}`, (_seen, res) => redirect(res, status, `${away.url}${CARD_PATH}`))

      await expect(agentAt(home.url, makeFactory()).invoke('ping')).rejects.toThrow()
    })

    it.each([301, 302, 303, 307, 308])('refuses a %d message redirect to another origin', async (status) => {
      home.routes.set(`GET ${CARD_PATH}`, card(`${home.url}/`))
      home.routes.set('POST /', (_seen, res) => redirect(res, status, `${away.url}/`))

      await expect(agentAt(home.url, makeFactory()).invoke('ping')).rejects.toThrow(
        `not on the agent card's origin ${home.url}`
      )
    })

    it.each([307, 308])('follows a relative %d message redirect on the card origin with its body', async (status) => {
      home.routes.set(`GET ${CARD_PATH}`, card(`${home.url}/`))
      home.routes.set('POST /', (_seen, res) => redirect(res, status, '/moved'))
      home.routes.set('POST /moved', pong)

      const result = await agentAt(home.url, makeFactory()).invoke('ping')

      expect(result.toString()).toBe('pong')
      expect(home.seen.at(-1)?.body).toContain('"method":"message/send"')
    })

    it('stops a redirect loop on the card origin', async () => {
      home.routes.set(`GET ${CARD_PATH}`, card(`${home.url}/`))
      home.routes.set('POST /', (_seen, res) => redirect(res, 307, '/'))

      await expect(agentAt(home.url, makeFactory()).invoke('ping')).rejects.toThrow('redirected more than 20 times')
    })

    it('withholds a non-A2A error body', async () => {
      home.routes.set(`GET ${CARD_PATH}`, card(`${home.url}/`))
      home.routes.set('POST /', (_seen, res) =>
        res.writeHead(502, { 'content-type': 'text/plain' }).end(`gateway ${BODY_SENTINEL}`)
      )

      const error = await agentAt(home.url, makeFactory())
        .invoke('ping')
        .then(
          () => undefined,
          (thrown: unknown) => thrown
        )

      expect(String(error)).toContain('502')
      expect(String(error)).toContain('(response body withheld)')
      expect(sentinelsIn(String(error))).toStrictEqual([])
    })

    it('keeps an A2A JSON-RPC error', async () => {
      home.routes.set(`GET ${CARD_PATH}`, card(`${home.url}/`))
      home.routes.set('POST /', (seen, res) => {
        const { id } = JSON.parse(seen.body) as { id: number }
        json(res, 400, { jsonrpc: '2.0', id, error: { code: -32602, message: 'envelope kept' } })
      })

      await expect(agentAt(home.url, makeFactory()).invoke('ping')).rejects.toThrow('envelope kept')
    })
  })

  it('sends the custom credentials to the card origin', async () => {
    home.routes.set(`GET ${CARD_PATH}`, card(`${home.url}/`))
    home.routes.set('POST /', pong)

    await agentAt(home.url, authFactory()).invoke('ping')

    expect(home.seen.map((seen) => seen.headers['x-api-key'])).toStrictEqual([HEADER_SENTINEL, HEADER_SENTINEL])
  })

  it('keeps the transport of a factory without public options on the card origin', async () => {
    home.routes.set(`GET ${CARD_PATH}`, card(`${away.url}/`))

    await expect(agentAt(home.url, opaqueFactory()).invoke('ping')).rejects.toThrow(
      `not on the agent card's origin ${home.url}`
    )
  })

  it('keeps both sentinels out of the tool result the model reads', async () => {
    home.routes.set(`GET ${CARD_PATH}`, card(`${home.url}/`))
    home.routes.set('POST /', (_seen, res) => redirect(res, 307, `${away.url}/`))
    const tool = makeA2AClient({ allowedEndpoints: [[home.url, authFactory()]] })
    const model = new MockMessageModel()
      .addTurn({
        type: 'toolUseBlock',
        name: 'a2a_client',
        toolUseId: 'tool-1',
        input: { operation: 'send_message', endpoint: home.url, message: 'ping' },
      })
      .addTurn({ type: 'textBlock', text: 'done' })
    const agent = new Agent({ model, tools: [tool], printer: false })

    await agent.invoke('call the peer')

    const toolResult = JSON.stringify(agent.messages[2]?.content)
    expect(toolResult).toContain('"toolResult"')
    expect(toolResult).toContain("not on the agent card's origin")
    expect(sentinelsIn(toolResult)).toStrictEqual([])
  })

  it('keeps the error body out of the tool result the model reads', async () => {
    home.routes.set(`GET ${CARD_PATH}`, card(`${home.url}/`))
    home.routes.set('POST /', (_seen, res) => res.writeHead(500, { 'content-type': 'text/html' }).end(BODY_SENTINEL))
    const tool = makeA2AClient({ allowedEndpoints: [[home.url, authFactory()]] })

    const error = await tool.invoke({ operation: 'send_message', endpoint: home.url, message: 'ping' }).then(
      () => undefined,
      (thrown: unknown) => thrown
    )

    expect(String(error)).toContain('(response body withheld)')
    expect(sentinelsIn(String(error))).toStrictEqual([])
  })
})
