import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest'
import {
  Client,
  InMemoryTransport,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  isJSONRPCRequest,
} from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { McpClient, McpStartupTimeoutError, type McpClientConfig } from '../client.js'
import { McpTool } from '../../tools/mcp-tool.js'
import { logger } from '../../logging/index.js'

const transportFactory = vi.hoisted(() => ({ create: (): unknown => undefined }))

// Every transport a url-configured client builds is a fresh in-memory connection to a real server.
vi.mock('@modelcontextprotocol/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@modelcontextprotocol/client')>()),
  StreamableHTTPClientTransport: vi.fn(function () {
    return transportFactory.create()
  }),
}))

type ToolCallFailure = Error | { code: number; message: string }
type ToolResult = { content: { type: 'text'; text: string }[] }

/**
 * Stands in for a remote MCP server across restarts: each transport is a new session, which a test
 * can drop, refuse, hold while it starts, or answer with a transport or JSON-RPC failure.
 */
class FakeServer {
  readonly transports: InMemoryTransport[] = []
  toolCalls = 0
  readonly refuse = vi.fn<() => Error | undefined>(() => undefined)
  readonly beforeStart = vi.fn<() => Promise<void> | void>()
  readonly failToolCall = vi.fn<
    (session: number) => ToolCallFailure | undefined | Promise<ToolCallFailure | undefined>
  >(() => undefined)
  readonly tool = vi.fn<(session: number) => ToolResult | Promise<ToolResult>>(() => ok())

  createTransport(): InMemoryTransport {
    const session = this.transports.length
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    this.transports.push(clientTransport)
    const server = new McpServer({ name: 'reconnect-test-server', version: '1.0.0' })
    server.registerTool('echo', { inputSchema: { value: z.string() } }, () => this.tool(session))

    const start = clientTransport.start.bind(clientTransport)
    const send = clientTransport.send.bind(clientTransport)
    clientTransport.start = async (): Promise<void> => {
      await this.beforeStart()
      const error = this.refuse()
      if (error) throw error
      await server.connect(serverTransport)
      await start()
    }
    clientTransport.send = async (message, options): Promise<void> => {
      if (isJSONRPCRequest(message) && message.method === 'tools/call') {
        this.toolCalls++
        const failure = await this.failToolCall(session)
        if (failure instanceof Error) throw failure
        if (failure) {
          clientTransport.onmessage?.({ jsonrpc: '2.0', id: message.id, error: failure })
          return
        }
      }
      await send(message, options)
    }
    return clientTransport
  }

  async drop(): Promise<void> {
    await this.transports.at(-1)!.close()
  }
}

function ok(text = 'ok'): ToolResult {
  return { content: [{ type: 'text', text }] }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => (resolve = r))
  return { promise, resolve }
}

const sessionNotFound = (): SdkHttpError =>
  new SdkHttpError(
    SdkErrorCode.ClientHttpNotImplemented,
    'Error POSTing to endpoint: {"jsonrpc":"2.0","error":{"code":-32001,"message":"Session not found"},"id":null}',
    { status: 404, statusText: 'Not Found' }
  )
const connectionRefused = (): Error => new TypeError('fetch failed: server down')
const fetchFailed = (code: string): Error =>
  new TypeError(`fetch failed (${code})`, { cause: Object.assign(new Error(code), { code }) })

describe('McpClient autoReconnect', () => {
  let server: FakeServer
  let warn: MockInstance<typeof logger.warn>

  beforeEach(() => {
    vi.clearAllMocks()
    server = new FakeServer()
    transportFactory.create = (): unknown => server.createTransport()
    warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  async function connectClient(options: Partial<McpClientConfig> = {}): Promise<{ client: McpClient; tool: McpTool }> {
    const client = new McpClient({ url: 'https://example.com/mcp', autoReconnect: true, ...options })
    const [tool] = await client.listTools()
    return { client, tool: tool! }
  }

  function call(client: McpClient, tool: McpTool, signal?: AbortSignal): Promise<unknown> {
    return client.callTool(tool, { value: 'hi' }, signal ? { signal } : undefined)
  }

  function backoffDelays(): number[] {
    return warn.mock.calls.flatMap(([message]) => {
      const delay = /delay=<(\d+)ms>/.exec(String(message))?.[1]
      return delay === undefined ? [] : [Number(delay)]
    })
  }

  /** Advances fake timers until the promise settles, so backoff delays elapse instantly. */
  async function settle<T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> {
    let result: PromiseSettledResult<T> | undefined
    promise.then(
      (value) => (result = { status: 'fulfilled', value }),
      (reason: unknown) => (result = { status: 'rejected', reason })
    )
    for (let step = 0; result === undefined && step < 200; step++) await vi.advanceTimersByTimeAsync(100)
    return result!
  }

  it('fails a call on a dropped session without autoReconnect', async () => {
    const { client, tool } = await connectClient({ autoReconnect: false })
    await server.drop()

    await expect(call(client, tool)).rejects.toThrow('Not connected')

    expect(server.transports).toHaveLength(1)
  })

  it('does not rebuild a client that never connected', async () => {
    const { tool } = await connectClient()
    const client = new McpClient({ url: 'https://example.com/mcp', autoReconnect: true })
    server.refuse.mockReturnValue(connectionRefused())

    await expect(call(client, tool)).rejects.toThrow('server down')

    expect(server.transports).toHaveLength(2)
    expect(backoffDelays()).toEqual([])
  })

  it('reconnects when the session dropped between calls', async () => {
    const { client, tool } = await connectClient()
    await server.drop()

    await expect(call(client, tool)).resolves.toMatchObject(ok())

    expect(client.connectionState).toBe('connected')
    expect(server.transports).toHaveLength(2)
    expect(server.toolCalls).toBe(1)
  })

  it('retries once after the connection drops mid-call', async () => {
    const { client, tool } = await connectClient()
    server.tool.mockImplementationOnce(() => {
      void server.drop()
      return new Promise(() => {})
    })
    server.tool.mockReturnValue(ok('retried'))

    await expect(call(client, tool)).resolves.toMatchObject(ok('retried'))

    expect(server.toolCalls).toBe(2)
    expect(server.transports).toHaveLength(2)
  })

  it.each([
    { name: 'typescript server 404', failure: sessionNotFound },
    { name: 'json-rpc session not found', failure: () => ({ code: -32001, message: 'Session not found' }) },
    { name: 'json-rpc session terminated', failure: () => ({ code: -32600, message: 'Session terminated' }) },
  ])('replaces a session the server no longer knows ($name)', async ({ failure }) => {
    const { client, tool } = await connectClient()
    server.failToolCall.mockImplementation((session) => (session === 0 ? failure() : undefined))
    server.tool.mockReturnValue(ok('retried'))

    await expect(call(client, tool)).resolves.toMatchObject(ok('retried'))

    expect(server.toolCalls).toBe(2)
    expect(server.transports).toHaveLength(2)
  })

  it('retries at most once', async () => {
    const { client, tool } = await connectClient()
    server.failToolCall.mockReturnValue({ code: -32600, message: 'Session terminated' })

    await expect(call(client, tool)).rejects.toThrow('Session terminated')

    expect(server.toolCalls).toBe(2)
    expect(server.transports).toHaveLength(2)
  })

  it('does not retry a call that already rebuilt the session', async () => {
    const { client, tool } = await connectClient()
    await server.drop()
    server.failToolCall.mockReturnValue({ code: -32600, message: 'Session terminated' })

    await expect(call(client, tool)).rejects.toThrow('Session terminated')

    expect(server.toolCalls).toBe(1)
    expect(server.transports).toHaveLength(2)
  })

  it('does not retry tool errors', async () => {
    const { client, tool } = await connectClient()
    server.tool.mockRejectedValue(new Error('tool blew up'))

    await expect(call(client, tool)).resolves.toMatchObject({ isError: true })

    expect(server.toolCalls).toBe(1)
    expect(server.transports).toHaveLength(1)
  })

  it('does not treat a tool error mentioning a session as a lost session', async () => {
    const { client, tool } = await connectClient()
    server.failToolCall.mockReturnValue({ code: -32603, message: 'browser session not found' })

    await expect(call(client, tool)).rejects.toThrow('browser session not found')

    expect(server.toolCalls).toBe(1)
    expect(server.transports).toHaveLength(1)
  })

  it('resends without rebuilding when a closed connection leaves the session ready', async () => {
    const { client, tool } = await connectClient()
    server.failToolCall.mockImplementation(() => new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed'))

    await expect(call(client, tool)).rejects.toThrow('Connection closed')

    expect(server.toolCalls).toBe(2)
    expect(server.transports).toHaveLength(1)
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining('mcp session lost, retrying tool call once'),
    ])
  })

  it.each([
    { error: new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed'), lost: true },
    { error: new SdkError(SdkErrorCode.NotConnected, 'Not connected'), lost: true },
    // The vendor client closes locally with SdkError; a -32000 reply came from a server that got the call.
    { error: { code: -32000, message: 'Connection closed' }, lost: false },
    { error: { code: -32600, message: 'Session terminated' }, lost: true },
    { error: { code: -32001, message: 'Session not found' }, lost: true },
    { error: sessionNotFound(), lost: true },
    { error: { code: -32001, message: 'Request timed out' }, lost: false },
    { error: new SdkError(SdkErrorCode.RequestTimeout, 'Request timed out'), lost: false },
    { error: { code: -32000, message: 'tool failed' }, lost: false },
    {
      error: new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'Error POSTing to endpoint: session not found', {
        status: 500,
      }),
      lost: false,
    },
    { error: fetchFailed('ECONNREFUSED'), lost: true },
    { error: fetchFailed('ENOTFOUND'), lost: true },
    // Like Python: a request cut off on the network is resent even though it may have reached the server.
    { error: fetchFailed('UND_ERR_SOCKET'), lost: true },
    { error: fetchFailed('EAI_AGAIN'), lost: true },
    // The server got the request and is still working on it.
    { error: fetchFailed('UND_ERR_HEADERS_TIMEOUT'), lost: false },
    { error: fetchFailed('EACCES'), lost: false },
    { error: new TypeError('not a network failure'), lost: false },
    { error: new Error('tool raised'), lost: false },
  ])('decides a lost session by the error: $error.message is lost=$lost', async ({ error, lost }) => {
    const { client, tool } = await connectClient()
    server.failToolCall.mockReturnValueOnce(error)

    const outcome = call(client, tool)

    await (lost ? expect(outcome).resolves.toMatchObject(ok()) : expect(outcome).rejects.toBeDefined())
    expect(server.toolCalls).toBe(lost ? 2 : 1)
  })

  it('keeps listed tools usable after a failed reconnect, and the next call tries again', async () => {
    vi.useFakeTimers()
    const { client, tool } = await connectClient()
    await server.drop()
    server.refuse.mockReturnValue(connectionRefused())

    const failed = await settle(call(client, tool))

    expect(failed).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({ message: expect.stringContaining('server down') }),
    })
    expect(server.toolCalls).toBe(0)

    server.refuse.mockReturnValue(undefined)
    await expect(call(client, tool)).resolves.toMatchObject(ok())

    expect(client.connectionState).toBe('connected')
    expect(server.transports).toHaveLength(1 + 4 + 1)
  })

  it('backs off while the server is still restarting', async () => {
    vi.useFakeTimers()
    const { client, tool } = await connectClient()
    await server.drop()
    server.refuse.mockReturnValueOnce(connectionRefused()).mockReturnValueOnce(connectionRefused())

    await expect(settle(call(client, tool))).resolves.toMatchObject({ status: 'fulfilled', value: ok() })

    expect(backoffDelays()).toEqual([500, 1000])
    expect(server.transports).toHaveLength(4)
    expect(server.toolCalls).toBe(1)
  })

  it('backs off when a call finds the server down and a new session once it is back', async () => {
    vi.useFakeTimers()
    const { client, tool } = await connectClient()
    server.failToolCall.mockImplementation((session) => (session === 0 ? fetchFailed('ECONNREFUSED') : undefined))
    server.refuse.mockReturnValueOnce(connectionRefused())

    await expect(settle(call(client, tool))).resolves.toMatchObject({ status: 'fulfilled', value: ok() })

    expect(backoffDelays()).toEqual([500])
    expect(server.transports).toHaveLength(3)
    expect(server.toolCalls).toBe(2)
  })

  it('gives up after the maximum number of attempts', async () => {
    vi.useFakeTimers()
    const { client, tool } = await connectClient()
    await server.drop()
    server.refuse.mockReturnValue(connectionRefused())

    await expect(settle(call(client, tool))).resolves.toMatchObject({ status: 'rejected' })

    expect(backoffDelays()).toEqual([500, 1000, 2000])
    expect(server.transports).toHaveLength(1 + 4)
    expect(server.toolCalls).toBe(0)
  })

  it('does not retry after an attempt that waited out the startup timeout', async () => {
    vi.useFakeTimers()
    const { client, tool } = await connectClient({ startupTimeout: 100 })
    await server.drop()
    server.beforeStart.mockImplementation(() => delay(500))
    server.refuse.mockReturnValue(new Error('too late'))

    const failed = await settle(call(client, tool))

    expect(failed).toEqual({ status: 'rejected', reason: new McpStartupTimeoutError('strands-agents-ts-sdk', 100) })
    expect(backoffDelays()).toEqual([])
    expect(server.transports).toHaveLength(2)
  })

  it('stops retrying once the next backoff delay would overrun the startup timeout', async () => {
    vi.useFakeTimers()
    const { client, tool } = await connectClient({ startupTimeout: 400 })
    await server.drop()
    server.beforeStart.mockImplementation(() => delay(200))
    server.refuse.mockReturnValue(new Error('slow refusal'))

    const failed = await settle(call(client, tool))

    expect(failed).toEqual({ status: 'rejected', reason: new Error('slow refusal') })
    expect(backoffDelays()).toEqual([])
    expect(server.transports).toHaveLength(2)
  })

  it('gives a later attempt only what is left of the startup timeout', async () => {
    vi.useFakeTimers()
    const { client, tool } = await connectClient({ startupTimeout: 2000 })
    await server.drop()
    server.beforeStart.mockImplementationOnce(() => delay(300))
    server.refuse.mockReturnValueOnce(connectionRefused())
    const connect = vi.spyOn(Client.prototype, 'connect')

    await expect(settle(call(client, tool))).resolves.toMatchObject({ status: 'fulfilled', value: ok() })

    expect(backoffDelays()).toEqual([500])
    expect(connect.mock.calls.map(([, options]) => options?.timeout)).toEqual([2000, 2000 - 300 - 500])
  })

  it('fails callers queued behind a failed reconnect fast', async () => {
    vi.useFakeTimers()
    const { client, tool } = await connectClient()
    await server.drop()
    server.refuse.mockReturnValue(connectionRefused())

    const results = await settle(Promise.allSettled([0, 1, 2, 3].map(() => call(client, tool))))

    expect(results).toMatchObject({ status: 'fulfilled', value: Array(4).fill({ status: 'rejected' }) })
    expect(backoffDelays()).toEqual([500, 1000, 2000])
    expect(server.transports).toHaveLength(1 + 4 + 3)

    // Once the cooldown has passed the next call backs off again.
    vi.advanceTimersByTime(5000)
    await settle(call(client, tool))
    expect(backoffDelays()).toEqual([500, 1000, 2000, 500, 1000, 2000])

    // A successful connect, here a manual one, disarms the cooldown.
    server.refuse.mockReturnValue(undefined)
    await client.connect(true)
    await server.drop()
    server.refuse.mockReturnValue(connectionRefused())
    await settle(call(client, tool))
    expect(backoffDelays()).toHaveLength(9)
  })

  it('shares one reconnect between concurrent calls', async () => {
    const { client, tool } = await connectClient()
    await server.drop()

    const results = await Promise.all(Array.from({ length: 8 }, () => call(client, tool)))

    expect(results).toEqual(Array(8).fill(expect.objectContaining(ok())))
    expect(server.transports).toHaveLength(2)
    expect(server.toolCalls).toBe(8)
  })

  it('waits for another caller’s reconnect that is still starting', async () => {
    const { client, tool } = await connectClient()
    await server.drop()
    const startReached = deferred()
    const releaseStart = deferred()
    server.beforeStart.mockImplementationOnce(async () => {
      startReached.resolve()
      await releaseStart.promise
    })

    const first = call(client, tool)
    await startReached.promise
    const second = call(client, tool)
    releaseStart.resolve()

    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining(ok()),
      expect.objectContaining(ok()),
    ])
    expect(server.transports).toHaveLength(2)
    expect(server.toolCalls).toBe(2)
  })

  it('leaves the client disconnected when disconnect lands during a reconnect', async () => {
    const { client, tool } = await connectClient()
    await server.drop()
    const startReached = deferred()
    const releaseStart = deferred()
    server.beforeStart.mockImplementationOnce(async () => {
      startReached.resolve()
      await releaseStart.promise
    })

    const pending = call(client, tool)
    await startReached.promise
    await client.disconnect()
    releaseStart.resolve()

    await expect(pending).rejects.toThrow('MCP client disconnected')
    expect(client.connectionState).toBe('disconnected')
    expect(server.transports).toHaveLength(2)
    expect(server.toolCalls).toBe(0)
  })

  it('does not treat an explicit disconnect as a dropped session', async () => {
    const { client, tool } = await connectClient()
    await client.disconnect()
    server.refuse.mockReturnValue(connectionRefused())

    await expect(call(client, tool)).rejects.toThrow('server down')

    expect(server.transports).toHaveLength(2)
    expect(backoffDelays()).toEqual([])
  })

  it('replaces a terminated session once for concurrent calls that fail on it', async () => {
    const { client, tool } = await connectClient()
    const allSent = deferred()
    let sentOnFirstSession = 0
    server.failToolCall.mockImplementation(async (session) => {
      if (session !== 0) return undefined
      if (++sentOnFirstSession === 4) allSent.resolve()
      await allSent.promise
      return { code: -32600, message: 'Session terminated' }
    })

    const results = await Promise.all([0, 1, 2, 3].map(() => call(client, tool)))

    expect(results).toEqual(Array(4).fill(expect.objectContaining(ok())))
    expect(server.transports).toHaveLength(2)
    expect(server.toolCalls).toBe(8)
  })

  it('replaces a terminated session on the first call of a client that connected lazily', async () => {
    const client = new McpClient({ url: 'https://example.com/mcp', autoReconnect: true })
    const tool = new McpTool({ name: 'echo', description: '', inputSchema: { type: 'object' }, client })
    server.failToolCall.mockImplementation((session) => (session === 0 ? sessionNotFound() : undefined))

    await expect(call(client, tool)).resolves.toEqual(expect.objectContaining(ok()))
    expect(server.transports).toHaveLength(2)
  })

  it('fails an in-flight call over to the session another caller rebuilt', async () => {
    const { client, tool } = await connectClient()
    const inFlight = deferred()
    server.tool.mockImplementationOnce(() => {
      inFlight.resolve()
      return new Promise(() => {})
    })
    server.failToolCall.mockImplementation((session) =>
      session === 0 && server.toolCalls === 2 ? { code: -32600, message: 'Session terminated' } : undefined
    )

    const slow = call(client, tool)
    await inFlight.promise
    const reconnecting = call(client, tool)

    await expect(Promise.all([reconnecting, slow])).resolves.toEqual([
      expect.objectContaining(ok()),
      expect.objectContaining(ok()),
    ])
    expect(server.transports).toHaveLength(2)
  })

  it('lists tools while a reconnect is in flight', async () => {
    const { client, tool } = await connectClient({ continueOnError: true })
    await server.drop()
    const startReached = deferred()
    const releaseStart = deferred()
    server.beforeStart.mockImplementationOnce(async () => {
      startReached.resolve()
      await releaseStart.promise
    })

    const pending = call(client, tool)
    await startReached.promise
    const listing = client.listTools()
    releaseStart.resolve()

    expect((await listing).map((listed) => listed.name)).toEqual(['echo'])
    await expect(pending).resolves.toMatchObject(ok())
    expect(client.connectionState).toBe('connected')
  })

  it('rebuilds a connection that failed under continueOnError', async () => {
    vi.useFakeTimers()
    const { client, tool } = await connectClient({ continueOnError: true })
    await server.drop()
    server.refuse.mockReturnValueOnce(connectionRefused())

    await expect(settle(call(client, tool))).resolves.toMatchObject({ status: 'fulfilled', value: ok() })

    expect(backoffDelays()).toEqual([500])
    expect(server.transports).toHaveLength(3)
  })

  it('rebuilds the session for a call that runs through tasksConfig', async () => {
    const { client, tool } = await connectClient({ tasksConfig: {} })
    await server.drop()

    await expect(call(client, tool)).resolves.toMatchObject(ok())

    expect(server.transports).toHaveLength(2)
  })

  it('restarts a caller-supplied transport in place instead of building one', async () => {
    vi.useFakeTimers()
    const transport = server.createTransport()
    const client = new McpClient({ transport, autoReconnect: true })
    const [tool] = await client.listTools()
    server.failToolCall.mockReturnValue({ code: -32600, message: 'Session terminated' })
    const restart = vi.spyOn(transport, 'start')

    await settle(call(client, tool!))

    expect(StreamableHTTPClientTransport).not.toHaveBeenCalled()
    expect(restart).toHaveBeenCalled()
    expect(server.transports).toEqual([transport])
  })

  it('does not rebuild a legacy SSE client', async () => {
    const { tool } = await connectClient()
    const refuse = (): Promise<never> => Promise.reject(connectionRefused())
    const transport = new SSEClientTransport(new URL('https://example.com/sse'), { fetch: refuse })
    const client = new McpClient({ transport, autoReconnect: true, continueOnError: true })
    await client.connect()
    warn.mockClear()

    await expect(call(client, tool)).rejects.toThrow('MCP server failed to connect. Call connect(true) to retry.')

    expect(warn).not.toHaveBeenCalled()
    await client.disconnect()
  })

  it('says how to reconnect when a caller-supplied transport cannot start again', async () => {
    vi.useFakeTimers()
    const transport = server.createTransport()
    const client = new McpClient({ transport, autoReconnect: true })
    const [tool] = await client.listTools()
    await server.drop()
    server.refuse.mockReturnValue(new Error('StreamableHTTPClientTransport already started!'))

    const failed = await settle(call(client, tool!))

    expect(failed).toEqual({
      status: 'rejected',
      reason: new Error(
        'MCP transport could not be reconnected; pass "url" or a transport factory to reconnect on a new transport: StreamableHTTPClientTransport already started!'
      ),
    })
    expect(backoffDelays()).toEqual([500, 1000, 2000])
    expect(server.transports).toEqual([transport])
  })

  it('fails a call waiting out the reconnect backoff as soon as the client disconnects', async () => {
    vi.useFakeTimers()
    const { client, tool } = await connectClient()
    await server.drop()
    server.refuse.mockReturnValue(connectionRefused())
    const backoffReached = deferred()
    warn.mockImplementation((message) => {
      if (String(message).includes('mcp reconnect failed, retrying')) backoffReached.resolve()
    })

    const pending = call(client, tool)
    await backoffReached.promise
    await client.disconnect()

    await expect(pending).rejects.toThrow('MCP client disconnected')
    expect(vi.getTimerCount()).toBe(0)
    expect(server.transports).toHaveLength(2)
  })

  describe('transport factory', () => {
    function factoryClient(createTransport: () => InMemoryTransport = () => server.createTransport()): McpClient {
      return new McpClient({ transport: createTransport, autoReconnect: true })
    }

    it('reconnects on a new transport from the factory', async () => {
      const client = factoryClient()
      const [tool] = await client.listTools()
      await server.drop()

      await expect(call(client, tool!)).resolves.toMatchObject(ok())

      expect(server.transports).toHaveLength(2)
    })

    it('does not rebuild a stdio transport', async () => {
      const client = factoryClient(() => Object.assign(server.createTransport(), { stderr: null, pid: 1234 }))
      const [tool] = await client.listTools()
      await server.drop()

      await expect(call(client, tool!)).rejects.toThrow('Not connected')

      expect(server.transports).toHaveLength(1)
    })

    it('closes a rebuilt connection a consumer opened once the last consumer leaves', async () => {
      const client = factoryClient()
      client.addConsumer('agent')
      const [tool] = await client.loadTools()
      await server.drop()
      await call(client, tool!)

      await client.removeConsumer('agent')

      expect(client.connectionState).toBe('disconnected')
    })

    it('leaves a rebuilt connection the user opened connected after the last consumer leaves', async () => {
      const client = factoryClient()
      await client.connect()
      client.addConsumer('agent')
      const [tool] = await client.loadTools()
      await server.drop()
      await call(client, tool!)

      await client.removeConsumer('agent')

      expect(client.connectionState).toBe('connected')
    })

    it('closes a connection a consumer’s tool call reopened after a manual disconnect', async () => {
      const client = factoryClient()
      client.addConsumer('agent')
      const [tool] = await client.loadTools()
      await client.disconnect()
      await call(client, tool!)

      await client.removeConsumer('agent')

      expect(client.connectionState).toBe('disconnected')
    })
  })

  describe('cancellation', () => {
    it('skips the reconnect for a call cancelled before it starts, leaving recovery to a later call', async () => {
      const { client, tool } = await connectClient()
      await server.drop()
      server.refuse.mockReturnValue(connectionRefused())
      const controller = new AbortController()
      controller.abort()

      await expect(call(client, tool, controller.signal)).rejects.toThrow('aborted')

      expect(server.transports).toHaveLength(1)
      expect(server.toolCalls).toBe(0)

      server.refuse.mockReturnValue(undefined)
      await expect(call(client, tool)).resolves.toMatchObject(ok())
      expect(server.transports).toHaveLength(2)
    })

    it.each([
      { name: 'retry', sessionDropped: false },
      { name: 'initial-reconnect', sessionDropped: true },
    ])('does not let a failed attempt mask cancellation ($name)', async ({ sessionDropped }) => {
      vi.useFakeTimers()
      const { client, tool } = await connectClient()
      if (sessionDropped) await server.drop()
      else server.failToolCall.mockReturnValue({ code: -32600, message: 'Session terminated' })
      const controller = new AbortController()
      server.refuse.mockImplementationOnce(() => {
        controller.abort()
        return connectionRefused()
      })

      await expect(call(client, tool, controller.signal)).rejects.toThrow('aborted')

      expect(server.transports).toHaveLength(2)
      expect(backoffDelays()).toEqual([])

      server.failToolCall.mockReturnValue(undefined)
      server.refuse.mockReturnValueOnce(connectionRefused())
      await expect(settle(call(client, tool))).resolves.toMatchObject({ status: 'fulfilled', value: ok() })
      expect(server.transports).toHaveLength(4)
      expect(backoffDelays()).toEqual([500])
    })

    it('interrupts the reconnect backoff', async () => {
      const { client, tool } = await connectClient()
      await server.drop()
      server.refuse.mockReturnValue(connectionRefused())
      const controller = new AbortController()
      warn.mockImplementation((message) => {
        if (String(message).includes('mcp reconnect failed, retrying')) controller.abort()
      })

      await expect(call(client, tool, controller.signal)).rejects.toThrow('aborted')

      expect(server.transports).toHaveLength(2)
      expect(server.toolCalls).toBe(0)

      server.refuse.mockReturnValue(undefined)
      await expect(call(client, tool)).resolves.toMatchObject(ok())
      expect(server.transports).toHaveLength(3)
    })

    it('keeps the shared reconnect and its backoff going when one of its callers cancels', async () => {
      vi.useFakeTimers()
      const { client, tool } = await connectClient()
      await server.drop()
      server.refuse.mockReturnValueOnce(connectionRefused()).mockReturnValueOnce(connectionRefused())
      const backoffReached = deferred()
      warn.mockImplementation((message) => {
        if (String(message).includes('mcp reconnect failed, retrying')) backoffReached.resolve()
      })
      const controller = new AbortController()

      const cancelled = call(client, tool, controller.signal)
      await backoffReached.promise
      const waiting = call(client, tool)
      await vi.advanceTimersByTimeAsync(0)
      controller.abort()

      await expect(cancelled).rejects.toThrow('aborted')
      await expect(settle(waiting)).resolves.toMatchObject({ status: 'fulfilled', value: ok() })
      expect(backoffDelays()).toEqual([500, 1000])
      expect(server.transports).toHaveLength(4)
      expect(server.toolCalls).toBe(1)
    })

    it.each([
      { name: 'retry', sessionDropped: false },
      { name: 'initial-reconnect', sessionDropped: true },
    ])(
      'keeps a connection completed during cancellation without replaying the call ($name)',
      async ({ sessionDropped }) => {
        const { client, tool } = await connectClient()
        if (sessionDropped) await server.drop()
        else server.failToolCall.mockReturnValueOnce({ code: -32600, message: 'Session terminated' })
        const controller = new AbortController()
        server.beforeStart.mockImplementationOnce(() => controller.abort())

        await expect(call(client, tool, controller.signal)).rejects.toThrow('aborted')
        expect(server.toolCalls).toBe(sessionDropped ? 0 : 1)

        await expect(call(client, tool)).resolves.toMatchObject(ok())
        expect(client.connectionState).toBe('connected')
        expect(server.transports).toHaveLength(2)
        expect(server.toolCalls).toBe(sessionDropped ? 1 : 2)
      }
    )

    it('lets a cancelled waiter leave while another caller’s reconnect continues', async () => {
      const { client, tool } = await connectClient()
      await server.drop()
      const startReached = deferred()
      const releaseStart = deferred()
      server.beforeStart.mockImplementationOnce(async () => {
        startReached.resolve()
        await releaseStart.promise
      })
      const controller = new AbortController()

      const reconnecting = call(client, tool)
      await startReached.promise
      const cancelled = call(client, tool, controller.signal)
      controller.abort()

      await expect(cancelled).rejects.toThrow('aborted')
      let settled = false
      void reconnecting.finally(() => (settled = true))
      await Promise.resolve()
      expect(settled).toBe(false)

      releaseStart.resolve()
      await expect(reconnecting).resolves.toMatchObject(ok())
      expect(server.transports).toHaveLength(2)
      expect(server.toolCalls).toBe(1)
    })
  })
})
