import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

/** Answers a 0.3 HTTP+JSON `message:send`, whose wire is protobuf JSON, with an agent message. */
const restPong: Route = (_seen, res) => {
  json(res, 200, { msg: { messageId: 'r-1', role: 'ROLE_AGENT', content: [{ text: 'pong' }] } })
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

    describe('with the main interface on another origin', () => {
      /** The posts that reached the card origin, by path. */
      const posts = (): string[] => home.seen.filter((seen) => seen.method === 'POST').map((seen) => seen.path)

      function offOriginCard(
        additionalInterfaces: { transport: string; url: string }[],
        transport = 'HTTP+JSON'
      ): Route {
        return card(`${away.url}/`, { preferredTransport: transport, additionalInterfaces })
      }

      it('uses the one JSON-RPC interface on the card origin', async () => {
        home.routes.set(`GET ${CARD_PATH}`, offOriginCard([{ transport: 'JSONRPC', url: `${home.url}/rpc` }]))
        home.routes.set('POST /rpc', pong)

        expect((await agentAt(home.url, makeFactory()).invoke('ping')).toString()).toBe('pong')
        expect(posts()).toStrictEqual(['/rpc'])
      })

      it('uses the one HTTP+JSON interface on the card origin', async () => {
        home.routes.set(
          `GET ${CARD_PATH}`,
          offOriginCard([{ transport: 'HTTP+JSON', url: `${home.url}/rest` }], 'JSONRPC')
        )
        home.routes.set('POST /rest/v1/message:send', restPong)

        expect((await agentAt(home.url, makeFactory()).invoke('ping')).toString()).toBe('pong')
        expect(posts()).toStrictEqual(['/rest/v1/message:send'])
      })

      it('uses the first interface on the card origin, in card order, once per transport', async () => {
        home.routes.set(
          `GET ${CARD_PATH}`,
          offOriginCard([
            { transport: 'JSONRPC', url: `${home.url}/first` },
            { transport: 'HTTP+JSON', url: `${home.url}/rest` },
            { transport: 'jsonrpc', url: `${home.url}/second` },
          ])
        )
        home.routes.set('POST /first', pong)
        home.routes.set('POST /second', pong)

        expect((await agentAt(home.url, makeFactory()).invoke('ping')).toString()).toBe('pong')
        expect(posts()).toStrictEqual(['/first'])
      })

      it('skips malformed, userinfo and other-origin entries before the one on the card origin', async () => {
        home.routes.set(
          `GET ${CARD_PATH}`,
          offOriginCard([
            { transport: 'JSONRPC', url: 'http://[not-a-host' },
            { transport: 'JSONRPC', url: home.url.replace('http://', 'http://user:pw@') },
            { transport: 'HTTP+JSON', url: `${away.url}/rest` },
            { transport: 'JSONRPC', url: home.url.replace('127.0.0.1', 'localhost') },
            { transport: 'JSONRPC', url: `${home.url}/rpc` },
          ])
        )
        home.routes.set('POST /rpc', pong)

        expect((await agentAt(home.url, makeFactory()).invoke('ping')).toString()).toBe('pong')
        expect(posts()).toStrictEqual(['/rpc'])
      })

      it('uses the interface on the origin of a custom card path', async () => {
        home.routes.set('GET /cards/peer.json', offOriginCard([{ transport: 'JSONRPC', url: `${home.url}/rpc` }]))
        home.routes.set('POST /rpc', pong)
        const agent = new A2AAgent({
          url: home.url,
          agentCardPath: '/cards/peer.json',
          ...(makeFactory() !== undefined && { clientFactory: makeFactory()! }),
        })

        expect((await agent.invoke('ping')).toString()).toBe('pong')
        expect(posts()).toStrictEqual(['/rpc'])
      })

      it('refuses a card with no interface on the card origin, before a message', async () => {
        home.routes.set(
          `GET ${CARD_PATH}`,
          offOriginCard([
            { transport: 'JSONRPC', url: `${away.url}/rpc` },
            { transport: 'JSONRPC', url: home.url.replace('http://', 'http://user:pw@') },
          ])
        )

        await expect(agentAt(home.url, makeFactory()).invoke('ping')).rejects.toThrow(
          `Agent card lists no interface on ${home.url}`
        )
        expect(posts()).toStrictEqual([])
      })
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

type AgentCardArg = Parameters<ClientFactory['createFromAgentCard']>[0]
type CreatedClient = Awaited<ReturnType<ClientFactory['createFromUrl']>>
type FactoryOptions = NonNullable<ConstructorParameters<typeof ClientFactory>[0]>

const TRACE_SENTINEL = 'trace-sentinel-2b9e'

/** The options of {@link authFactory}, plus an interceptor that counts calls and adds a trace header. */
function authOptions(trace: { calls: number }): FactoryOptions {
  const options = authFactory().options
  const interceptor = {
    before: async (args: { options?: { serviceParameters?: Record<string, string> } }): Promise<void> => {
      trace.calls += 1
      args.options = {
        ...args.options,
        serviceParameters: { ...args.options?.serviceParameters, 'x-trace': TRACE_SENTINEL },
      }
    },
    after: async (): Promise<void> => {},
  }
  return { ...options, clientConfig: { ...options.clientConfig, interceptors: [interceptor] } } as FactoryOptions
}

/** Overrides `createFromAgentCard`, as an auth or tracing wrapper does, and records what it was called with. */
class CardFactory extends ClientFactory {
  readonly cardCalls: { self: unknown; card: AgentCardArg; client: CreatedClient }[] = []

  override async createFromAgentCard(card: AgentCardArg): Promise<CreatedClient> {
    const client = await super.createFromAgentCard(card)
    this.cardCalls.push({ self: this, card, client })
    return client
  }
}

/** Inherits the override of {@link CardFactory}. */
class InheritedCardFactory extends CardFactory {}

/** Overrides `createFromUrl`, which then owns the card fetch. */
class UrlFactory extends ClientFactory {
  urlCalls = 0

  override createFromUrl(url: string, path?: string): Promise<CreatedClient> {
    this.urlCalls += 1
    return super.createFromUrl(url, path)
  }
}

/** Overrides both methods. */
class BothFactory extends CardFactory {
  urlCalls = 0

  override createFromUrl(url: string, path?: string): Promise<CreatedClient> {
    this.urlCalls += 1
    return super.createFromUrl(url, path)
  }
}

/** A resolver of its own class, which counts its calls and delegates to the SDK's. */
class CountingResolver {
  calls = 0
  private readonly inner = new DefaultAgentCardResolver({ legacyCompat: { enabled: true } })

  resolve(url: string, path?: string): ReturnType<DefaultAgentCardResolver['resolve']> {
    this.calls += 1
    return this.inner.resolve(url, path)
  }
}

/**
 * `options` preferring the HTTP+JSON interface, which the mixed cards below list on another origin: only the
 * card check keeps the client on the JSON-RPC one of the card origin.
 */
function preferRest(options: FactoryOptions): FactoryOptions {
  return { ...options, preferredTransports: ['HTTP+JSON'] }
}

describe(`ClientFactory dispatch on @a2a-js/sdk ${major}`, () => {
  let home: Peer
  let away: Peer

  beforeEach(async () => {
    home = await peer()
    away = await peer()
    away.routes.set(`GET ${CARD_PATH}`, card(`${away.url}/`))
    away.routes.set('POST /', pong)
    home.routes.set(`GET ${CARD_PATH}`, card(`${home.url}/`))
    home.routes.set('POST /', pong)
  })

  afterEach(() => {
    expect(away.seen).toStrictEqual([])
  })

  it.each(['0.3.0', '0.2.0'])(
    'creates the client with a createFromAgentCard override, its interceptor and its auth (%s card)',
    async (protocolVersion) => {
      home.routes.set(`GET ${CARD_PATH}`, card(`${home.url}/`, { protocolVersion }))
      const trace = { calls: 0 }
      const factory = new CardFactory(authOptions(trace))

      const result = await agentAt(home.url, factory).invoke('ping')

      expect(result.toString()).toBe('pong')
      expect(factory.cardCalls).toHaveLength(1)
      expect(factory.cardCalls[0]!.self).toBe(factory)
      expect(trace.calls).toBeGreaterThan(0)
      const post = home.seen.find((seen) => seen.method === 'POST')
      expect(post?.headers['x-api-key']).toBe(HEADER_SENTINEL)
      expect(post?.headers['x-trace']).toBe(TRACE_SENTINEL)
    }
  )

  it('calls an inherited createFromAgentCard override', async () => {
    const factory = new InheritedCardFactory(authFactory().options)

    await agentAt(home.url, factory).invoke('ping')

    expect(factory.cardCalls).toHaveLength(1)
  })

  it('calls an arrow createFromAgentCard set on the instance, with the card kept on the origin', async () => {
    home.routes.set(
      `GET ${CARD_PATH}`,
      card(`${home.url}/`, { additionalInterfaces: [{ transport: 'HTTP+JSON', url: `${away.url}/` }] })
    )
    const factory = new ClientFactory(preferRest(authFactory().options))
    const base = factory.createFromAgentCard.bind(factory)
    const cards: AgentCardArg[] = []
    factory.createFromAgentCard = async (agentCard): Promise<CreatedClient> => {
      cards.push(agentCard)
      return base(agentCard)
    }

    const result = await agentAt(home.url, factory).invoke('ping')

    expect(result.toString()).toBe('pong')
    expect(JSON.stringify(cards)).not.toContain(away.url)
  })

  it('uses the client a createFromAgentCard override returns, keeping its transport on the origin', async () => {
    home.routes.set('POST /', (_seen, res) => redirect(res, 307, `${away.url}/`))
    const factory = authFactory()
    const base = factory.createFromAgentCard.bind(factory)
    let sent = 0
    factory.createFromAgentCard = async (agentCard): Promise<CreatedClient> => {
      const inner = await base(agentCard)
      return Object.assign(Object.create(inner) as CreatedClient, {
        sendMessageStream: (...args: Parameters<CreatedClient['sendMessageStream']>) => {
          sent += 1
          return inner.sendMessageStream(...args)
        },
      })
    }

    await expect(agentAt(home.url, factory).invoke('ping')).rejects.toThrow(
      `not on the agent card's origin ${home.url}`
    )
    expect(sent).toBe(1)
  })

  it('uses a custom client whose transport has no fetch hook as it is', async () => {
    const factory = authFactory()
    const custom = {
      transport: {},
      getAgentCard: async (): Promise<unknown> => ({ name: 'Custom' }),
      sendMessageStream: async function* (): AsyncGenerator<unknown> {
        yield (await import('../../../a2a/compat.js')).protocol().major === 'v1'
          ? {
              payload: {
                $case: 'message',
                value: { messageId: 'm', role: 2, parts: [{ content: { $case: 'text', value: 'custom' } }] },
              },
            }
          : { kind: 'message', messageId: 'm', role: 'agent', parts: [{ kind: 'text', text: 'custom' }] }
      },
    }
    factory.createFromAgentCard = async (): Promise<CreatedClient> => custom as unknown as CreatedClient

    const result = await agentAt(home.url, factory).invoke('ping')

    expect(result.toString()).toBe('custom')
    expect(custom.transport).toStrictEqual({})
  })

  it('keeps the factory card resolution when createFromAgentCard rejects, with the same error', async () => {
    const error = new Error('auth refused')
    const factory = new CardFactory(authFactory().options)
    factory.createFromAgentCard = async (): Promise<CreatedClient> => Promise.reject(error)

    await expect(agentAt(home.url, factory).invoke('ping')).rejects.toBe(error)
  })

  it('rejects with the error a synchronous createFromAgentCard throws', async () => {
    const error = new Error('sync refusal')
    const factory = authFactory()
    factory.createFromAgentCard = (): Promise<CreatedClient> => {
      throw error
    }

    await expect(agentAt(home.url, factory).invoke('ping')).rejects.toBe(error)
  })

  it('leaves card resolution to a createFromUrl override, and keeps its transport on the origin', async () => {
    home.routes.set(`GET ${CARD_PATH}`, card(`${away.url}/`))
    const factory = new UrlFactory(authFactory().options)

    // The override's own card fetch selects the interface on another origin; the transport refuses it.
    await expect(agentAt(home.url, factory).invoke('ping')).rejects.toThrow(
      `not on the agent card's origin ${home.url}`
    )
    expect(factory.urlCalls).toBe(1)
  })

  it('calls only createFromUrl when both are overridden, as the SDK does', async () => {
    const factory = new BothFactory(authFactory().options)

    const result = await agentAt(home.url, factory).invoke('ping')

    expect(result.toString()).toBe('pong')
    expect(factory.urlCalls).toBe(1)
    // The 1.x `createFromUrl` of the SDK does not go through `createFromAgentCard`; the 0.3 one does.
    expect(factory.cardCalls).toHaveLength(major === 'v1' ? 0 : 1)
  })

  it('treats a bound createFromUrl set on the instance as an override', async () => {
    const factory = authFactory()
    const bound = vi.fn(factory.createFromUrl.bind(factory))
    factory.createFromUrl = bound

    await agentAt(home.url, factory).invoke('ping')

    expect(bound).toHaveBeenCalledWith(home.url, undefined)
  })

  it('works with frozen options and a frozen factory', async () => {
    const options = Object.freeze({ ...authFactory().options })
    const factory = new CardFactory(options)
    Object.freeze(factory)

    const result = await agentAt(home.url, factory).invoke('ping')

    expect(result.toString()).toBe('pong')
    expect(factory.options).toBe(options)
  })

  it('keeps each agent on its own origin when they share a factory concurrently', async () => {
    away.routes.clear()
    const other = await peer()
    other.routes.set(`GET ${CARD_PATH}`, card(`${other.url}/`))
    other.routes.set('POST /', pong)
    const factory = new CardFactory(authFactory().options)

    const results = await Promise.all([
      agentAt(home.url, factory).invoke('ping'),
      agentAt(other.url, factory).invoke('ping'),
      agentAt(home.url, factory).invoke('ping'),
    ])

    expect(results.map(String)).toStrictEqual(['pong', 'pong', 'pong'])
    expect(factory.cardCalls).toHaveLength(3)
    expect(home.seen.filter((seen) => seen.method === 'POST')).toHaveLength(2)
    expect(other.seen.filter((seen) => seen.method === 'POST')).toHaveLength(1)
  })

  it('keeps the card of a factory shared across agents on each agent origin', async () => {
    const factory = new CardFactory(authFactory().options)
    home.routes.set(`GET ${CARD_PATH}`, card(`${away.url}/`))

    await expect(agentAt(home.url, factory).invoke('ping')).rejects.toThrow(
      `Agent card lists no interface on ${home.url}`
    )
    expect(factory.cardCalls).toHaveLength(0)
  })

  it('applies the card check to the card of a custom resolver class', async () => {
    home.routes.set(
      `GET ${CARD_PATH}`,
      card(`${home.url}/`, { additionalInterfaces: [{ transport: 'HTTP+JSON', url: `${away.url}/` }] })
    )
    const resolver = new CountingResolver()
    const factory = new CardFactory({ ...preferRest(authFactory().options), cardResolver: resolver } as FactoryOptions)

    const result = await agentAt(home.url, factory).invoke('ping')

    expect(result.toString()).toBe('pong')
    expect(resolver.calls).toBe(1)
    expect(factory.cardCalls).toHaveLength(1)
    expect(JSON.stringify(factory.cardCalls[0]!.card)).not.toContain(away.url)
  })

  it.runIf(major === 'v1')('refuses a 0.3-shaped card from a custom resolver, before creating a client', async () => {
    const factory = new CardFactory({
      ...authFactory().options,
      cardResolver: { resolve: async () => ({ url: `${away.url}/`, protocolVersion: '0.3.0' }) },
    } as unknown as FactoryOptions)

    await expect(agentAt(home.url, factory).invoke('ping')).rejects.toThrow('supportedInterfaces')
    expect(factory.cardCalls).toHaveLength(0)
  })

  it.each([
    ['without security schemes', {}],
    [
      'with security schemes',
      { securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'x-api-key' } }, security: [{ key: [] }] },
    ],
  ])('keeps the card the SDK resolves, %s', async (_case, fields) => {
    home.routes.set(`GET ${CARD_PATH}`, card(`${home.url}/`, fields))
    const expected = await (await authFactory().createFromUrl(home.url)).getAgentCard()
    const agent = agentAt(home.url, new CardFactory(authFactory().options))

    await agent.invoke('ping')

    // The 1.x card read back from protobuf JSON also lists its unset optional fields as undefined.
    const actual = await agent.getAgentCard()
    expect(actual).toEqual(expected)
    expect(actual.securitySchemes).toStrictEqual(expected.securitySchemes)
  })
})
