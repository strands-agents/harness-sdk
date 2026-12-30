import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/client'
import { Agent, type ToolList } from '../agent.js'
import { McpClient } from '../../mcp/index.js'
import { ToolProvider } from '../../tools/tool-provider.js'
import type { Tool } from '../../tools/tool.js'
import { logger } from '../../logging/logger.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'

setFlagsFromString('--expose-gc')
const gc = runInNewContext('gc') as () => void

const GC_WARNING = 'agent was garbage collected without shutdown'

async function collectUntil(done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50 && !done(); attempt++) {
    gc()
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

class CountingProvider extends ToolProvider {
  readonly consumers = new Set<string>()
  readonly removed: string[] = []

  async loadTools(): Promise<Tool[]> {
    return []
  }

  addConsumer(consumerId: string): void {
    this.consumers.add(consumerId)
  }

  async removeConsumer(consumerId: string): Promise<void> {
    this.consumers.delete(consumerId)
    this.removed.push(consumerId)
  }
}

/** Initializes an agent in its own scope so nothing in the test keeps it reachable. */
async function initializeAndDrop(tools: ToolList): Promise<WeakRef<Agent>> {
  const agent = new Agent({ model: new MockMessageModel(), tools, printer: false })
  await agent.initialize()
  return new WeakRef(agent)
}

/**
 * Serves one request with its own client and agent, cleaning up with `client.disconnect()` only. The
 * abort listener shares the transport factory's closure scope, so the client reaches the agent.
 */
async function serveRequest(collected: FinalizationRegistry<undefined>): Promise<void> {
  const client = new McpClient({
    transport: () => ({ start: vi.fn(), send: vi.fn(), close: vi.fn() }) as never,
  })
  const agent = new Agent({ model: new MockMessageModel(), tools: [client], printer: false })
  const request = new AbortController()
  request.signal.addEventListener('abort', () => agent.cancel())
  await agent.initialize()
  await client.disconnect()
  collected.register(agent, undefined)
}

describe('Agent garbage collection without shutdown', () => {
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('releases the tool providers of each collected agent and warns once', async () => {
    const provider = new CountingProvider()

    const agentRefs = [
      await initializeAndDrop([provider]),
      await initializeAndDrop([provider]),
      await initializeAndDrop([provider]),
    ]
    await collectUntil(() => provider.removed.length === 3)

    expect(agentRefs.map((ref) => ref.deref())).toStrictEqual([undefined, undefined, undefined])
    expect(provider.removed).toHaveLength(3)
    expect(provider.consumers.size).toBe(0)
    const gcWarnings = warn.mock.calls.filter((call: unknown[]) => String(call[0]).includes(GC_WARNING))
    expect(gcWarnings).toHaveLength(1)
  })

  it('is collected when a provider reaches it through a closure', async () => {
    vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined)
    vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined)
    vi.spyOn(Client.prototype, 'listTools').mockResolvedValue({ tools: [] })
    // A registry rather than a WeakRef, which keeps its target alive for the rest of the current job.
    let collectedCount = 0
    const collected = new FinalizationRegistry<undefined>(() => collectedCount++)

    for (let index = 0; index < 5; index++) await serveRequest(collected)
    // Mocks record each call's receiver, which would keep the clients reachable.
    vi.clearAllMocks()
    await collectUntil(() => collectedCount === 5)

    expect(collectedCount).toBe(5)
  })

  it('releases nothing more for an agent that was shut down', async () => {
    const provider = new CountingProvider()
    let agentRef: WeakRef<Agent> | undefined
    await (async (): Promise<void> => {
      const agent = new Agent({ model: new MockMessageModel(), tools: [provider], printer: false })
      await agent.initialize()
      await agent.shutdown()
      agentRef = new WeakRef(agent)
    })()

    await collectUntil(() => agentRef!.deref() === undefined)
    let cycles = 0
    await collectUntil(() => ++cycles > 5)

    expect(provider.removed).toHaveLength(1)
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining(GC_WARNING))
  })

  it('closes a shared client once the last agent sharing it is collected', async () => {
    vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined)
    vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined)
    vi.spyOn(Client.prototype, 'listTools').mockResolvedValue({
      tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object' } }],
    })
    const client = new McpClient({
      transport: () => ({ start: vi.fn(), send: vi.fn(), close: vi.fn() }) as never,
    })
    const shutDown = new Agent({ model: new MockMessageModel(), tools: [client], printer: false })
    await shutDown.initialize()

    const droppedRef = await initializeAndDrop([client])
    await shutDown.shutdown()
    expect(client.connectionState).toBe('connected')

    await collectUntil(() => client.connectionState === 'disconnected')

    expect(droppedRef.deref()).toBeUndefined()
    expect(client.connectionState).toBe('disconnected')
  })
})
