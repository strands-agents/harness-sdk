import { describe, expect, it, afterAll, beforeAll, afterEach } from 'vitest'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { ClientFactory } from '@a2a-js/sdk/client'
import type { Client } from '@a2a-js/sdk/client'
import { Agent } from '@strands-agents/sdk'
import { A2AAgent, A2AStreamUpdateEvent, A2AResultEvent } from '$/sdk/a2a/index.js'
import { textPart } from '$/sdk/a2a/adapters.js'
import { loadProtocol, protocol } from '$/sdk/a2a/compat.js'
import { A2AExpressServer } from '$/sdk/a2a/express-server.js'
import { TextBlock } from '$/sdk/types/messages.js'
import { collectGenerator } from '$/sdk/__fixtures__/model-test-helpers.js'
import { bedrock } from '../__fixtures__/model-providers.js'

// Runs on the installed `@a2a-js/sdk` major: the requests and events are built and read through the compat layer.
await loadProtocol()

describe.skipIf(bedrock.skip)('A2AExpressServer', () => {
  describe('serve', () => {
    let a2aServer: A2AExpressServer
    let abortController: AbortController

    beforeAll(async () => {
      const agent = new Agent({
        model: bedrock.createModel(),
        printer: false,
        systemPrompt: 'You are a helpful assistant. Always respond in a single short sentence.',
      })

      a2aServer = new A2AExpressServer({
        agent,
        name: 'Test A2A Agent',
        description: 'Integration test agent',
        port: 0,
      })

      abortController = new AbortController()
      await a2aServer.serve({ signal: abortController.signal })
    })

    afterAll(() => {
      abortController?.abort()
    })

    it('serves agent card at well-known endpoint', async () => {
      const factory = new ClientFactory()
      const client = await factory.createFromUrl(`http://127.0.0.1:${a2aServer.port}`)
      const card = await client.getAgentCard()

      expect(card.name).toBe('Test A2A Agent')
      expect(card.description).toBe('Integration test agent')
      expect(card.capabilities?.streaming).toBe(true)
    })

    it('processes an image sent as a file part', async () => {
      const imagePath = join(process.cwd(), 'test/integ/__resources__/yellow.png')
      const imageBytes = new Uint8Array(await readFile(imagePath))

      const factory = new ClientFactory()
      const rawClient = await factory.createFromUrl(`http://127.0.0.1:${a2aServer.port}`)

      const request = protocol().textRequest('') as { message: { parts: unknown[] } }
      request.message.parts = [
        protocol().filePart({ bytes: imageBytes, mimeType: 'image/png' }),
        textPart('What color is this image? Reply with just the color name.'),
      ]
      const result = await rawClient.sendMessage(request as Parameters<Client['sendMessage']>[0])

      // A blocking send returns the task itself; read it the way a stream carries it.
      const view = protocol().eventView(
        protocol().major === 'v1' ? { payload: { $case: 'task', value: result } } : result
      )
      expect(view.state).toBe('completed')
      const texts = view.text

      expect(texts.toLowerCase()).toContain('yellow')
    })
  })

  describe('createMiddleware', () => {
    const servers: Server[] = []

    afterEach(() => {
      for (const server of servers) {
        server.close()
      }
      servers.length = 0
    })

    /**
     * Starts an A2A server on an OS-assigned port and returns the URL.
     */
    async function startServer(agent: Agent): Promise<{ url: string }> {
      return new Promise((resolve, reject) => {
        const app = express()
        const server = app.listen(0, 'localhost', () => {
          const { port } = server.address() as AddressInfo
          servers.push(server)

          const url = `http://localhost:${port}`
          const a2aServer = new A2AExpressServer({
            agent,
            name: 'Test Agent',
            description: 'Agent for A2A integration tests',
            httpUrl: url,
          })
          app.use(a2aServer.createMiddleware())

          resolve({ url })
        })
        server.on('error', reject)
      })
    }

    it('invoke returns AgentResult with response text', async () => {
      const agent = new Agent({
        model: bedrock.createModel({ maxTokens: 256 }),
        printer: false,
        systemPrompt: 'Respond with exactly one word: "pong".',
      })

      const { url } = await startServer(agent)
      const remoteAgent = new A2AAgent({ url })

      const result = await remoteAgent.invoke('ping')

      expect(result.stopReason).toBe('endTurn')
      expect(result.lastMessage.role).toBe('assistant')
      expect(result.lastMessage.content).toHaveLength(1)
      expect(result.lastMessage.content[0]).toBeInstanceOf(TextBlock)
      expect((result.lastMessage.content[0] as TextBlock).text.toLowerCase()).toContain('pong')
    })

    it('stream yields A2AStreamUpdateEvents and A2AResultEvent', async () => {
      const agent = new Agent({
        model: bedrock.createModel({ maxTokens: 256 }),
        printer: false,
        systemPrompt: 'Respond with exactly one word: "pong".',
      })

      const { url } = await startServer(agent)
      const remoteAgent = new A2AAgent({ url })

      const { items, result } = await collectGenerator(remoteAgent.stream('ping'))

      const streamUpdates = items.filter((e) => e instanceof A2AStreamUpdateEvent)
      const resultEvents = items.filter((e) => e instanceof A2AResultEvent)

      expect(streamUpdates.length).toBeGreaterThan(0)
      expect(resultEvents).toHaveLength(1)

      for (const update of streamUpdates) {
        expect(['message', 'task', 'statusUpdate', 'artifactUpdate']).toContain(
          protocol().eventView((update as A2AStreamUpdateEvent).event).kind
        )
      }

      expect(result.stopReason).toBe('endTurn')
      expect(result.lastMessage.role).toBe('assistant')
      expect((result.lastMessage.content[0] as TextBlock).text.toLowerCase()).toContain('pong')
    })

    it('answers a 0.3 peer with a live model', async () => {
      const agent = new Agent({
        model: bedrock.createModel({ maxTokens: 256 }),
        printer: false,
        systemPrompt: 'Respond with exactly one word: "pong".',
      })
      const { url } = await startServer(agent)

      // No A2A-Version header and 0.3 method and part names: what an A2A 0.3 client sends.
      const response = await globalThis.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'message/send',
          params: {
            message: { kind: 'message', messageId: 'live-0-3', role: 'user', parts: [{ kind: 'text', text: 'ping' }] },
          },
        }),
      })
      const body = (await response.json()) as {
        result: { kind: string; status: { state: string }; artifacts: { parts: { text: string }[] }[] }
      }

      expect(body.result.kind).toBe('task')
      expect(body.result.status.state).toBe('completed')
      const text = body.result.artifacts.flatMap((artifact) => artifact.parts.map((part) => part.text)).join('')
      expect(text.toLowerCase()).toContain('pong')
    })
  })
})
