import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { describe, expect, it, vi } from 'vitest'

import { McpClient } from '../client.js'

// Exits on the version probe (so the client connects as to a legacy server) and on the first tool call.
const EXITING_STDIO_SERVER = `
import { createInterface } from 'node:readline'

const lines = createInterface({ input: process.stdin })
const send = (message) => {
  process.stdout.write(JSON.stringify(message) + '\\n')
}

lines.on('line', (line) => {
  const message = JSON.parse(line)
  if (message.method === 'server/discover' || message.method === 'tools/call') {
    process.exit(0)
  }
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'exiting-stdio-test-server', version: '1.0.0' },
      },
    })
  } else if (message.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: { tools: [{ name: 'exit', inputSchema: { type: 'object' } }] },
    })
  }
})
`

describe('McpClient autoReconnect', () => {
  it('does not restart a stdio server that exits', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--input-type=module', '--eval', EXITING_STDIO_SERVER],
      stderr: 'pipe',
    })
    const start = vi.spyOn(transport, 'start')
    const client = new McpClient({ transport, autoReconnect: true })

    try {
      const [tool] = await client.listTools()

      await expect(client.callTool(tool!, {})).rejects.toThrow('Connection closed')
      await expect(client.callTool(tool!, {})).rejects.toThrow('Not connected')

      expect(start).toHaveBeenCalledTimes(1)
      expect(transport.pid).toBeNull()
    } finally {
      await client.disconnect().catch(() => undefined)
    }
  })
})
