/**
 * MCP Reconnection Integration Tests
 *
 * Exercises McpClient recovery against a real streamable HTTP server: a failed connect
 * under continueOnError recovers with connect(true) once the server is up, and a client
 * can connect again after disconnect. Guards against #4095.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { McpClient } from '@strands-agents/sdk'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { startHTTPServer, type HttpServerInfo } from '../__fixtures__/test-mcp-server.js'
import { startTaskHTTPServer } from '../__fixtures__/test-mcp-sep2663-server.js'

/** Reserves a free TCP port by binding to port 0 and releasing it. */
async function reserveFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, () => {
      const port = (probe.address() as AddressInfo).port
      probe.close(() => resolve(port))
    })
  })
}

describe('MCP Reconnection Integration Tests', () => {
  let httpServerInfo: HttpServerInfo | undefined

  afterEach(async () => {
    if (httpServerInfo) {
      await httpServerInfo.close()
      httpServerInfo = undefined
    }
  })

  it('recovers with connect(true) once the server becomes available', async () => {
    const port = await reserveFreePort()
    const client = new McpClient({
      applicationName: 'test-mcp-reconnect',
      url: `http://localhost:${port}/mcp`,
      continueOnError: true,
    })

    const toolsWhileDown = await client.listTools()
    expect(toolsWhileDown).toEqual([])
    expect(client.connectionState).toBe('failed')

    httpServerInfo = await startHTTPServer(port)
    await client.connect(true)
    expect(client.connectionState).toBe('connected')

    const tools = await client.listTools()
    const echoTool = tools.find((tool) => tool.name === 'echo')
    expect(echoTool).toBeDefined()

    const result = await client.callTool(echoTool!, { message: 'back online' })
    expect(JSON.stringify(result)).toContain('back online')

    await client.disconnect()
  }, 30000)

  it('autoReconnect backs off until a stopped server is back and resends the call', async () => {
    const port = await reserveFreePort()
    httpServerInfo = await startHTTPServer(port)
    const client = new McpClient({
      applicationName: 'test-mcp-auto-reconnect',
      url: `http://localhost:${port}/mcp`,
      autoReconnect: true,
    })
    const echoTool = (await client.listTools()).find((tool) => tool.name === 'echo')!

    await httpServerInfo.close()
    httpServerInfo = undefined
    const restarted = new Promise<void>((resolve) => {
      setTimeout(() => {
        void startHTTPServer(port).then((info) => {
          httpServerInfo = info
          resolve()
        })
      }, 700)
    })

    const result = await client.callTool(echoTool, { message: 'after restart' })
    await restarted
    expect(JSON.stringify(result)).toContain('after restart')

    await client.disconnect()
  })

  it('connects again after disconnect', async () => {
    httpServerInfo = await startHTTPServer()
    const client = new McpClient({
      applicationName: 'test-mcp-reconnect',
      url: httpServerInfo.url,
    })

    const firstTools = await client.listTools()
    expect(firstTools.length).toBeGreaterThan(0)
    await client.disconnect()

    const secondTools = await client.listTools()
    expect(secondTools.map((tool) => tool.name)).toEqual(firstTools.map((tool) => tool.name))

    await client.disconnect()
  }, 30000)

  it('runs SEP-2663 tasks again after disconnect and reconnect', async () => {
    const taskServerInfo = await startTaskHTTPServer()
    const taskClient = new McpClient({ applicationName: 'ReconnectTasks', url: taskServerInfo.url, tasksConfig: {} })
    try {
      const tools = await taskClient.listTools()
      const instant = tools.find((candidate) => candidate.name === 'instant_task')
      const first = await taskClient.callTool(instant!, { value: 'before reconnect' })
      expect(JSON.stringify(first)).toContain('before reconnect')

      await taskClient.disconnect()

      const reconnectedTools = await taskClient.listTools()
      const reconnectedInstant = reconnectedTools.find((candidate) => candidate.name === 'instant_task')
      const second = await taskClient.callTool(reconnectedInstant!, { value: 'after reconnect' })
      expect(JSON.stringify(second)).toContain('after reconnect')
    } finally {
      await taskClient.disconnect().catch(() => undefined)
      await taskServerInfo.close()
    }
  })
})
