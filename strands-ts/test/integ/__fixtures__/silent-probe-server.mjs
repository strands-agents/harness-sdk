// A legacy MCP stdio server that ignores any request it does not know, including the
// `server/discover` version probe, like FastMCP servers on mcp < 1.9.4. Answering the
// probe would bypass the legacy fallback this fixture exists to exercise.
import { createInterface } from 'node:readline'
import process from 'node:process'

const send = (message) => process.stdout.write(JSON.stringify(message) + '\n')

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'silent-probe', version: '1.0.0' },
      },
    })
  } else if (message.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { tools: [] } })
  }
})
