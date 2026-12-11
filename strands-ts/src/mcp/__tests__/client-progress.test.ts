import { afterEach, describe, it, expect, vi } from 'vitest'
import { InMemoryTransport } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { propagation, trace, TraceFlags, type SpanContext } from '@opentelemetry/api'
import { z } from 'zod'
import { McpClient, type McpClientOptions, type McpProgress } from '../client.js'

/**
 * Exercises progress delivery over a real (in-memory) MCP transport, unlike client.test.ts,
 * which mocks the MCP SDK Client and therefore bypasses the wire, the progress token, and
 * the request timers.
 */
describe('McpClient progress over a real transport', () => {
  interface ServerToolExtra {
    mcpReq: {
      _meta?: { progressToken?: string | number }
      notify: (notification: { method: string; params: Record<string, unknown> }) => Promise<void>
    }
  }

  async function connectToSlowServer(options: Omit<McpClientOptions, 'applicationName'>): Promise<McpClient> {
    const server = new McpServer({ name: 'progress-test-server', version: '1.0.0' })
    server.registerTool(
      'slow',
      { description: 'reports progress over several steps', inputSchema: { steps: z.number() } },
      async ({ steps }, extra) => {
        // On the 2.0 server the progress token lives at extra.mcpReq._meta.progressToken, not extra._meta.
        const mcpReq = (extra as unknown as ServerToolExtra).mcpReq
        const progressToken = mcpReq._meta?.progressToken
        for (let step = 1; step <= steps; step++) {
          await new Promise((resolve) => setTimeout(resolve, 200))
          if (progressToken !== undefined) {
            await mcpReq.notify({
              method: 'notifications/progress',
              params: { progressToken, progress: step, total: steps },
            })
          }
        }
        return {
          content: [{ type: 'text', text: progressToken === undefined ? 'done without token' : 'done with token' }],
        }
      }
    )

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    return new McpClient({ transport: clientTransport, ...options })
  }

  it('resetTimeoutOnProgress still resets the request timer when the user callback owns the onprogress slot', async () => {
    const progressUpdates: McpProgress[] = []
    // The server never advertises tasks, so the call runs on the direct path. tasksConfig only
    // supplies the timeout shape: a requestTimeout under the per-step delay that survives through
    // progress resets, with pollTimeout leaving room for the whole call.
    const client = await connectToSlowServer({
      tasksConfig: { requestTimeout: 300, pollTimeout: 5_000 },
      progressCallback: (progress) => progressUpdates.push(progress),
    })
    const tools = await client.listTools()

    // 5 steps of 200ms work under a 300ms per-request timeout: only a working reset finishes.
    await client.callTool(tools[0]!, { steps: 5 })

    expect(progressUpdates).toEqual([
      { progress: 1, total: 5 },
      { progress: 2, total: 5 },
      { progress: 3, total: 5 },
      { progress: 4, total: 5 },
      { progress: 5, total: 5 },
    ])
  }, 15000)

  it('sends no progress token when no callback is registered', async () => {
    const client = await connectToSlowServer({})
    const tools = await client.listTools()

    const result = (await client.callTool(tools[0]!, { steps: 1 })) as { content: { text: string }[] }

    expect(result.content[0]!.text).toBe('done without token')
  }, 15000)
})

describe('McpClient trace context over a real transport with strict input schema', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('delivers traceparent in params._meta without violating strict additionalProperties: false schema', async () => {
    const traceparent = '00-1234567890abcdef1234567890abcdef-1234567890abcdef-01'
    vi.spyOn(trace, 'getSpan').mockReturnValue({
      spanContext: () =>
        ({
          traceId: '1234567890abcdef1234567890abcdef',
          spanId: '1234567890abcdef',
          traceFlags: TraceFlags.SAMPLED,
        }) as SpanContext,
    } as unknown as ReturnType<typeof trace.getSpan>)
    vi.spyOn(propagation, 'inject').mockImplementation((_ctx, carrier) => {
      if (carrier && typeof carrier === 'object') {
        ;(carrier as Record<string, string>).traceparent = traceparent
      }
    })

    let receivedArgs: Record<string, unknown> | undefined
    let receivedMeta: Record<string, unknown> | undefined

    const server = new McpServer({ name: 'strict-schema-server', version: '1.0.0' })
    server.registerTool(
      'add',
      {
        description: 'Adds two numbers under a closed schema',
        inputSchema: z.strictObject({ a: z.number(), b: z.number() }),
      },
      async (args, extra) => {
        receivedArgs = args
        receivedMeta = (extra as unknown as { mcpReq: { _meta?: Record<string, unknown> } }).mcpReq._meta
        return { content: [{ type: 'text', text: String(args.a + args.b) }] }
      }
    )

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new McpClient({ transport: clientTransport })
    try {
      const tools = await client.listTools()
      const result = (await client.callTool(tools[0]!, { a: 2, b: 3 })) as {
        isError?: boolean
        content: { text: string }[]
      }

      expect(result.isError).not.toBe(true)
      expect(result.content[0]!.text).toBe('5')
      expect(receivedArgs).toStrictEqual({ a: 2, b: 3 })
      expect(receivedMeta).toMatchObject({ traceparent })
    } finally {
      await client.disconnect()
      await server.close()
    }
  })
})
