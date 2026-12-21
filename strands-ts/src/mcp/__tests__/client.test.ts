import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  Client,
  ProtocolError,
  ProtocolErrorCode,
  UrlElicitationRequiredError,
  StreamableHTTPClientTransport,
  ClientCredentialsProvider,
  type Transport,
  type LoggingMessageNotificationParams,
} from '@modelcontextprotocol/client'
import { McpClient, McpStartupTimeoutError } from '../client.js'
import { McpTool } from '../../tools/mcp-tool.js'
import { ToolValidationError } from '../../errors.js'
import { JsonBlock, type TextBlock, type ToolResultBlock } from '../../types/messages.js'
import type { JSONValue } from '../../types/json.js'
import { ImageBlock } from '../../types/media.js'
import type { LocalAgent } from '../../types/agent.js'
import type { ToolContext } from '../../tools/tool.js'
import type { ElicitationCallback } from '../../types/elicitation.js'
import { context, propagation, trace, TraceFlags } from '@opentelemetry/api'
import type { SpanContext } from '@opentelemetry/api'
import { logger } from '../../logging/index.js'

// Only the constructible surfaces are mocked; the error classes and other exports stay real so
// instanceof checks in the code under test keep working.
vi.mock('@modelcontextprotocol/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@modelcontextprotocol/client')>()),
  StreamableHTTPClientTransport: vi.fn(function () {
    return { start: vi.fn(), send: vi.fn(), close: vi.fn() }
  }),
  ClientCredentialsProvider: vi.fn(function () {
    return { redirectUrl: undefined, clientMetadata: { client_id: 'test' } }
  }),
  Client: vi.fn(function () {
    return {
      connect: vi.fn(),
      close: vi.fn(),
      listTools: vi.fn(),
      callTool: vi.fn(),
      listPrompts: vi.fn(),
      getPrompt: vi.fn(),
      listResources: vi.fn(),
      readResource: vi.fn(),
      listResourceTemplates: vi.fn(),
      setRequestHandler: vi.fn(),
      setNotificationHandler: vi.fn(),
      getServerCapabilities: vi.fn(),
      getServerVersion: vi.fn(),
      getInstructions: vi.fn(),
    }
  }),
}))

vi.mock('../../tools/tool.js', () => ({
  Tool: class {},
  createErrorResult: (err: unknown, toolUseId: string) => ({
    type: 'toolResultBlock',
    status: 'error',
    toolUseId,
    content: [{ type: 'textBlock', text: err instanceof Error ? err.message : String(err) }],
  }),
}))

/**
 * Executes a tool stream to completion and returns the final result.
 */
async function runTool<T>(gen: AsyncGenerator<unknown, T, unknown>): Promise<T> {
  let result = await gen.next()
  while (!result.done) {
    result = await gen.next()
  }
  return result.value as T
}

/**
 * Mock an active span with a valid trace ID via trace.getSpan,
 * and stub propagation.inject to populate the carrier with a traceparent.
 */
function mockActiveSpan(traceId: string = '1234567890abcdef1234567890abcdef', traceFlags = TraceFlags.SAMPLED): void {
  const mockSpan = {
    spanContext: () =>
      ({
        traceId,
        spanId: '1234567890abcdef',
        traceFlags,
      }) as SpanContext,
  }
  vi.spyOn(trace, 'getSpan').mockReturnValue(mockSpan as unknown as ReturnType<typeof trace.getSpan>)
  vi.spyOn(propagation, 'inject').mockImplementation((_context, carrier) => {
    if (carrier && typeof carrier === 'object') {
      ;(carrier as Record<string, string>).traceparent = `00-${traceId}-1234567890abcdef-01`
    }
  })
}

const mockTransport = {
  connect: vi.fn(),
  close: vi.fn(),
  send: vi.fn(),
} as unknown as Transport

describe('MCP Integration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function createElicitationClient(callback: ElicitationCallback) {
    const resultsLengthBefore = vi.mocked(Client).mock.results.length
    const elicitClient = new McpClient({
      applicationName: 'TestApp',
      transport: mockTransport,
      elicitationCallback: callback,
    })
    const elicitSdkClientMock = vi.mocked(Client).mock.results[resultsLengthBefore]!.value
    return { elicitClient, elicitSdkClientMock }
  }

  async function connectAndGetElicitationHandler(callback: ElicitationCallback) {
    const { elicitClient, elicitSdkClientMock } = createElicitationClient(callback)
    await elicitClient.connect()
    const handler = elicitSdkClientMock.setRequestHandler.mock.calls[0]![1]
    return { handler, elicitSdkClientMock }
  }

  describe('McpClient', () => {
    let client: McpClient
    let sdkClientMock: {
      connect: ReturnType<typeof vi.fn>
      close: ReturnType<typeof vi.fn>
      listTools: ReturnType<typeof vi.fn>
      callTool: ReturnType<typeof vi.fn>
      setRequestHandler: ReturnType<typeof vi.fn>
      setNotificationHandler: ReturnType<typeof vi.fn>
      getServerCapabilities: ReturnType<typeof vi.fn>
      getServerVersion: ReturnType<typeof vi.fn>
      getInstructions: ReturnType<typeof vi.fn>
    }

    beforeEach(() => {
      client = new McpClient({
        applicationName: 'TestApp',
        transport: mockTransport,
      })
      sdkClientMock = vi.mocked(Client).mock.results[0]!.value
    })

    it('initializes SDK client with correct configuration', () => {
      expect(Client).toHaveBeenCalledWith(
        { name: 'TestApp', version: '0.0.1' },
        expect.objectContaining({
          versionNegotiation: { mode: 'auto' },
          listChanged: expect.objectContaining({
            tools: expect.objectContaining({ autoRefresh: false, debounceMs: 300 }),
          }),
        })
      )
    })

    // Only stdio treats a probe timeout as the legacy fallback, so only a stdio-shaped
    // transport gets a share of the startup budget; the quarter leaves the fallback's second
    // launch and initialize handshake room inside the rest.
    it('gives a stdio transport a quarter of the startup budget as the probe timeout', () => {
      const stdioShapedTransport = {
        connect: vi.fn(),
        close: vi.fn(),
        send: vi.fn(),
        stderr: null,
        pid: 1234,
      } as unknown as Transport

      new McpClient({ applicationName: 'TestApp', transport: stdioShapedTransport })
      expect(Client).toHaveBeenLastCalledWith(
        { name: 'TestApp', version: '0.0.1' },
        expect.objectContaining({ versionNegotiation: { mode: 'auto', probe: { timeoutMs: 7500 } } })
      )

      new McpClient({ applicationName: 'TestApp', transport: stdioShapedTransport, startupTimeout: 8000 })
      expect(Client).toHaveBeenLastCalledWith(
        { name: 'TestApp', version: '0.0.1' },
        expect.objectContaining({ versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2000 } } })
      )
    })

    it('gives a stdio transport factory the probe timeout on its first connect', async () => {
      const stdioShapedTransport = {
        start: vi.fn(),
        close: vi.fn(),
        send: vi.fn(),
        stderr: null,
        pid: 1234,
      } as unknown as Transport
      const client = new McpClient({
        applicationName: 'TestApp',
        transport: () => stdioShapedTransport,
        startupTimeout: 8000,
      })

      await client.connect()

      expect(Client).toHaveBeenLastCalledWith(
        { name: 'TestApp', version: '0.0.1' },
        expect.objectContaining({ versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2000 } } })
      )
      expect(vi.mocked(Client).mock.results.at(-1)!.value.connect).toHaveBeenCalledWith(stdioShapedTransport, {
        timeout: 8000,
      })
    })

    // On HTTP a probe timeout is a hard error and the probe absorbs the server's cold start,
    // so a url-configured client keeps the vendor default: the full request timeout.
    it('gives a url-configured client no probe timeout', () => {
      new McpClient({ applicationName: 'TestApp', url: 'https://example.com/mcp', startupTimeout: 8000 })

      expect(Client).toHaveBeenLastCalledWith(
        { name: 'TestApp', version: '0.0.1' },
        expect.objectContaining({ versionNegotiation: { mode: 'auto' } })
      )
    })

    it('passes listMaxPages to the SDK client when set', () => {
      new McpClient({ applicationName: 'TestApp', transport: mockTransport, listMaxPages: 5 })

      expect(Client).toHaveBeenLastCalledWith(
        { name: 'TestApp', version: '0.0.1' },
        expect.objectContaining({ listMaxPages: 5 })
      )
    })

    it('omits listMaxPages when unset so the SDK default applies', () => {
      new McpClient({ applicationName: 'TestApp', transport: mockTransport })

      expect(vi.mocked(Client).mock.calls.at(-1)![1]).not.toHaveProperty('listMaxPages')
    })

    it('injects trace context into tool arguments when active span exists', async () => {
      mockActiveSpan()
      const tool = new McpTool({ name: 'calc', description: '', inputSchema: {}, client })
      sdkClientMock.callTool.mockResolvedValue({ content: [] })

      await client.callTool(tool, { op: 'add' })

      const callArgs = sdkClientMock.callTool.mock.calls[0]![0]
      expect(callArgs.arguments).toStrictEqual({
        op: 'add',
        _meta: { traceparent: '00-1234567890abcdef1234567890abcdef-1234567890abcdef-01' },
      })
    })

    it('merges trace context with existing _meta field', async () => {
      mockActiveSpan()
      const tool = new McpTool({ name: 'calc', description: '', inputSchema: {}, client })
      sdkClientMock.callTool.mockResolvedValue({ content: [] })

      await client.callTool(tool, { op: 'add', _meta: { progressToken: 'tok-1' } })

      const callArgs = sdkClientMock.callTool.mock.calls[0]![0]
      expect(callArgs.arguments).toStrictEqual({
        op: 'add',
        _meta: {
          progressToken: 'tok-1',
          traceparent: '00-1234567890abcdef1234567890abcdef-1234567890abcdef-01',
        },
      })
    })

    it('passes args unchanged when no active span exists', async () => {
      const tool = new McpTool({ name: 'calc', description: '', inputSchema: {}, client })
      sdkClientMock.callTool.mockResolvedValue({ content: [] })

      await client.callTool(tool, { op: 'add' })

      const callArgs = sdkClientMock.callTool.mock.calls[0]![0]
      expect(callArgs.arguments).toStrictEqual({ op: 'add' })
    })

    it('passes args unchanged when span has empty trace ID', async () => {
      mockActiveSpan('', TraceFlags.NONE)
      const tool = new McpTool({ name: 'calc', description: '', inputSchema: {}, client })
      sdkClientMock.callTool.mockResolvedValue({ content: [] })

      await client.callTool(tool, { op: 'add' })

      const callArgs = sdkClientMock.callTool.mock.calls[0]![0]
      expect(callArgs.arguments).toStrictEqual({ op: 'add' })
    })

    it('passes args unchanged when context injection fails', async () => {
      vi.spyOn(context, 'active').mockImplementation(() => {
        throw new Error('Context error')
      })
      const tool = new McpTool({ name: 'calc', description: '', inputSchema: {}, client })
      sdkClientMock.callTool.mockResolvedValue({ content: [] })

      await client.callTool(tool, { op: 'add' })

      const callArgs = sdkClientMock.callTool.mock.calls[0]![0]
      expect(callArgs.arguments).toStrictEqual({ op: 'add' })
    })

    it('skips trace context injection when disableMcpInstrumentation is true', async () => {
      mockActiveSpan()
      const noInstrClient = new McpClient({
        applicationName: 'TestApp',
        transport: mockTransport,
        disableMcpInstrumentation: true,
      })
      const noInstrSdkMock = vi.mocked(Client).mock.results.at(-1)!.value
      noInstrSdkMock.callTool.mockResolvedValue({ content: [] })

      const tool = new McpTool({ name: 'calc', description: '', inputSchema: {}, client: noInstrClient })

      await noInstrClient.callTool(tool, { op: 'add' })

      const callArgs = noInstrSdkMock.callTool.mock.calls[0]![0]
      expect(callArgs.arguments).toStrictEqual({ op: 'add' })
    })

    it('manages connection state lazily', async () => {
      await client.connect()
      expect(sdkClientMock.connect).toHaveBeenCalledTimes(1)

      await client.connect()
      expect(sdkClientMock.connect).toHaveBeenCalledTimes(1)
    })

    it('supports forced reconnection', async () => {
      await client.connect()
      await client.connect(true)

      expect(sdkClientMock.close).toHaveBeenCalled()
      expect(sdkClientMock.connect).toHaveBeenCalledTimes(2)
    })

    it('stops a caller waiting on a shared connection when its signal aborts', async () => {
      let resolveConnect!: () => void
      sdkClientMock.connect.mockReturnValue(
        new Promise<void>((resolve) => {
          resolveConnect = resolve
        })
      )
      const controller = new AbortController()
      const reason = new Error('caller left')

      const first = client.connect()
      const second = client.connect(false, { signal: controller.signal })
      controller.abort(reason)
      await expect(second).rejects.toBe(reason)

      resolveConnect()
      await expect(first).resolves.toBeUndefined()
      expect(client.connectionState).toBe('connected')
      expect(sdkClientMock.connect).toHaveBeenCalledTimes(1)
    })

    // A cancelling creator must not release the shared connection attempt (#5045).
    it.each([false, true])(
      'keeps the connection shared after its creator aborts (continueOnError=%s)',
      async (continueOnError) => {
        const abortableClient = new McpClient({ applicationName: 'TestApp', transport: mockTransport, continueOnError })
        const sdkClient = vi.mocked(Client).mock.results.at(-1)!.value
        let resolveConnect!: () => void
        sdkClient.connect.mockReturnValue(
          new Promise<void>((resolve) => {
            resolveConnect = resolve
          })
        )
        const controller = new AbortController()
        const reason = new Error('creator left')

        const creator = abortableClient.connect(false, { signal: controller.signal })
        controller.abort(reason)
        await expect(creator).rejects.toBe(reason)
        const follower = abortableClient.connect()
        expect(sdkClient.connect).toHaveBeenCalledTimes(1)

        resolveConnect()
        await expect(follower).resolves.toBeUndefined()
        await abortableClient.connect()
        expect(abortableClient.connectionState).toBe('connected')
        expect(sdkClient.connect).toHaveBeenCalledTimes(1)
      }
    )

    it('releases a rejected connection after its creator aborts so an explicit retry can run', async () => {
      let rejectConnect!: (reason: Error) => void
      const pending = new Promise<void>((_resolve, reject) => {
        rejectConnect = reject
      })
      const failure = new Error('handshake failed')
      sdkClientMock.connect.mockReturnValueOnce(pending).mockResolvedValueOnce(undefined)
      const controller = new AbortController()
      const creator = client.connect(false, { signal: controller.signal })
      controller.abort(new Error('creator left'))
      await expect(creator).rejects.toThrow('creator left')

      const follower = client.connect()
      const rejected = expect(follower).rejects.toBe(failure)
      rejectConnect(failure)
      await rejected
      expect(sdkClientMock.connect).toHaveBeenCalledTimes(1)
      await client.connect(true)
      expect(client.connectionState).toBe('connected')
      expect(sdkClientMock.connect).toHaveBeenCalledTimes(2)
    })

    it('passes the startup budget as the initialize request timeout', async () => {
      await client.connect()
      expect(sdkClientMock.connect).toHaveBeenCalledWith(mockTransport, { timeout: McpClient.DEFAULT_STARTUP_TIMEOUT })
    })

    it('fails connect with McpStartupTimeoutError and closes the client when the budget expires', async () => {
      const timeoutClient = new McpClient({ applicationName: 'TestApp', transport: mockTransport, startupTimeout: 20 })
      const timeoutSdkClient = vi.mocked(Client).mock.results.at(-1)!.value
      timeoutSdkClient.connect.mockReturnValue(new Promise<void>(() => {}))

      await expect(timeoutClient.connect()).rejects.toThrow(
        "MCP client 'TestApp' did not start in 20 ms (startupTimeout)"
      )
      expect(timeoutSdkClient.connect).toHaveBeenCalledWith(mockTransport, { timeout: 20 })
      expect(timeoutSdkClient.close).toHaveBeenCalled()
      expect(vi.mocked(mockTransport.close)).toHaveBeenCalled()
      expect(timeoutClient.connectionState).toBe('disconnected')
    })

    // A missed clearTimeout would fire the expiry after the connect succeeded and surface as an
    // unhandled rejection, which vitest turns into a failure.
    it('clears the startup timer after a successful connect', async () => {
      const timeoutClient = new McpClient({ applicationName: 'TestApp', transport: mockTransport, startupTimeout: 20 })
      await timeoutClient.connect()

      await new Promise((resolveWait) => setTimeout(resolveWait, 50))
      expect(timeoutClient.connectionState).toBe('connected')
    })

    // Guards the retry race found on #7166: the abandoned vendor connect closes the transport
    // again as it unwinds, so rethrowing before it settles lets that teardown kill the child a
    // retry just spawned.
    it('waits for the abandoned vendor connect to settle before failing', async () => {
      const timeoutClient = new McpClient({
        applicationName: 'TestApp',
        transport: mockTransport,
        startupTimeout: 20,
      })
      const timeoutSdkClient = vi.mocked(Client).mock.results.at(-1)!.value
      let vendorConnectSettled = false
      timeoutSdkClient.connect.mockReturnValue(
        new Promise<void>((_, reject) =>
          setTimeout(() => {
            vendorConnectSettled = true
            reject(new Error('late vendor failure'))
          }, 60)
        )
      )

      await expect(timeoutClient.connect()).rejects.toBeInstanceOf(McpStartupTimeoutError)
      expect(vendorConnectSettled).toBe(true)
    })

    // Guards https://github.com/strands-agents/harness-sdk/pull/7166: a failed client close must not
    // skip the transport close, or the hung server's child process survives the startup timeout.
    it('still closes the transport when the client close fails after a startup timeout', async () => {
      const timeoutClient = new McpClient({ applicationName: 'TestApp', transport: mockTransport, startupTimeout: 20 })
      const timeoutSdkClient = vi.mocked(Client).mock.results.at(-1)!.value
      timeoutSdkClient.connect.mockReturnValue(new Promise<void>(() => {}))
      timeoutSdkClient.close.mockRejectedValue(new Error('close failed'))

      await expect(timeoutClient.connect()).rejects.toBeInstanceOf(McpStartupTimeoutError)
      expect(vi.mocked(mockTransport.close)).toHaveBeenCalled()
    })

    it('enters failed state instead of throwing on startup timeout with continueOnError', async () => {
      const timeoutClient = new McpClient({
        applicationName: 'TestApp',
        transport: mockTransport,
        startupTimeout: 20,
        continueOnError: true,
      })
      const timeoutSdkClient = vi.mocked(Client).mock.results.at(-1)!.value
      timeoutSdkClient.connect.mockReturnValue(new Promise<void>(() => {}))

      await timeoutClient.connect()
      expect(timeoutClient.connectionState).toBe('failed')
      expect(timeoutSdkClient.close).toHaveBeenCalled()
    })

    it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER])('rejects startupTimeout value %s', (startupTimeout) => {
      expect(() => new McpClient({ applicationName: 'TestApp', transport: mockTransport, startupTimeout })).toThrow(
        TypeError
      )
    })

    it('rejects immediately when connect is called with an aborted signal', async () => {
      const reason = new Error('already cancelled')
      await expect(client.connect(false, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
      expect(sdkClientMock.connect).not.toHaveBeenCalled()
    })

    it('stops waiting for the connection when callTool is aborted without tasksConfig', async () => {
      sdkClientMock.connect.mockReturnValue(new Promise<void>(() => {}))
      const tool = new McpTool({ name: 'calc', description: '', inputSchema: {}, client })
      const controller = new AbortController()
      const reason = new Error('caller aborted during connect')

      const pending = client.callTool(tool, {}, { signal: controller.signal })
      const rejection = expect(pending).rejects.toBe(reason)
      controller.abort(reason)

      await rejection
      expect(sdkClientMock.callTool).not.toHaveBeenCalled()
    })

    it('converts SDK tool specs to McpTool instances', async () => {
      const longName = 'a'.repeat(65)
      const outputSchema = {
        type: 'object' as const,
        properties: { forecast: { type: 'string' as const } },
        required: ['forecast'],
      }
      sdkClientMock.listTools.mockResolvedValue({
        tools: [
          { name: 'weather', description: 'Get weather', inputSchema: {}, outputSchema },
          { name: longName, inputSchema: {} },
        ],
      })
      sdkClientMock.callTool.mockResolvedValue({ content: [] })

      const tools = await client.listTools()

      expect(sdkClientMock.connect).toHaveBeenCalled()
      expect(tools.map((tool) => tool.name)).toEqual(['weather', longName])
      expect(tools[0]).toBeInstanceOf(McpTool)
      expect(tools[0]!.toolSpec).toEqual({
        name: 'weather',
        description: 'Get weather',
        inputSchema: {},
        outputSchema,
      })
      await client.callTool(tools[1]!, {})
      expect(sdkClientMock.callTool).toHaveBeenCalledWith({ name: longName, arguments: {} }, {})
    })

    it('matches strings and regexes against the server-side name and passes the renamed tool to callbacks', async () => {
      const callback = vi.fn((tool: McpTool) => tool.name === 'server_callback_tool')
      const statefulPattern = /regex_/g
      statefulPattern.lastIndex = 4
      const filteredClient = new McpClient({
        applicationName: 'TestApp',
        transport: mockTransport,
        prefix: 'server',
        toolFilters: {
          allowed: ['exact', statefulPattern, callback],
          rejected: ['regex_rejected'],
        },
      })
      const filteredSdkClient = vi.mocked(Client).mock.results.at(-1)!.value
      filteredSdkClient.listTools.mockResolvedValue({
        tools: [
          { name: 'exact', inputSchema: {} },
          { name: 'exact_extra', inputSchema: {} },
          { name: 'regex_allowed', inputSchema: {} },
          { name: 'xregex_unanchored', inputSchema: {} },
          { name: 'regex_rejected', inputSchema: {} },
          { name: 'callback_tool', inputSchema: {} },
        ],
      })

      const tools = await filteredClient.listTools()

      // 'exact' and /regex_/ matched despite every exposed name carrying the prefix, and
      // 'xregex_unanchored' was dropped because the regex only matches from the start.
      expect(tools.map((tool) => tool.name)).toEqual(['server_exact', 'server_regex_allowed', 'server_callback_tool'])
      expect(callback.mock.calls.map(([tool]) => tool.name)).toEqual([
        'server_exact_extra',
        'server_xregex_unanchored',
        'server_callback_tool',
      ])
      expect(statefulPattern.lastIndex).toBe(4)
    })

    it('applies allowed before rejected with rejected winning and distinguishes missing from empty allowed', async () => {
      sdkClientMock.listTools.mockResolvedValue({
        tools: [
          { name: 'one', inputSchema: {} },
          { name: 'two', inputSchema: {} },
        ],
      })

      expect((await client.listTools({ toolFilters: { rejected: ['two'] } })).map((tool) => tool.name)).toEqual(['one'])
      expect((await client.listTools({ toolFilters: { allowed: [] } })).map((tool) => tool.name)).toEqual([])
      expect(
        (await client.listTools({ toolFilters: { allowed: ['one'], rejected: ['one'] } })).map((tool) => tool.name)
      ).toEqual([])
    })

    it('inherits constructor defaults while explicit empty prefix and filters disable them', async () => {
      const defaultedClient = new McpClient({
        applicationName: 'TestApp',
        transport: mockTransport,
        prefix: 'default',
        toolFilters: { allowed: ['one'] },
      })
      const defaultedSdkClient = vi.mocked(Client).mock.results.at(-1)!.value
      defaultedSdkClient.listTools.mockResolvedValue({
        tools: [
          { name: 'one', inputSchema: {} },
          { name: 'two', inputSchema: {} },
        ],
      })

      const defaultedTools = await defaultedClient.listTools()
      expect(defaultedTools.map((tool) => tool.name)).toEqual(['default_one'])
      expect(defaultedTools[0]!.toolSpec).toEqual({
        name: 'default_one',
        description: 'Tool which performs one',
        inputSchema: {},
      })
      expect((await defaultedClient.listTools({ prefix: '', toolFilters: {} })).map((tool) => tool.name)).toEqual([
        'one',
        'two',
      ])
      expect(
        (await defaultedClient.listTools({ prefix: 'override', toolFilters: { allowed: ['two'] } })).map(
          (tool) => tool.name
        )
      ).toEqual(['override_two'])
    })

    it('filters and prefixes SDK results and invokes tools by the server-side name', async () => {
      const prefixedClient = new McpClient({
        applicationName: 'TestApp',
        transport: mockTransport,
        prefix: 'server',
        toolFilters: { allowed: [/keep_/] },
      })
      const prefixedSdkClient = vi.mocked(Client).mock.results.at(-1)!.value
      prefixedSdkClient.listTools.mockResolvedValue({
        tools: [
          { name: 'keep_one', inputSchema: {} },
          { name: 'drop_one', inputSchema: {} },
          { name: 'keep_two', inputSchema: {} },
        ],
      })
      prefixedSdkClient.callTool.mockResolvedValue({ content: [] })

      const tools = await prefixedClient.listTools()
      await prefixedClient.callTool(tools[1]!, { value: 1 })

      expect(tools.map((tool) => tool.name)).toEqual(['server_keep_one', 'server_keep_two'])
      expect(prefixedSdkClient.callTool).toHaveBeenCalledWith({ name: 'keep_two', arguments: { value: 1 } }, {})
    })

    it('skips overlong names in listed tools and preserves the 64-character boundary', async () => {
      // One overlong MCP name must not block the remaining tools (#4513).
      const lenientClient = new McpClient({ transport: mockTransport, prefix: 'server', continueOnError: true })
      const lenientSdkClient = vi.mocked(Client).mock.results.at(-1)!.value
      lenientSdkClient.getServerVersion.mockReturnValue({ name: 'test-server', version: '1.0.0' })
      const boundaryName = 'a'.repeat(57)
      const overlongName = 'a'.repeat(58)
      lenientSdkClient.listTools.mockResolvedValue({
        tools: [
          { name: overlongName, inputSchema: {} },
          { name: boundaryName, inputSchema: {} },
          { name: 'short', inputSchema: {} },
        ],
      })
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

      const tools = await lenientClient.listTools()

      expect(tools.map((tool) => tool.name)).toEqual([`server_${boundaryName}`, 'server_short'])
      expect(warnSpy).toHaveBeenCalledTimes(1)
      const warning = warnSpy.mock.calls[0]![0]
      for (const detail of ['test-server', overlongName, `server_${overlongName}`, '65', '64', 'prefix', 'skipping']) {
        expect(warning).toContain(detail)
      }
      expect(lenientClient.connectionState).toBe('connected')
    })

    it.each([undefined, false])('throws an actionable error with continueOnError=%s', async (continueOnError) => {
      const strictClient = new McpClient({
        transport: mockTransport,
        prefix: 'awslabs_aws-iac-mcp-server',
        ...(continueOnError !== undefined && { continueOnError }),
      })
      const strictSdkClient = vi.mocked(Client).mock.results.at(-1)!.value
      strictSdkClient.getServerVersion.mockReturnValue({ name: 'aws-iac', version: '1.0.0' })
      const serverName = 'get_cloudformation_pre_deploy_validation_instructions'
      strictSdkClient.listTools.mockResolvedValue({ tools: [{ name: serverName, inputSchema: {} }] })
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

      const discovery = strictClient.listTools()
      await expect(discovery).rejects.toThrow(ToolValidationError)
      await expect(discovery).rejects.toThrow(/aws-iac.*get_cloudformation.*64.*prefix/)
      expect(warnSpy).not.toHaveBeenCalled()
    })

    it('surfaces tool annotations in the tool spec', async () => {
      const annotations = { title: 'Get Weather', readOnlyHint: true }
      sdkClientMock.listTools.mockResolvedValue({
        tools: [{ name: 'weather', description: 'Get weather', inputSchema: {}, annotations }],
      })

      const tools = await client.listTools()

      expect(tools[0]!.toolSpec).toEqual({
        name: 'weather',
        description: 'Get weather',
        inputSchema: {},
        annotations,
      })
    })

    it('omits annotations from the tool spec when the server provides none', async () => {
      sdkClientMock.listTools.mockResolvedValue({
        tools: [{ name: 'weather', description: 'Get weather', inputSchema: {} }],
      })

      const tools = await client.listTools()

      expect(tools[0]!.toolSpec).not.toHaveProperty('annotations')
    })

    it('omits annotations from the tool spec when the server provides an empty annotations object', async () => {
      sdkClientMock.listTools.mockResolvedValue({
        tools: [{ name: 'weather', description: 'Get weather', inputSchema: {}, annotations: {} }],
      })

      const tools = await client.listTools()

      expect(tools[0]!.toolSpec).not.toHaveProperty('annotations')
    })

    it('generates description fallback when description is missing', async () => {
      sdkClientMock.listTools.mockResolvedValue({
        tools: [{ name: 'my_tool', inputSchema: {} }],
      })

      const tools = await client.listTools()

      expect(tools[0]!.description).toBe('Tool which performs my_tool')
    })

    it('generates description fallback when description is empty string', async () => {
      sdkClientMock.listTools.mockResolvedValue({
        tools: [{ name: 'my_tool', description: '', inputSchema: {} }],
      })

      const tools = await client.listTools()

      expect(tools[0]!.description).toBe('Tool which performs my_tool')
    })

    it('calls the tool with no request options by default', async () => {
      const tool = new McpTool({ name: 'calc', description: '', inputSchema: {}, client })
      sdkClientMock.callTool.mockResolvedValue({ content: [] })

      await client.callTool(tool, { op: 'add' })

      expect(sdkClientMock.connect).toHaveBeenCalled()
      expect(sdkClientMock.callTool).toHaveBeenCalledWith({ name: 'calc', arguments: { op: 'add' } }, {})
    })

    it('forwards abort signal to SDK callTool', async () => {
      const tool = new McpTool({ name: 'calc', description: '', inputSchema: {}, client })
      sdkClientMock.callTool.mockResolvedValue({ content: [] })
      const controller = new AbortController()

      await client.callTool(tool, { op: 'add' }, { signal: controller.signal })

      expect(sdkClientMock.callTool).toHaveBeenCalledWith(
        { name: 'calc', arguments: { op: 'add' } },
        { signal: controller.signal }
      )
    })

    it('forwards the client progressCallback to SDK callTool and delivers progress updates', async () => {
      const resultsLengthBefore = vi.mocked(Client).mock.results.length
      const progressUpdates: unknown[] = []
      const progressClient = new McpClient({
        applicationName: 'TestApp',
        transport: mockTransport,
        progressCallback: (progress) => progressUpdates.push(progress),
      })
      const progressSdkClientMock = vi.mocked(Client).mock.results[resultsLengthBefore]!.value
      const tool = new McpTool({ name: 'calc', description: '', inputSchema: {}, client: progressClient })
      progressSdkClientMock.callTool.mockResolvedValue({ content: [] })

      await progressClient.callTool(tool, { op: 'add' })

      expect(progressSdkClientMock.callTool).toHaveBeenCalledWith(
        { name: 'calc', arguments: { op: 'add' } },
        { onprogress: expect.any(Function) }
      )
      progressSdkClientMock.callTool.mock.calls[0]![1].onprogress({ progress: 5, total: 10, message: 'halfway' })
      await vi.waitFor(() => expect(progressUpdates).toEqual([{ progress: 5, total: 10, message: 'halfway' }]))
    })

    it('per-call progressCallback takes precedence over the client callback', async () => {
      const resultsLengthBefore = vi.mocked(Client).mock.results.length
      const clientCallback = vi.fn()
      const perCallCallback = vi.fn()
      const progressClient = new McpClient({
        applicationName: 'TestApp',
        transport: mockTransport,
        progressCallback: clientCallback,
      })
      const progressSdkClientMock = vi.mocked(Client).mock.results[resultsLengthBefore]!.value
      const tool = new McpTool({ name: 'calc', description: '', inputSchema: {}, client: progressClient })
      progressSdkClientMock.callTool.mockResolvedValue({ content: [] })

      await progressClient.callTool(tool, { op: 'add' }, { progressCallback: perCallCallback })

      progressSdkClientMock.callTool.mock.calls[0]![1].onprogress({ progress: 1 })
      await vi.waitFor(() => expect(perCallCallback).toHaveBeenCalledWith({ progress: 1 }))
      expect(clientCallback).not.toHaveBeenCalled()
    })

    it('delivers progress to the user callback when a call timeout is also set', async () => {
      const resultsLengthBefore = vi.mocked(Client).mock.results.length
      const progressUpdates: unknown[] = []
      const progressClient = new McpClient({
        applicationName: 'TestApp',
        transport: mockTransport,
        progressCallback: (progress) => progressUpdates.push(progress),
      })
      const progressSdkClientMock = vi.mocked(Client).mock.results[resultsLengthBefore]!.value
      const tool = new McpTool({ name: 'calc', description: '', inputSchema: {}, client: progressClient })
      progressSdkClientMock.callTool.mockResolvedValue({ content: [] })

      await progressClient.callTool(tool, { op: 'add' }, { timeoutMs: 60_000 })

      expect(progressSdkClientMock.callTool).toHaveBeenCalledWith(
        { name: 'calc', arguments: { op: 'add' } },
        { timeout: 60_000, maxTotalTimeout: 60_000, resetTimeoutOnProgress: true, onprogress: expect.any(Function) }
      )
      progressSdkClientMock.callTool.mock.calls[0]![1].onprogress({ progress: 2, total: 4 })
      await vi.waitFor(() => expect(progressUpdates).toEqual([{ progress: 2, total: 4 }]))
    })

    it('logs a warning when the progressCallback throws', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const resultsLengthBefore = vi.mocked(Client).mock.results.length
      const progressClient = new McpClient({
        applicationName: 'TestApp',
        transport: mockTransport,
        progressCallback: () => {
          throw new Error('boom')
        },
      })
      const progressSdkClientMock = vi.mocked(Client).mock.results[resultsLengthBefore]!.value
      const tool = new McpTool({ name: 'calc', description: '', inputSchema: {}, client: progressClient })
      progressSdkClientMock.callTool.mockResolvedValue({ content: [] })

      await progressClient.callTool(tool, { op: 'add' })

      progressSdkClientMock.callTool.mock.calls[0]![1].onprogress({ progress: 1 })
      await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('progress callback failed')))
    })

    it('logs a warning when an async progressCallback rejects', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const resultsLengthBefore = vi.mocked(Client).mock.results.length
      const progressClient = new McpClient({
        applicationName: 'TestApp',
        transport: mockTransport,
        progressCallback: async () => {
          throw new Error('socket closed')
        },
      })
      const progressSdkClientMock = vi.mocked(Client).mock.results[resultsLengthBefore]!.value
      const tool = new McpTool({ name: 'calc', description: '', inputSchema: {}, client: progressClient })
      progressSdkClientMock.callTool.mockResolvedValue({ content: [] })

      await progressClient.callTool(tool, { op: 'add' })

      progressSdkClientMock.callTool.mock.calls[0]![1].onprogress({ progress: 1 })
      await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('progress callback failed')))
    })

    it('still lists tools when tasksConfig is set', async () => {
      const resultsLengthBefore = vi.mocked(Client).mock.results.length
      const taskClient = new McpClient({
        applicationName: 'TestApp',
        transport: mockTransport,
        tasksConfig: {},
      })
      const taskSdkClientMock = vi.mocked(Client).mock.results[resultsLengthBefore]!.value
      taskSdkClientMock.listTools.mockResolvedValue({ tools: [{ name: 'calc', inputSchema: {} }] })

      const tools = await taskClient.listTools()

      expect(tools.map((tool) => tool.name)).toEqual(['calc'])
    })

    it('validates tool arguments', async () => {
      const tool = new McpTool({ name: 't', description: '', inputSchema: {}, client })
      await expect(client.callTool(tool, ['invalid-array'])).rejects.toThrow(/JSON Object/)
    })

    it('cleans up resources', async () => {
      await client.disconnect()
      expect(sdkClientMock.close).toHaveBeenCalled()
      expect(mockTransport.close).toHaveBeenCalled()
    })

    it('supports Symbol.asyncDispose for await using pattern', async () => {
      await client[Symbol.asyncDispose]()
      expect(sdkClientMock.close).toHaveBeenCalled()
      expect(mockTransport.close).toHaveBeenCalled()
    })

    it('registers elicitation handler before connecting when callback is provided', async () => {
      const resultsLengthBefore = vi.mocked(Client).mock.results.length
      const callback: ElicitationCallback = vi.fn()
      const elicitClient = new McpClient({
        applicationName: 'TestApp',
        transport: mockTransport,
        elicitationCallback: callback,
      })
      const elicitSdkClientMock = vi.mocked(Client).mock.results[resultsLengthBefore]!.value

      await elicitClient.connect()

      expect(elicitSdkClientMock.setRequestHandler).toHaveBeenCalledWith('elicitation/create', expect.any(Function))
      const setHandlerOrder = elicitSdkClientMock.setRequestHandler.mock.invocationCallOrder[0]!
      const connectOrder = elicitSdkClientMock.connect.mock.invocationCallOrder[0]!
      expect(setHandlerOrder).toBeLessThan(connectOrder)
    })

    it('does not register elicitation handler when no callback is provided', async () => {
      await client.connect()

      expect(sdkClientMock.setRequestHandler).not.toHaveBeenCalled()
    })

    it('passes elicitation capabilities to Client when callback is provided', () => {
      const callback: ElicitationCallback = vi.fn()
      new McpClient({
        applicationName: 'TestApp',
        transport: mockTransport,
        elicitationCallback: callback,
      })

      const lastCall = vi.mocked(Client).mock.calls.at(-1)!
      expect(lastCall[1]).toEqual(expect.objectContaining({ capabilities: { elicitation: { form: {}, url: {} } } }))
    })

    it('elicitation handler returns accepted result with content and exposes the abort signal at mcpReq.signal', async () => {
      const callbackResult = { action: 'accept' as const, content: { username: 'alice' } }
      const callback: ElicitationCallback = vi.fn().mockResolvedValue(callbackResult)
      const { handler } = await connectAndGetElicitationHandler(callback)
      const request = {
        method: 'elicitation/create',
        params: { message: 'Enter username', requestedSchema: { type: 'object' } },
      }
      const abortSignal = new AbortController().signal
      const extra = { mcpReq: { signal: abortSignal } }

      const result = await handler(request, extra)

      expect(callback).toHaveBeenCalledWith({ ...extra, signal: abortSignal }, request.params)
      const receivedContext = vi.mocked(callback).mock.calls[0]![0]
      expect(receivedContext.mcpReq.signal).toBe(abortSignal)
      expect(result).toEqual({ action: 'accept', content: { username: 'alice' } })
    })

    it.each([{ action: 'decline' as const }, { action: 'cancel' as const }])(
      'elicitation handler returns $action result',
      async (callbackResult) => {
        const callback: ElicitationCallback = vi.fn().mockResolvedValue(callbackResult)
        const { handler } = await connectAndGetElicitationHandler(callback)
        const request = {
          method: 'elicitation/create',
          params: { message: 'Enter username', requestedSchema: { type: 'object' } },
        }
        const extra = { mcpReq: { signal: new AbortController().signal } }

        const result = await handler(request, extra)

        expect(callback).toHaveBeenCalledWith({ ...extra, signal: extra.mcpReq.signal }, request.params)
        expect(result).toEqual({ action: callbackResult.action })
      }
    )

    it('elicitation handler works for URL mode params', async () => {
      const callbackResult = { action: 'accept' as const }
      const callback: ElicitationCallback = vi.fn().mockResolvedValue(callbackResult)
      const { handler } = await connectAndGetElicitationHandler(callback)
      const request = {
        method: 'elicitation/create',
        params: {
          mode: 'url',
          message: 'Please authenticate',
          url: 'https://example.com/auth',
          elicitationId: 'elicit-123',
        },
      }
      const extra = { mcpReq: { signal: new AbortController().signal } }

      const result = await handler(request, extra)

      expect(callback).toHaveBeenCalledWith({ ...extra, signal: extra.mcpReq.signal }, request.params)
      expect(result).toEqual({ action: 'accept' })
    })

    it('elicitation callback errors propagate', async () => {
      const callback: ElicitationCallback = vi.fn().mockRejectedValue(new Error('User cancelled'))
      const { handler } = await connectAndGetElicitationHandler(callback)
      const request = {
        method: 'elicitation/create',
        params: { message: 'Confirm?' },
      }
      const extra = { mcpReq: { signal: new AbortController().signal } }

      await expect(handler(request, extra)).rejects.toThrow('User cancelled')
    })
  })

  describe('tools list changed', () => {
    let client: McpClient
    let sdkClientMock: {
      connect: ReturnType<typeof vi.fn>
      close: ReturnType<typeof vi.fn>
      listTools: ReturnType<typeof vi.fn>
      callTool: ReturnType<typeof vi.fn>
      setRequestHandler: ReturnType<typeof vi.fn>
      setNotificationHandler: ReturnType<typeof vi.fn>
      getServerCapabilities: ReturnType<typeof vi.fn>
      getServerVersion: ReturnType<typeof vi.fn>
      getInstructions: ReturnType<typeof vi.fn>
    }

    beforeEach(() => {
      client = new McpClient({ applicationName: 'TestApp', transport: mockTransport })
      sdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
      sdkClientMock.connect.mockResolvedValue(undefined)
    })

    function triggerToolsChanged(): void {
      const ctorCall = vi.mocked(Client).mock.calls.at(-1)!
      ctorCall[1]!.listChanged!.tools!.onChanged(null, null)
    }

    it('calls onToolsChanged with old names and new tools when list changes', async () => {
      client = new McpClient({ transport: mockTransport, prefix: 'server', continueOnError: true })
      sdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
      sdkClientMock.listTools.mockResolvedValue({
        tools: [{ name: 'tool_a', description: 'A', inputSchema: {} }],
      })
      await client.listTools()

      const onToolsChanged = vi.fn()
      client.onToolsChanged = onToolsChanged
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const overlongTool = { name: 'a'.repeat(58), inputSchema: {} }
      sdkClientMock.listTools.mockResolvedValue({
        tools: [
          { name: 'tool_a', description: 'A', inputSchema: {} },
          { name: 'tool_b', description: 'B', inputSchema: {} },
          overlongTool,
        ],
      })

      triggerToolsChanged()
      await vi.waitFor(() => expect(onToolsChanged).toHaveBeenCalledTimes(1))

      sdkClientMock.listTools.mockResolvedValue({ tools: [overlongTool] })
      triggerToolsChanged()
      await vi.waitFor(() => expect(onToolsChanged).toHaveBeenCalledTimes(2))

      sdkClientMock.listTools.mockResolvedValue({ tools: [{ name: 'tool_c', inputSchema: {} }] })
      triggerToolsChanged()
      await vi.waitFor(() => expect(onToolsChanged).toHaveBeenCalledTimes(3))

      expect(
        onToolsChanged.mock.calls.map(([oldTools, newTools]) => ({
          oldTools,
          newNames: (newTools as McpTool[]).map((tool) => tool.name),
        }))
      ).toEqual([
        { oldTools: ['server_tool_a'], newNames: ['server_tool_a', 'server_tool_b'] },
        { oldTools: ['server_tool_a', 'server_tool_b'], newNames: [] },
        { oldTools: [], newNames: ['server_tool_c'] },
      ])
      expect(warnSpy).toHaveBeenCalledTimes(2)
    })

    it('updates registered tool names after each listTools call', async () => {
      sdkClientMock.listTools.mockResolvedValue({
        tools: [
          { name: 'x', description: 'X', inputSchema: {} },
          { name: 'y', description: 'Y', inputSchema: {} },
        ],
      })
      await client.listTools()

      const onToolsChanged = vi.fn()
      client.onToolsChanged = onToolsChanged

      sdkClientMock.listTools.mockResolvedValue({
        tools: [{ name: 'z', description: 'Z', inputSchema: {} }],
      })

      triggerToolsChanged()
      await vi.waitFor(() => expect(onToolsChanged).toHaveBeenCalled())

      expect(onToolsChanged).toHaveBeenCalledWith(['x', 'y'], expect.any(Array))
      const newTools = onToolsChanged.mock.calls[0]![1] as McpTool[]
      expect(newTools.map((t) => t.name)).toEqual(['z'])
    })

    it('keeps default registered names after an overridden listing', async () => {
      client = new McpClient({ applicationName: 'TestApp', transport: mockTransport, prefix: 'default' })
      sdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
      sdkClientMock.connect.mockResolvedValue(undefined)
      sdkClientMock.listTools.mockResolvedValue({
        tools: [{ name: 'tool_a', description: 'A', inputSchema: {} }],
      })
      await client.listTools()
      await client.listTools({ prefix: 'temporary' })
      const onToolsChanged = vi.fn()
      client.onToolsChanged = onToolsChanged

      triggerToolsChanged()
      await vi.waitFor(() => expect(onToolsChanged).toHaveBeenCalled())

      expect(onToolsChanged).toHaveBeenCalledWith(['default_tool_a'], expect.any(Array))
    })

    it('reapplies constructor filters and prefix when refreshing', async () => {
      client = new McpClient({
        applicationName: 'TestApp',
        transport: mockTransport,
        prefix: 'server',
        toolFilters: { allowed: ['tool_a'] },
      })
      sdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
      sdkClientMock.connect.mockResolvedValue(undefined)
      sdkClientMock.listTools.mockResolvedValue({
        tools: [
          { name: 'tool_a', inputSchema: {} },
          { name: 'tool_b', inputSchema: {} },
        ],
      })
      await client.listTools()
      const onToolsChanged = vi.fn()
      client.onToolsChanged = onToolsChanged

      triggerToolsChanged()
      await vi.waitFor(() => expect(onToolsChanged).toHaveBeenCalled())

      expect(onToolsChanged).toHaveBeenCalledWith(['server_tool_a'], expect.any(Array))
      const newTools = onToolsChanged.mock.calls[0]![1] as McpTool[]
      expect(newTools.map((tool) => tool.name)).toEqual(['server_tool_a'])
    })

    it('does not throw when onToolsChanged is not set', async () => {
      sdkClientMock.listTools.mockResolvedValue({
        tools: [{ name: 'tool_a', description: 'A', inputSchema: {} }],
      })
      await client.listTools()

      sdkClientMock.listTools.mockResolvedValue({
        tools: [{ name: 'tool_b', description: 'B', inputSchema: {} }],
      })

      triggerToolsChanged()
      await new Promise((r) => setTimeout(r, 0))
    })

    it.each(['request', 'name length'])(
      'logs warning and preserves registry when listTools fails during refresh (%s)',
      async (failure) => {
        client = new McpClient({ transport: mockTransport, prefix: 'server' })
        sdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
        sdkClientMock.listTools.mockResolvedValue({
          tools: [{ name: 'tool_a', description: 'A', inputSchema: {} }],
        })
        await client.listTools()

        const onToolsChanged = vi.fn()
        client.onToolsChanged = onToolsChanged
        if (failure === 'request') {
          sdkClientMock.listTools.mockRejectedValueOnce(new Error('server disconnected'))
        } else {
          sdkClientMock.listTools.mockResolvedValueOnce({
            tools: [
              { name: 'ephemeral', inputSchema: {} },
              { name: 'a'.repeat(58), inputSchema: {} },
            ],
          })
        }
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

        triggerToolsChanged()
        await vi.waitFor(() => expect(warnSpy).toHaveBeenCalled())
        expect(onToolsChanged).not.toHaveBeenCalled()
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('failed to refresh tools'))

        sdkClientMock.listTools.mockResolvedValue({ tools: [{ name: 'tool_b', inputSchema: {} }] })
        triggerToolsChanged()
        await vi.waitFor(() => expect(onToolsChanged).toHaveBeenCalledTimes(1))

        expect(onToolsChanged.mock.calls[0]![0]).toEqual(['server_tool_a'])
        expect((onToolsChanged.mock.calls[0]![1] as McpTool[]).map((tool) => tool.name)).toEqual(['server_tool_b'])
      }
    )

    it('coalesces notifications received during an in-flight refresh into one extra refresh', async () => {
      sdkClientMock.listTools.mockResolvedValue({
        tools: [{ name: 'tool_a', description: 'A', inputSchema: {} }],
      })
      await client.listTools()

      const onToolsChanged = vi.fn()
      client.onToolsChanged = onToolsChanged

      let resolveListTools: (value: unknown) => void
      sdkClientMock.listTools.mockReturnValue(new Promise((r) => (resolveListTools = r)))

      triggerToolsChanged()
      triggerToolsChanged()
      triggerToolsChanged()

      resolveListTools!({ tools: [{ name: 'tool_b', description: 'B', inputSchema: {} }] })
      await vi.waitFor(() => expect(onToolsChanged).toHaveBeenCalledTimes(2))

      expect(sdkClientMock.listTools).toHaveBeenCalledTimes(3)
    })
  })

  describe('McpTool', () => {
    const mockClientWrapper = { callTool: vi.fn() } as unknown as McpClient
    const tool = new McpTool({
      name: 'weather',
      description: 'Get weather',
      inputSchema: {},
      client: mockClientWrapper,
    })

    const toolContext: ToolContext = {
      toolUse: { toolUseId: 'id-123', name: 'weather', input: { city: 'NYC' } },
      agent: { cancelSignal: new AbortController().signal } as LocalAgent,
      invocationState: {},
      cancelSignal: new AbortController().signal,
      interrupt: () => {
        throw new Error('interrupt not available in mock context')
      },
    }

    it('exposes the original client without allowing reassignment', () => {
      expect(tool.mcpClient).toBe(mockClientWrapper)
      expect(() => Object.assign(tool, { mcpClient: {} })).toThrow(TypeError)
      expect(tool.mcpClient).toBe(mockClientWrapper)
    })

    it('forwards the tool execution cancelSignal to callTool', async () => {
      vi.mocked(mockClientWrapper.callTool).mockResolvedValue({
        content: [{ type: 'text', text: 'ok' }],
      })

      await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(mockClientWrapper.callTool).toHaveBeenCalledWith(
        tool,
        { city: 'NYC' },
        {
          signal: toolContext.cancelSignal,
        }
      )
    })

    it('returns text results on success', async () => {
      vi.mocked(mockClientWrapper.callTool).mockResolvedValue({
        content: [{ type: 'text', text: 'Sunny' }],
      })

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result).toBeDefined()
      expect(result.status).toBe('success')
      expect((result.content[0] as TextBlock).text).toBe('Sunny')
    })

    it('returns structured data results on success', async () => {
      const data = { temperature: 72 }
      vi.mocked(mockClientWrapper.callTool).mockResolvedValue({
        content: [{ type: 'data', value: data }],
      })

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))
      const content = result.content[0] as JsonBlock

      expect(content).toBeInstanceOf(JsonBlock)
      expect(content.json).toEqual(expect.objectContaining({ value: data }))
    })

    it('provides default message for empty output', async () => {
      vi.mocked(mockClientWrapper.callTool).mockResolvedValue({ content: [] })

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect((result.content[0] as TextBlock).text).toContain('completed successfully')
    })

    it('handles protocol-level errors', async () => {
      vi.mocked(mockClientWrapper.callTool).mockResolvedValue({
        isError: true,
        content: [{ type: 'text', text: 'Service Unavailable' }],
      })

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.status).toBe('error')
      expect((result.content[0] as TextBlock).text).toBe('Service Unavailable')
    })

    it('catches and wraps client exceptions', async () => {
      vi.mocked(mockClientWrapper.callTool).mockRejectedValue(new Error('Network Error'))

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.status).toBe('error')
      expect((result.content[0] as TextBlock).text).toBe('Network Error')
    })

    it('validates SDK response format', async () => {
      vi.mocked(mockClientWrapper.callTool).mockResolvedValue({ content: null })

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.status).toBe('error')
      expect((result.content[0] as TextBlock).text).toContain('missing content array')
    })

    it('maps MCP image content to ImageBlock', async () => {
      // "iVBOR..." is a minimal base64 PNG prefix
      const base64Data = 'iVBORw0KGgoAAAANSUhEUg=='
      vi.mocked(mockClientWrapper.callTool).mockResolvedValue({
        content: [{ type: 'image', data: base64Data, mimeType: 'image/png' }],
      })

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.status).toBe('success')
      expect(result.content).toHaveLength(1)
      const imageBlock = result.content[0] as ImageBlock
      expect(imageBlock).toBeInstanceOf(ImageBlock)
      expect(imageBlock.format).toBe('png')
      expect(imageBlock.source.type).toBe('imageSourceBytes')
    })

    it('falls back to JsonBlock for unsupported image mime type', async () => {
      vi.mocked(mockClientWrapper.callTool).mockResolvedValue({
        content: [{ type: 'image', data: 'abc123', mimeType: 'image/bmp' }],
      })

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.content[0]).toBeInstanceOf(JsonBlock)
    })

    it('falls back to JsonBlock for image content missing data', async () => {
      vi.mocked(mockClientWrapper.callTool).mockResolvedValue({
        content: [{ type: 'image', mimeType: 'image/png' }],
      })

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.content[0]).toBeInstanceOf(JsonBlock)
    })

    it('maps MCP text resource to TextBlock', async () => {
      vi.mocked(mockClientWrapper.callTool).mockResolvedValue({
        content: [
          { type: 'resource', resource: { uri: 'file:///doc.txt', text: 'hello world', mimeType: 'text/plain' } },
        ],
      })

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.status).toBe('success')
      expect((result.content[0] as TextBlock).text).toBe('hello world')
    })

    it('maps MCP blob resource with image mime type to ImageBlock', async () => {
      const base64Data = 'iVBORw0KGgoAAAANSUhEUg=='
      vi.mocked(mockClientWrapper.callTool).mockResolvedValue({
        content: [{ type: 'resource', resource: { uri: 'file:///img.png', blob: base64Data, mimeType: 'image/jpeg' } }],
      })

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.content[0]).toBeInstanceOf(ImageBlock)
      expect((result.content[0] as ImageBlock).format).toBe('jpeg')
    })

    it('falls back to JsonBlock for blob resource with non-image mime type', async () => {
      vi.mocked(mockClientWrapper.callTool).mockResolvedValue({
        content: [
          { type: 'resource', resource: { uri: 'file:///doc.pdf', blob: 'abc123', mimeType: 'application/pdf' } },
        ],
      })

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.content[0]).toBeInstanceOf(JsonBlock)
    })

    // strands-py runs the same cases (test_call_tool_sync_maps_image_and_blob_content in
    // tests/strands/tools/mcp/test_mcp_client.py). Keep the two tables in sync so the SDKs can't drift apart.
    const PNG = 'iVBORw0KGgoAAAANSUhEUg=='
    it.each<[string, Record<string, JSONValue>, { image: string } | { text: string } | { json: JSONValue }]>([
      ['image', { type: 'image', data: PNG, mimeType: 'image/png' }, { image: 'png' }],
      [
        'image with mime parameters',
        { type: 'image', data: PNG, mimeType: 'image/png; charset=binary' },
        { image: 'png' },
      ],
      ['image with upper-case mime', { type: 'image', data: PNG, mimeType: 'IMAGE/PNG' }, { image: 'png' }],
      ['image/jpg', { type: 'image', data: PNG, mimeType: 'image/jpg' }, { image: 'jpeg' }],
      [
        'image with unsupported mime',
        { type: 'image', data: 'PHN2Zy8+', mimeType: 'image/svg+xml' },
        { json: { type: 'image', data: 'PHN2Zy8+', mimeType: 'image/svg+xml' } },
      ],
      [
        'image with invalid base64',
        { type: 'image', data: 'a', mimeType: 'image/png' },
        { json: { type: 'image', data: 'a', mimeType: 'image/png' } },
      ],
      [
        'json blob with mime parameters',
        {
          type: 'resource',
          resource: { uri: 'file:///a.json', blob: 'eyJrIjoidiJ9', mimeType: 'application/json; charset=utf-8' },
        },
        { text: '{"k":"v"}' },
      ],
      [
        '+json blob',
        {
          type: 'resource',
          resource: { uri: 'file:///a.json', blob: 'eyJrIjoidiJ9', mimeType: 'application/vnd.api+json' },
        },
        { text: '{"k":"v"}' },
      ],
      [
        'svg blob',
        { type: 'resource', resource: { uri: 'file:///a.svg', blob: 'PHN2Zy8+', mimeType: 'image/svg+xml' } },
        { text: '<svg/>' },
      ],
      [
        'image blob with mime parameters',
        { type: 'resource', resource: { uri: 'file:///a.png', blob: PNG, mimeType: 'image/png; charset=binary' } },
        { image: 'png' },
      ],
      [
        'binary blob',
        {
          type: 'resource',
          resource: { uri: 'file:///a.bin', blob: 'AAECAw==', mimeType: 'application/octet-stream' },
        },
        { json: { type: 'resource', resource: { uri: 'file:///a.bin', mimeType: 'application/octet-stream' } } },
      ],
      [
        'blob with invalid base64',
        { type: 'resource', resource: { uri: 'file:///a.png', blob: 'a', mimeType: 'image/png' } },
        { json: { type: 'resource', resource: { uri: 'file:///a.png', mimeType: 'image/png' } } },
      ],
      [
        'blob without mime',
        { type: 'resource', resource: { uri: 'file:///a', blob: 'AAECAw==' } },
        { json: { type: 'resource', resource: { uri: 'file:///a' } } },
      ],
    ])('maps MCP image and blob content: %s', async (_name, item, expected) => {
      // Decode with atob as browsers do; Node's Buffer accepts invalid base64 instead of throwing.
      vi.stubGlobal('Buffer', undefined)
      vi.mocked(mockClientWrapper.callTool).mockResolvedValue({ content: [item] })

      try {
        const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

        expect(result.content).toHaveLength(1)
        const block = result.content[0]!
        const actual =
          block instanceof ImageBlock
            ? { image: block.format }
            : block instanceof JsonBlock
              ? { json: block.json }
              : { text: (block as TextBlock).text }
        expect(actual).toStrictEqual(expected)
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('falls back to JsonBlock for resource with neither text nor blob', async () => {
      vi.mocked(mockClientWrapper.callTool).mockResolvedValue({
        content: [{ type: 'resource', resource: { uri: 'file:///unknown' } }],
      })

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.content[0]).toBeInstanceOf(JsonBlock)
    })

    it('handles mixed content types in a single result', async () => {
      const base64Data = 'iVBORw0KGgoAAAANSUhEUg=='
      vi.mocked(mockClientWrapper.callTool).mockResolvedValue({
        content: [
          { type: 'text', text: 'Here is the image:' },
          { type: 'image', data: base64Data, mimeType: 'image/png' },
          { type: 'resource', resource: { uri: 'file:///notes.txt', text: 'Some notes' } },
        ],
      })

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.content).toHaveLength(3)
      expect((result.content[0] as TextBlock).text).toBe('Here is the image:')
      expect(result.content[1]).toBeInstanceOf(ImageBlock)
      expect((result.content[2] as TextBlock).text).toBe('Some notes')
    })

    it('surfaces elicitation data for ProtocolError with code -32042', async () => {
      const elicitations = [
        {
          mode: 'url',
          message: 'Please authorize with GitHub',
          elicitationId: 'e-123',
          url: 'https://github.com/login/oauth/authorize?client_id=abc',
        },
      ]
      const protocolError = new ProtocolError(ProtocolErrorCode.UrlElicitationRequired, 'Authorization required', {
        elicitations,
      })
      vi.mocked(mockClientWrapper.callTool).mockRejectedValue(protocolError)

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.status).toBe('error')
      expect((result.content[0] as TextBlock).text).toBe(
        `MCP Elicitation required: [${String(protocolError)}] with data ${JSON.stringify(elicitations)}`
      )
    })

    it('surfaces multiple elicitations for ProtocolError with code -32042', async () => {
      const elicitations = [
        {
          mode: 'url',
          message: 'Authorize with GitHub',
          elicitationId: 'e-1',
          url: 'https://github.com/login/oauth/authorize',
        },
        {
          mode: 'url',
          message: 'Authorize with Google',
          elicitationId: 'e-2',
          url: 'https://accounts.google.com/o/oauth2/auth',
        },
      ]
      const protocolError = new ProtocolError(ProtocolErrorCode.UrlElicitationRequired, 'Authorization required', {
        elicitations,
      })
      vi.mocked(mockClientWrapper.callTool).mockRejectedValue(protocolError)

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.status).toBe('error')
      expect((result.content[0] as TextBlock).text).toBe(
        `MCP Elicitation required: [${String(protocolError)}] with data ${JSON.stringify(elicitations)}`
      )
    })

    it('falls through to generic error for ProtocolError -32042 with malformed data', async () => {
      const protocolError = new ProtocolError(ProtocolErrorCode.UrlElicitationRequired, 'Authorization required', {
        unexpected: 'shape',
      })
      vi.mocked(mockClientWrapper.callTool).mockRejectedValue(protocolError)

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.status).toBe('error')
      expect((result.content[0] as TextBlock).text).toBe('Authorization required')
    })

    it('surfaces elicitation data for UrlElicitationRequiredError', async () => {
      const elicitations = [
        {
          mode: 'url' as const,
          message: 'Please authorize',
          elicitationId: 'e-1',
          url: 'https://example.com/auth',
        },
      ]
      const error = new UrlElicitationRequiredError(elicitations, 'Auth required')
      vi.mocked(mockClientWrapper.callTool).mockRejectedValue(error)

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.status).toBe('error')
      expect((result.content[0] as TextBlock).text).toContain('MCP Elicitation required')
      expect((result.content[0] as TextBlock).text).toContain('https://example.com/auth')
    })

    it('falls through to generic error for ProtocolError -32042 with undefined data', async () => {
      const protocolError = new ProtocolError(ProtocolErrorCode.UrlElicitationRequired, 'Auth required')
      vi.mocked(mockClientWrapper.callTool).mockRejectedValue(protocolError)

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.status).toBe('error')
      expect((result.content[0] as TextBlock).text).toBe('Auth required')
    })

    it('falls through to generic error for ProtocolError -32042 with non-array elicitations', async () => {
      const protocolError = new ProtocolError(ProtocolErrorCode.UrlElicitationRequired, 'Auth required', {
        elicitations: 'not-an-array',
      })
      vi.mocked(mockClientWrapper.callTool).mockRejectedValue(protocolError)

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.status).toBe('error')
      expect((result.content[0] as TextBlock).text).toBe('Auth required')
    })

    it('falls through to generic error for ProtocolError -32042 with empty elicitations', async () => {
      const protocolError = new ProtocolError(ProtocolErrorCode.UrlElicitationRequired, 'Auth required', {
        elicitations: [],
      })
      vi.mocked(mockClientWrapper.callTool).mockRejectedValue(protocolError)

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.status).toBe('error')
      expect((result.content[0] as TextBlock).text).toBe('Auth required')
    })

    it('falls through to generic error for ProtocolError with a different code', async () => {
      const protocolError = new ProtocolError(ProtocolErrorCode.InvalidRequest, 'Bad request')
      vi.mocked(mockClientWrapper.callTool).mockRejectedValue(protocolError)

      const result = await runTool<ToolResultBlock>(tool.stream(toolContext))

      expect(result.status).toBe('error')
      expect((result.content[0] as TextBlock).text).toBe('Bad request')
    })
  })
})

describe('server metadata getters', () => {
  let client: McpClient
  let sdkClientMock: {
    connect: ReturnType<typeof vi.fn>
    getServerCapabilities: ReturnType<typeof vi.fn>
    getServerVersion: ReturnType<typeof vi.fn>
    getInstructions: ReturnType<typeof vi.fn>
    setNotificationHandler: ReturnType<typeof vi.fn>
    setRequestHandler: ReturnType<typeof vi.fn>
  }

  beforeEach(() => {
    vi.clearAllMocks()
    client = new McpClient({ applicationName: 'TestApp', transport: mockTransport })
    sdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('returns undefined for all getters before connect', () => {
    sdkClientMock.getServerCapabilities.mockReturnValue(undefined)
    sdkClientMock.getServerVersion.mockReturnValue(undefined)
    sdkClientMock.getInstructions.mockReturnValue(undefined)

    expect(client.serverCapabilities).toBeUndefined()
    expect(client.serverVersion).toBeUndefined()
    expect(client.serverInstructions).toBeUndefined()
  })

  it('returns serverCapabilities after connect', async () => {
    const caps = { tools: {} }
    sdkClientMock.getServerCapabilities.mockReturnValue(caps)

    await client.connect()

    expect(client.serverCapabilities).toBe(caps)
  })

  it('returns serverVersion after connect', async () => {
    const version = { name: 'my-server', version: '1.2.3' }
    sdkClientMock.getServerVersion.mockReturnValue(version)

    await client.connect()

    expect(client.serverVersion).toBe(version)
  })

  it('returns serverInstructions after connect', async () => {
    sdkClientMock.getInstructions.mockReturnValue('Use this server for X.')

    await client.connect()

    expect(client.serverInstructions).toBe('Use this server for X.')
  })

  it('connectionState is disconnected before connect', () => {
    expect(client.connectionState).toBe('disconnected')
  })

  it('connectionState is connected after successful connect', async () => {
    await client.connect()
    expect(client.connectionState).toBe('connected')
  })
})

describe('prompts and resources', () => {
  let client: McpClient
  let sdkClientMock: {
    connect: ReturnType<typeof vi.fn>
    listPrompts: ReturnType<typeof vi.fn>
    getPrompt: ReturnType<typeof vi.fn>
    listResources: ReturnType<typeof vi.fn>
    readResource: ReturnType<typeof vi.fn>
    listResourceTemplates: ReturnType<typeof vi.fn>
    setNotificationHandler: ReturnType<typeof vi.fn>
    setRequestHandler: ReturnType<typeof vi.fn>
  }

  beforeEach(() => {
    vi.clearAllMocks()
    client = new McpClient({ applicationName: 'TestApp', transport: mockTransport })
    sdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('connects lazily and lists prompts with the raw result returned', async () => {
    const result = { prompts: [{ name: 'summarize' }] }
    sdkClientMock.listPrompts.mockResolvedValue(result)

    const prompts = await client.listPrompts()

    expect(sdkClientMock.connect).toHaveBeenCalled()
    expect(sdkClientMock.listPrompts).toHaveBeenCalledWith(undefined)
    expect(prompts).toBe(result)
  })

  it('fetches a single prompts page when paginationToken is set', async () => {
    const result = { prompts: [{ name: 'summarize' }], nextCursor: 'page-3' }
    sdkClientMock.listPrompts.mockResolvedValue(result)

    const prompts = await client.listPrompts({ paginationToken: 'page-2' })

    expect(sdkClientMock.listPrompts).toHaveBeenCalledWith({ cursor: 'page-2' })
    expect(prompts.nextCursor).toBe('page-3')
  })

  it('gets a prompt by name with arguments', async () => {
    const result = { messages: [{ role: 'user', content: { type: 'text', text: 'Summarize AI' } }] }
    sdkClientMock.getPrompt.mockResolvedValue(result)

    const prompt = await client.getPrompt('summarize', { topic: 'AI' })

    expect(sdkClientMock.getPrompt).toHaveBeenCalledWith({ name: 'summarize', arguments: { topic: 'AI' } })
    expect(prompt).toBe(result)
  })

  it('gets a prompt by name without arguments', async () => {
    sdkClientMock.getPrompt.mockResolvedValue({ messages: [] })

    await client.getPrompt('summarize')

    expect(sdkClientMock.getPrompt).toHaveBeenCalledWith({ name: 'summarize' })
  })

  it('lists resources with the raw result returned', async () => {
    const result = { resources: [{ uri: 'file:///data.txt', name: 'data' }] }
    sdkClientMock.listResources.mockResolvedValue(result)

    const resources = await client.listResources()

    expect(sdkClientMock.listResources).toHaveBeenCalledWith(undefined)
    expect(resources).toBe(result)
  })

  it('fetches a single resources page when paginationToken is set', async () => {
    sdkClientMock.listResources.mockResolvedValue({ resources: [] })

    await client.listResources({ paginationToken: 'page-2' })

    expect(sdkClientMock.listResources).toHaveBeenCalledWith({ cursor: 'page-2' })
  })

  it('reads a resource by string URI', async () => {
    const result = { contents: [{ uri: 'file:///data.txt', text: 'hello' }] }
    sdkClientMock.readResource.mockResolvedValue(result)

    const resource = await client.readResource('file:///data.txt')

    expect(sdkClientMock.readResource).toHaveBeenCalledWith({ uri: 'file:///data.txt' })
    expect(resource).toBe(result)
  })

  it('reads a resource by URL instance', async () => {
    sdkClientMock.readResource.mockResolvedValue({ contents: [] })

    await client.readResource(new URL('file:///data.txt'))

    expect(sdkClientMock.readResource).toHaveBeenCalledWith({ uri: 'file:///data.txt' })
  })

  it('lists resource templates with pagination', async () => {
    const result = { resourceTemplates: [{ uriTemplate: 'file:///{name}.txt', name: 'files' }] }
    sdkClientMock.listResourceTemplates.mockResolvedValue(result)

    const templates = await client.listResourceTemplates({ paginationToken: 'page-2' })

    expect(sdkClientMock.listResourceTemplates).toHaveBeenCalledWith({ cursor: 'page-2' })
    expect(templates).toBe(result)
  })

  it('throws when the connection previously failed under continueOnError', async () => {
    const failingClient = new McpClient({
      applicationName: 'TestApp',
      transport: mockTransport,
      continueOnError: true,
    })
    const failingSdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
    failingSdkClientMock.connect.mockRejectedValue(new Error('boom'))

    await expect(failingClient.listPrompts()).rejects.toThrow(
      'MCP server failed to connect. Call connect(true) to retry.'
    )
  })
})

describe('continueOnError', () => {
  let sdkClientMock: {
    connect: ReturnType<typeof vi.fn>
    listTools: ReturnType<typeof vi.fn>
    callTool: ReturnType<typeof vi.fn>
    setNotificationHandler: ReturnType<typeof vi.fn>
    setRequestHandler: ReturnType<typeof vi.fn>
    getServerCapabilities: ReturnType<typeof vi.fn>
    getServerVersion: ReturnType<typeof vi.fn>
    getInstructions: ReturnType<typeof vi.fn>
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('throws on connection failure by default', async () => {
    const client = new McpClient({ applicationName: 'TestApp', transport: mockTransport })
    sdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
    sdkClientMock.connect.mockRejectedValue(new Error('connection refused'))

    await expect(client.connect()).rejects.toThrow('connection refused')
  })

  it('swallows connection failure when continueOnError is true', async () => {
    const client = new McpClient({ applicationName: 'TestApp', transport: mockTransport, continueOnError: true })
    sdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
    sdkClientMock.connect.mockRejectedValue(new Error('connection refused'))

    await expect(client.connect()).resolves.toBeUndefined()
  })

  it('logs a warning when continueOnError swallows a connection failure', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const client = new McpClient({ applicationName: 'TestApp', transport: mockTransport, continueOnError: true })
    sdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
    sdkClientMock.connect.mockRejectedValue(new Error('connection refused'))

    await client.connect()

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('MCP server failed to connect'))
  })

  it('listTools returns empty array when continueOnError and connection failed', async () => {
    const client = new McpClient({ applicationName: 'TestApp', transport: mockTransport, continueOnError: true })
    sdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
    sdkClientMock.connect.mockRejectedValue(new Error('connection refused'))

    const tools = await client.listTools()

    expect(tools).toEqual([])
  })

  it('callTool throws when continueOnError and connection failed', async () => {
    const client = new McpClient({ applicationName: 'TestApp', transport: mockTransport, continueOnError: true })
    sdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
    sdkClientMock.connect.mockRejectedValue(new Error('connection refused'))
    const tool = new McpTool({ name: 'my_tool', description: '', inputSchema: {}, client })

    await expect(client.callTool(tool, {})).rejects.toThrow(
      'MCP server failed to connect. Call connect(true) to retry.'
    )
  })

  it('does not retry connection on subsequent calls after continueOnError failure', async () => {
    const client = new McpClient({ applicationName: 'TestApp', transport: mockTransport, continueOnError: true })
    sdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
    sdkClientMock.connect.mockRejectedValue(new Error('connection refused'))

    await client.listTools()
    await client.listTools()

    expect(sdkClientMock.connect).toHaveBeenCalledTimes(1)
  })

  it('recovers after explicit connect(true) when server comes back', async () => {
    const client = new McpClient({ applicationName: 'TestApp', transport: mockTransport, continueOnError: true })
    sdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
    sdkClientMock.connect.mockRejectedValueOnce(new Error('connection refused'))
    sdkClientMock.listTools.mockResolvedValue({ tools: [] })

    const firstTools = await client.listTools()
    expect(firstTools).toEqual([])
    expect(client.connectionState).toBe('failed')

    await client.connect(true)
    const secondTools = await client.listTools()

    expect(secondTools).toEqual([])
    expect(client.connectionState).toBe('connected')
    expect(sdkClientMock.connect).toHaveBeenCalledTimes(2)
  })
})

describe('tool provider consumers', () => {
  type TestTransport = {
    start: ReturnType<typeof vi.fn>
    send: ReturnType<typeof vi.fn>
    close: ReturnType<typeof vi.fn>
  }
  let transports: TestTransport[]

  const sdkClient = (index: number): Record<string, ReturnType<typeof vi.fn>> =>
    vi.mocked(Client).mock.results[index]!.value
  const flushMicrotasks = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
  const createGate = (): { promise: Promise<void>; resolve: () => void } => {
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    transports = []
    const createSdkClient = vi.mocked(Client).getMockImplementation()!
    vi.mocked(Client).mockImplementation(function (this: unknown, ...args: unknown[]) {
      const instance = (createSdkClient as (...a: unknown[]) => Record<string, ReturnType<typeof vi.fn>>).apply(
        this,
        args
      )
      instance.listTools!.mockResolvedValue({
        tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object' } }],
      })
      return instance
    } as never)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function createFactoryClient(continueOnError = false): McpClient {
    return new McpClient({
      applicationName: 'TestApp',
      continueOnError,
      transport: () => {
        const transport = { start: vi.fn(), send: vi.fn(), close: vi.fn() }
        transports.push(transport)
        return transport as unknown as Transport
      },
    })
  }

  function createInstanceClient(continueOnError = false): McpClient {
    return new McpClient({ applicationName: 'TestApp', transport: mockTransport, continueOnError })
  }

  it('loads the same tools as listTools', async () => {
    const client = createInstanceClient()

    const loaded = await client.loadTools()
    const listed = await client.listTools()

    expect(loaded.map((tool) => tool.name)).toEqual(['echo'])
    expect(loaded.map((tool) => tool.name)).toEqual(listed.map((tool) => tool.name))
  })

  describe('transport instance deprecation', () => {
    const deprecation = (name: string): string =>
      `client=<${name}> | agents cannot close an mcp client built on a transport instance`

    it('warns once when an agent loads an instance client nobody connected', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const client = new McpClient({ applicationName: 'InstanceUnconnected', transport: mockTransport })

      await client.loadTools()
      await client.loadTools()

      const warnings = warnSpy.mock.calls.filter(([msg]) => String(msg).startsWith(deprecation('InstanceUnconnected')))
      expect(warnings).toHaveLength(1)
    })

    it('does not warn for an instance client the caller connected', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const client = new McpClient({ applicationName: 'InstanceConnected', transport: mockTransport })
      await client.connect()

      await client.loadTools()

      expect(warnSpy.mock.calls.some(([msg]) => String(msg).startsWith(deprecation('InstanceConnected')))).toBe(false)
    })

    it('does not warn for a factory client', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const client = new McpClient({
        applicationName: 'FactoryClient',
        transport: () => ({ start: vi.fn(), send: vi.fn(), close: vi.fn() }) as unknown as Transport,
      })

      await client.loadTools()

      expect(warnSpy.mock.calls.some(([msg]) => String(msg).startsWith(deprecation('FactoryClient')))).toBe(false)
    })
  })

  it('disconnects a connection that loadTools opened when the last consumer leaves', async () => {
    const client = createFactoryClient()
    client.addConsumer('a')
    client.addConsumer('b')
    await client.loadTools()

    await client.removeConsumer('a')
    expect(client.connectionState).toBe('connected')
    expect(sdkClient(0).close).not.toHaveBeenCalled()

    await client.removeConsumer('b')
    expect(client.connectionState).toBe('disconnected')
    expect(sdkClient(0).close).toHaveBeenCalledTimes(1)
    expect(transports[0]!.close).toHaveBeenCalledTimes(1)
  })

  it('adds a repeated consumer id once and synchronously', async () => {
    const client = createFactoryClient()
    expect(client.addConsumer('a')).toBeUndefined()
    client.addConsumer('a')
    await client.loadTools()

    await client.removeConsumer('a')

    expect(client.connectionState).toBe('disconnected')
  })

  it('ignores a repeated removeConsumer call', async () => {
    const client = createFactoryClient()
    client.addConsumer('a')
    await client.loadTools()

    await client.removeConsumer('a')
    await client.removeConsumer('a')

    expect(sdkClient(0).close).toHaveBeenCalledTimes(1)
  })

  it('leaves a connection opened through connect() open when the last consumer leaves', async () => {
    const client = createFactoryClient()
    await client.connect()
    client.addConsumer('a')
    await client.loadTools()

    await client.removeConsumer('a')

    expect(client.connectionState).toBe('connected')
    expect(sdkClient(0).close).not.toHaveBeenCalled()
  })

  it('leaves a connection still being opened through connect() to the caller', async () => {
    const client = createFactoryClient()
    const connecting = client.connect()
    client.addConsumer('a')
    await client.loadTools()

    await client.removeConsumer('a')
    await connecting

    expect(client.connectionState).toBe('connected')
    expect(sdkClient(0).close).not.toHaveBeenCalled()
  })

  it('reconnects a transport factory client on a new transport for a later consumer', async () => {
    const client = createFactoryClient()
    client.addConsumer('a')
    await client.loadTools()
    await client.removeConsumer('a')

    client.addConsumer('b')
    await client.loadTools()

    expect(transports).toHaveLength(2)
    expect(sdkClient(1).connect).toHaveBeenCalledWith(transports[1], { timeout: McpClient.DEFAULT_STARTUP_TIMEOUT })
    expect(client.connectionState).toBe('connected')
  })

  it('reconnects a url client on a new transport for a later consumer', async () => {
    const client = new McpClient({ applicationName: 'TestApp', url: 'http://localhost:9' })
    client.addConsumer('a')
    await client.loadTools()
    await client.removeConsumer('a')
    expect(sdkClient(0).close).toHaveBeenCalledTimes(1)

    client.addConsumer('b')
    await client.loadTools()

    expect(vi.mocked(StreamableHTTPClientTransport)).toHaveBeenCalledTimes(2)
    expect(sdkClient(1).connect).toHaveBeenCalledTimes(1)
    expect(client.connectionState).toBe('connected')
  })

  it('resets a failed continueOnError connection when the last consumer leaves', async () => {
    const client = createFactoryClient(true)
    sdkClient(0).connect!.mockRejectedValueOnce(new Error('connection refused'))
    client.addConsumer('a')
    expect(await client.loadTools()).toEqual([])
    expect(client.connectionState).toBe('failed')

    await client.removeConsumer('a')
    client.addConsumer('b')
    const tools = await client.loadTools()

    expect(sdkClient(1).connect).toHaveBeenCalledWith(transports[1], { timeout: McpClient.DEFAULT_STARTUP_TIMEOUT })
    expect(client.connectionState).toBe('connected')
    expect(tools.map((tool) => tool.name)).toEqual(['echo'])
  })

  it('never disconnects a client given a transport instance', async () => {
    const client = createInstanceClient()
    client.addConsumer('a')
    await client.loadTools()

    await client.removeConsumer('a')
    client.addConsumer('b')
    await client.loadTools()
    await client.removeConsumer('b')

    expect(client.connectionState).toBe('connected')
    expect(sdkClient(0).close).not.toHaveBeenCalled()
    expect(sdkClient(0).connect).toHaveBeenCalledTimes(1)
  })

  it('does not disconnect a failed continueOnError client given a transport instance', async () => {
    const client = createInstanceClient(true)
    sdkClient(0).connect!.mockRejectedValueOnce(new Error('connection refused'))
    client.addConsumer('a')
    await client.loadTools()
    expect(client.connectionState).toBe('failed')

    await client.removeConsumer('a')

    expect(client.connectionState).toBe('failed')
    expect(sdkClient(0).close).not.toHaveBeenCalled()
  })

  it('connects the next consumer on a new transport only after the previous close finishes', async () => {
    const client = createFactoryClient()
    client.addConsumer('a')
    await client.loadTools()
    const closeGate = createGate()
    transports[0]!.close.mockReturnValue(closeGate.promise)

    const removal = client.removeConsumer('a')
    client.addConsumer('b')
    const loading = client.loadTools()
    await flushMicrotasks()
    expect(transports).toHaveLength(1)

    closeGate.resolve()
    const tools = await loading
    await removal

    expect(tools.map((tool) => tool.name)).toEqual(['echo'])
    expect(client.connectionState).toBe('connected')
    expect(transports).toHaveLength(2)
    expect(transports[1]!.close).not.toHaveBeenCalled()
    expect(sdkClient(1).close).not.toHaveBeenCalled()
    expect(sdkClient(1).connect).toHaveBeenCalledWith(transports[1], { timeout: McpClient.DEFAULT_STARTUP_TIMEOUT })
  })

  it('does not let a pending SDK client close tear down the next connection', async () => {
    const client = createFactoryClient()
    client.addConsumer('a')
    await client.loadTools()
    const closeGate = createGate()
    sdkClient(0).close!.mockReturnValue(closeGate.promise)

    const removal = client.removeConsumer('a')
    client.addConsumer('b')
    const loading = client.loadTools()
    await flushMicrotasks()
    closeGate.resolve()
    await Promise.all([removal, loading])

    expect(transports[0]!.close).toHaveBeenCalledTimes(1)
    expect(transports[1]!.close).not.toHaveBeenCalled()
    expect(client.connectionState).toBe('connected')
  })

  it('makes a direct connect wait for a running disconnect', async () => {
    const client = createInstanceClient()
    await client.connect()
    const closeGate = createGate()
    sdkClient(0).close!.mockReturnValue(closeGate.promise)

    const disconnecting = client.disconnect()
    const connecting = client.connect()
    await flushMicrotasks()
    expect(sdkClient(0).connect).toHaveBeenCalledTimes(1)

    closeGate.resolve()
    await Promise.all([disconnecting, connecting])

    expect(sdkClient(0).connect).toHaveBeenCalledTimes(2)
    expect(client.connectionState).toBe('connected')
  })

  it('starts a new connect instead of joining one that a disconnect cancelled', async () => {
    const client = createFactoryClient()
    const connectGate = createGate()
    sdkClient(0).connect!.mockReturnValueOnce(connectGate.promise)
    const cancelled = client.connect()
    const cancelledResult = expect(cancelled).rejects.toThrow('MCP client disconnected')
    await flushMicrotasks()

    const disconnecting = client.disconnect()
    const loading = client.loadTools()
    connectGate.resolve()

    await cancelledResult
    await disconnecting
    expect((await loading).map((tool) => tool.name)).toEqual(['echo'])
    expect(client.connectionState).toBe('connected')
    expect(transports).toHaveLength(2)
    expect(sdkClient(1).connect).toHaveBeenCalledWith(transports[1], { timeout: McpClient.DEFAULT_STARTUP_TIMEOUT })
    expect(sdkClient(1).close).not.toHaveBeenCalled()
  })

  it('leaves a newer connection open when a cancelled attempt reaches its startup timeout', async () => {
    const client = new McpClient({
      applicationName: 'TestApp',
      startupTimeout: 50,
      transport: () => {
        const transport = { start: vi.fn(), send: vi.fn(), close: vi.fn() }
        transports.push(transport)
        return transport as unknown as Transport
      },
    })
    sdkClient(0).connect!.mockReturnValueOnce(new Promise(() => {}))
    const cancelled = expect(client.connect()).rejects.toThrow('MCP client disconnected')
    await flushMicrotasks()

    await client.disconnect()
    await client.loadTools()
    expect(client.connectionState).toBe('connected')
    await cancelled

    expect(client.connectionState).toBe('connected')
    expect(sdkClient(1).close).not.toHaveBeenCalled()
    expect(transports[1]!.close).not.toHaveBeenCalled()
    expect(transports[0]!.close).toHaveBeenCalled()
  })

  it('lets a caller that awaited the cancelled connect see it closed', async () => {
    const client = createFactoryClient()
    const connectGate = createGate()
    sdkClient(0).connect!.mockReturnValueOnce(connectGate.promise)
    const first = expect(client.connect()).rejects.toThrow('MCP client disconnected')
    const second = expect(client.connect()).rejects.toThrow('MCP client disconnected')
    await flushMicrotasks()

    const disconnecting = client.disconnect()
    connectGate.resolve()

    await Promise.all([first, second, disconnecting])
    expect(client.connectionState).toBe('disconnected')
  })

  it('closes a connection opened for an agent that left while a cancelled attempt was pending', async () => {
    const client = createFactoryClient()
    const connectGate = createGate()
    sdkClient(0).connect!.mockReturnValueOnce(connectGate.promise)
    client.addConsumer('a')
    const loadingA = expect(client.loadTools()).rejects.toThrow('MCP client disconnected')
    await flushMicrotasks()
    await client.removeConsumer('a')

    client.addConsumer('b')
    const loadingB = client.loadTools()
    connectGate.resolve()
    await loadingA
    await loadingB

    expect(client.connectionState).toBe('connected')
    await client.removeConsumer('b')

    expect(client.connectionState).toBe('disconnected')
    expect(transports[1]!.close).toHaveBeenCalledTimes(1)
  })

  it('closes through the public disconnect so an instance patch of it runs', async () => {
    const client = createFactoryClient()
    const original = client.disconnect.bind(client)
    const patched = vi.fn(original)
    client.disconnect = patched
    client.addConsumer('a')
    await client.loadTools()

    await client.removeConsumer('a')

    expect(patched).toHaveBeenCalledTimes(1)
    expect(client.connectionState).toBe('disconnected')
    expect(transports[0]!.close).toHaveBeenCalledTimes(1)
  })

  it('builds a fresh transport and vendor client after a first attempt was cancelled', async () => {
    const client = createFactoryClient()
    const cancelled = expect(client.connect()).rejects.toThrow('MCP client disconnected')
    await client.disconnect()
    await cancelled

    await client.connect()

    expect(transports).toHaveLength(2)
    expect(transports[0]!.close).toHaveBeenCalledTimes(1)
    expect(vi.mocked(Client)).toHaveBeenCalledTimes(2)
    expect(sdkClient(1).connect).toHaveBeenCalledWith(transports[1], { timeout: McpClient.DEFAULT_STARTUP_TIMEOUT })
    expect(transports[1]!.close).not.toHaveBeenCalled()
    expect(client.connectionState).toBe('connected')
  })

  describe('lazy transport factory', () => {
    it('calls the factory once per connection attempt and never in the constructor', async () => {
      const factory = vi.fn(() => ({ start: vi.fn(), send: vi.fn(), close: vi.fn() }) as unknown as Transport)
      const client = new McpClient({ applicationName: 'TestApp', transport: factory })
      expect(factory).toHaveBeenCalledTimes(0)
      expect(client.client).toBe(sdkClient(0))

      await client.connect()
      expect(factory).toHaveBeenCalledTimes(1)
      expect(sdkClient(0).connect).toHaveBeenCalledWith(factory.mock.results[0]!.value, {
        timeout: McpClient.DEFAULT_STARTUP_TIMEOUT,
      })

      await client.disconnect()
      await client.connect()
      expect(factory).toHaveBeenCalledTimes(2)
      await client.disconnect()
      await client.connect()
      expect(factory).toHaveBeenCalledTimes(3)
    })

    it('disconnects a factory client that never connected', async () => {
      const factory = vi.fn()
      const client = new McpClient({ applicationName: 'TestApp', transport: factory })

      await client.disconnect()

      expect(factory).not.toHaveBeenCalled()
      expect(client.connectionState).toBe('disconnected')
    })

    it('fails the state when the first factory call throws under continueOnError', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const client = new McpClient({
        applicationName: 'TestApp',
        continueOnError: true,
        transport: () => {
          throw new Error('spawn failed')
        },
      })

      await client.connect()

      expect(client.connectionState).toBe('failed')
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('spawn failed'))
    })

    it('rejects connect with the error of a throwing first factory call', async () => {
      const client = new McpClient({
        applicationName: 'TestApp',
        transport: () => {
          throw new Error('spawn failed')
        },
      })

      await expect(client.connect()).rejects.toThrow('spawn failed')
    })

    it('still rejects an invalid factory configuration in the constructor', () => {
      expect(() => new McpClient({ transport: () => ({}) as unknown as Transport, headers: { a: 'b' } })).toThrow(
        'require "url"'
      )
    })
  })

  describe('a rebuild that throws', () => {
    function createRebuildFailingClient(continueOnError: boolean): McpClient {
      let attempts = 0
      return new McpClient({
        applicationName: 'TestApp',
        continueOnError,
        transport: () => {
          if (++attempts > 1) throw new Error('rebuild failed')
          return { start: vi.fn(), send: vi.fn(), close: vi.fn() } as unknown as Transport
        },
      })
    }

    it('fails the state under continueOnError', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const client = createRebuildFailingClient(true)
      await client.connect()

      await client.connect(true)

      expect(client.connectionState).toBe('failed')
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('rebuild failed'))
    })

    it('rejects connect without continueOnError', async () => {
      const client = createRebuildFailingClient(false)
      await client.connect()

      await expect(client.connect(true)).rejects.toThrow('rebuild failed')
    })

    it('fails the state of a url client under continueOnError', async () => {
      vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const client = new McpClient({ applicationName: 'TestApp', url: 'http://localhost:9', continueOnError: true })
      await client.connect()
      vi.mocked(StreamableHTTPClientTransport).mockImplementationOnce(function () {
        throw new Error('rebuild failed')
      })

      await client.connect(true)

      expect(client.connectionState).toBe('failed')
    })
  })

  it('keeps the connection of a user who reconnects after an agent opened it', async () => {
    const client = createFactoryClient()
    client.addConsumer('a')
    await client.loadTools()

    await client.disconnect()
    await client.connect()
    await client.removeConsumer('a')

    expect(client.connectionState).toBe('connected')
    expect(transports[1]!.close).not.toHaveBeenCalled()
  })

  it('does not reconnect for a tools refresh that fires after a disconnect', async () => {
    const client = createFactoryClient()
    await client.connect()
    const onChanged = vi.mocked(Client).mock.calls[0]![1]!.listChanged!.tools!.onChanged
    const listed = sdkClient(0).listTools!.mock.calls.length

    const disconnecting = client.disconnect()
    onChanged(null, null)
    await disconnecting
    onChanged(null, null)
    await flushMicrotasks()

    expect(client.connectionState).toBe('disconnected')
    expect(sdkClient(0).connect).toHaveBeenCalledTimes(1)
    expect(sdkClient(0).listTools).toHaveBeenCalledTimes(listed)
    expect(transports).toHaveLength(1)
  })
})

describe('connect retry transport rebuild', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  // Guards against #4095: a StreamableHTTP transport cannot start twice, so the
  // continueOnError recovery path must build a fresh transport and client for the retry.
  it('retries a url-configured client on a fresh transport and client', async () => {
    const client = new McpClient({ applicationName: 'TestApp', url: 'http://localhost:9', continueOnError: true })
    const firstSdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
    firstSdkClientMock.connect.mockRejectedValue(new Error('connection refused'))

    await client.connect()
    expect(client.connectionState).toBe('failed')
    expect(vi.mocked(StreamableHTTPClientTransport)).toHaveBeenCalledTimes(1)

    await client.connect(true)

    const secondSdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
    expect(vi.mocked(StreamableHTTPClientTransport)).toHaveBeenCalledTimes(2)
    expect(secondSdkClientMock).not.toBe(firstSdkClientMock)
    expect(secondSdkClientMock.connect).toHaveBeenCalledTimes(1)
    expect(client.connectionState).toBe('connected')
  })

  it('forces reconnection of a url-configured client on a fresh transport', async () => {
    const client = new McpClient({ applicationName: 'TestApp', url: 'http://localhost:9' })
    const firstSdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value

    await client.connect()
    await client.connect(true)

    expect(firstSdkClientMock.close).toHaveBeenCalled()
    expect(vi.mocked(StreamableHTTPClientTransport)).toHaveBeenCalledTimes(2)
    expect(client.connectionState).toBe('connected')
  })

  it('connects a url-configured client on a fresh transport after disconnect', async () => {
    const client = new McpClient({ applicationName: 'TestApp', url: 'http://localhost:9' })

    await client.connect()
    await client.disconnect()
    await client.connect()

    expect(vi.mocked(StreamableHTTPClientTransport)).toHaveBeenCalledTimes(2)
    expect(client.connectionState).toBe('connected')
  })

  it('retries a transport factory client on a fresh transport and client', async () => {
    const transports: unknown[] = []
    const client = new McpClient({
      applicationName: 'TestApp',
      continueOnError: true,
      transport: () => {
        const transport = { start: vi.fn(), send: vi.fn(), close: vi.fn() }
        transports.push(transport)
        return transport as unknown as Transport
      },
    })
    const firstSdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
    firstSdkClientMock.connect.mockRejectedValue(new Error('connection refused'))

    await client.connect()
    expect(transports).toHaveLength(1)
    await client.connect(true)

    const secondSdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
    expect(transports).toHaveLength(2)
    expect(secondSdkClientMock).not.toBe(firstSdkClientMock)
    expect(secondSdkClientMock.connect).toHaveBeenCalledWith(transports[1], {
      timeout: McpClient.DEFAULT_STARTUP_TIMEOUT,
    })
    expect(client.connectionState).toBe('connected')
  })

  it('rejects a transport factory combined with headers', () => {
    expect(() => new McpClient({ transport: () => mockTransport, headers: { 'x-test': '1' } })).toThrow('require "url"')
  })

  it('retries a caller-supplied transport on the same client and transport', async () => {
    const clientCountBefore = vi.mocked(Client).mock.results.length
    const client = new McpClient({ applicationName: 'TestApp', transport: mockTransport, continueOnError: true })
    const sdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
    sdkClientMock.connect.mockRejectedValueOnce(new Error('connection refused'))

    await client.connect()
    await client.connect(true)

    expect(vi.mocked(Client).mock.results.length).toBe(clientCountBefore + 1)
    expect(sdkClientMock.connect).toHaveBeenCalledTimes(2)
    expect(sdkClientMock.connect).toHaveBeenLastCalledWith(mockTransport, {
      timeout: McpClient.DEFAULT_STARTUP_TIMEOUT,
    })
    expect(client.connectionState).toBe('connected')
  })
})

describe('log routing', () => {
  let notificationHandler: (notification: { params: LoggingMessageNotificationParams }) => void
  let sdkClientMock: {
    connect: ReturnType<typeof vi.fn>
    setNotificationHandler: ReturnType<typeof vi.fn>
    setRequestHandler: ReturnType<typeof vi.fn>
    getServerCapabilities: ReturnType<typeof vi.fn>
    getServerVersion: ReturnType<typeof vi.fn>
    getInstructions: ReturnType<typeof vi.fn>
  }

  beforeEach(() => {
    vi.clearAllMocks()
    new McpClient({ applicationName: 'TestApp', transport: mockTransport })
    sdkClientMock = vi.mocked(Client).mock.results.at(-1)!.value
    // Handler is registered in the constructor — read it from the first setNotificationHandler call
    notificationHandler = sdkClientMock.setNotificationHandler.mock.calls[0]![1]
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('routes debug level to logger.debug', () => {
    const spy = vi.spyOn(logger, 'debug').mockImplementation(() => {})
    notificationHandler({ params: { level: 'debug', data: 'hello' } })
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('hello'))
  })

  it('routes info level to logger.info', () => {
    const spy = vi.spyOn(logger, 'info').mockImplementation(() => {})
    notificationHandler({ params: { level: 'info', data: 'hello' } })
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('hello'))
  })

  it('routes notice level to logger.info', () => {
    const spy = vi.spyOn(logger, 'info').mockImplementation(() => {})
    notificationHandler({ params: { level: 'notice', data: 'hello' } })
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('hello'))
  })

  it('routes warning level to logger.warn', () => {
    const spy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    notificationHandler({ params: { level: 'warning', data: 'hello' } })
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('hello'))
  })

  it('routes error level to logger.error', () => {
    const spy = vi.spyOn(logger, 'error').mockImplementation(() => {})
    notificationHandler({ params: { level: 'error', data: 'hello' } })
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('hello'))
  })

  it('routes critical level to logger.error', () => {
    const spy = vi.spyOn(logger, 'error').mockImplementation(() => {})
    notificationHandler({ params: { level: 'critical', data: 'hello' } })
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('hello'))
  })

  it('routes alert level to logger.error', () => {
    const spy = vi.spyOn(logger, 'error').mockImplementation(() => {})
    notificationHandler({ params: { level: 'alert', data: 'hello' } })
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('hello'))
  })

  it('routes emergency level to logger.error', () => {
    const spy = vi.spyOn(logger, 'error').mockImplementation(() => {})
    notificationHandler({ params: { level: 'emergency', data: 'hello' } })
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('hello'))
  })

  it('includes logger name and data in the message', () => {
    const spy = vi.spyOn(logger, 'info').mockImplementation(() => {})
    notificationHandler({ params: { level: 'info', logger: 'my-server', data: { key: 'val' } } })
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('my-server'))
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('key'))
  })

  it('calls custom logHandler when provided', () => {
    const customHandler = vi.fn()
    new McpClient({ applicationName: 'TestApp', transport: mockTransport, logHandler: customHandler })
    const customSdkMock = vi.mocked(Client).mock.results.at(-1)!.value
    const capturedHandler = customSdkMock.setNotificationHandler.mock.calls[0]![1]

    const params: LoggingMessageNotificationParams = { level: 'info', data: 'test' }
    capturedHandler({ params })

    expect(customHandler).toHaveBeenCalledWith(params)
  })
})

describe('McpClient transport resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('constructs StreamableHTTPClientTransport when url is provided', () => {
    new McpClient({ url: 'https://mcp.example.com' })
    expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(new URL('https://mcp.example.com'), {})
  })

  it('constructs ClientCredentialsProvider when auth is provided', () => {
    new McpClient({ url: 'https://mcp.example.com', auth: { clientId: 'id', clientSecret: 'secret' } })
    expect(ClientCredentialsProvider).toHaveBeenCalledWith({ clientId: 'id', clientSecret: 'secret' })
    expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(new URL('https://mcp.example.com'), {
      authProvider: expect.anything(),
    })
  })

  it('passes scopes as space-separated string', () => {
    new McpClient({
      url: 'https://mcp.example.com',
      auth: { clientId: 'id', clientSecret: 'secret', scopes: ['read', 'write'] },
    })
    expect(ClientCredentialsProvider).toHaveBeenCalledWith({
      clientId: 'id',
      clientSecret: 'secret',
      scope: 'read write',
    })
  })

  it('passes issuer as expectedIssuer without warning', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    new McpClient({
      url: 'https://mcp.example.com',
      auth: { clientId: 'id', clientSecret: 'secret', issuer: 'https://auth.example.com' },
    })
    expect(ClientCredentialsProvider).toHaveBeenCalledWith({
      clientId: 'id',
      clientSecret: 'secret',
      expectedIssuer: 'https://auth.example.com',
    })
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('warns once per host when auth has no issuer', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const client = new McpClient({
      url: 'https://user:password@no-issuer.example.com/mcp?key=value',
      auth: { clientId: 'id', clientSecret: 'secret' },
    })
    await client.connect()
    await client.connect(true)
    expect(warnSpy.mock.calls).toStrictEqual([
      [
        'host=<no-issuer.example.com> | oauth client credentials have no issuer, the mcp server decides which authorization server receives them | set the auth issuer to pin the authorization server',
      ],
    ])
  })

  it.each(['', 'auth.example.com', 'ftp://auth.example.com'])('throws when issuer is %j', (issuer) => {
    expect(
      () => new McpClient({ url: 'https://mcp.example.com', auth: { clientId: 'id', clientSecret: 'secret', issuer } })
    ).toThrow('"auth.issuer" must be an http:// or https:// URL')
    expect(ClientCredentialsProvider).not.toHaveBeenCalled()
  })

  it('passes custom authProvider to transport', () => {
    const customProvider = { redirectUrl: undefined, clientMetadata: {} } as never
    new McpClient({ url: 'https://mcp.example.com', authProvider: customProvider })
    expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(new URL('https://mcp.example.com'), {
      authProvider: customProvider,
    })
  })

  it('throws when both transport and url are provided', () => {
    expect(() => new McpClient({ transport: mockTransport, url: 'https://mcp.example.com' } as never)).toThrow(
      'provide either "transport" or "url", not both'
    )
  })

  it('throws when neither transport nor url is provided', () => {
    expect(() => new McpClient({} as never)).toThrow('either "transport" or "url" must be provided')
  })

  it('throws when auth is provided with transport', () => {
    expect(
      () => new McpClient({ transport: mockTransport, auth: { clientId: 'x', clientSecret: 'y' } } as never)
    ).toThrow('"auth", "authProvider", and "headers" require "url"')
  })

  it('throws when both auth and authProvider are provided', () => {
    const customProvider = {} as never
    expect(
      () =>
        new McpClient({
          url: 'https://mcp.example.com',
          auth: { clientId: 'x', clientSecret: 'y' },
          authProvider: customProvider,
        } as never)
    ).toThrow('provide either "auth" or "authProvider", not both')
  })

  it('accepts URL instance for url field', () => {
    const url = new URL('https://mcp.example.com/path')
    new McpClient({ url })
    expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(url, {})
  })

  it('passes headers as requestInit to transport', () => {
    new McpClient({ url: 'https://mcp.example.com', headers: { 'X-Api-Key': 'abc' } })
    expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(new URL('https://mcp.example.com'), {
      requestInit: { headers: { 'X-Api-Key': 'abc' } },
    })
  })

  it('passes both auth and headers to transport', () => {
    new McpClient({
      url: 'https://mcp.example.com',
      auth: { clientId: 'id', clientSecret: 'secret' },
      headers: { 'X-Trace': '123' },
    })
    expect(ClientCredentialsProvider).toHaveBeenCalledWith({ clientId: 'id', clientSecret: 'secret' })
    expect(StreamableHTTPClientTransport).toHaveBeenCalledWith(new URL('https://mcp.example.com'), {
      authProvider: expect.anything(),
      requestInit: { headers: { 'X-Trace': '123' } },
    })
  })

  it('throws when headers is provided with transport', () => {
    expect(() => new McpClient({ transport: mockTransport, headers: { 'X-Foo': 'bar' } } as never)).toThrow(
      '"auth", "authProvider", and "headers" require "url"'
    )
  })
})
