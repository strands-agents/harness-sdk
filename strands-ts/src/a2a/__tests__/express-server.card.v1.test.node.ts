import { afterAll, describe, expect, it } from 'vitest'
import express from 'express'
import { A2AExpressServer } from '../express-server.js'
import { A2AAgent } from '../a2a-agent.js'
import { Agent } from '../../agent/agent.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'

// Control for the 0.3 card tests: the same middleware pattern on `@a2a-js/sdk` 1.x, whose card is not
// adapted at all. The user patches `supportedInterfaces`, and a 0.3 client reads the card the SDK derives.

const CARD_PATH = '/.well-known/agent-card.json'
const GUESSED_URL = 'http://127.0.0.1:9'

const closers: (() => void)[] = []
afterAll(() => closers.forEach((close) => close()))

describe('A2AExpressServer agent card on 1.x', () => {
  it('reaches the real port after supportedInterfaces is patched post-listen', async () => {
    const server = new A2AExpressServer({
      agent: new Agent({ model: new MockMessageModel().addTurn({ type: 'textBlock', text: 'pong' }), printer: false }),
      name: 'Card Agent',
      httpUrl: GUESSED_URL,
    })
    const app = express()
    app.use(server.createMiddleware())
    const listener = app.listen(0, '127.0.0.1')
    closers.push(() => listener.close())
    await new Promise((resolve) => listener.once('listening', resolve))
    const address = listener.address()
    if (typeof address !== 'object' || address === null || address.address !== '127.0.0.1')
      throw new Error('not loopback')
    const origin = `http://127.0.0.1:${address.port}`
    server.agentCard.supportedInterfaces.forEach((entry) => (entry.url = origin))

    const served = (await (await globalThis.fetch(`${origin}${CARD_PATH}`)).json()) as { url?: string }
    const result = await new A2AAgent({ url: origin }).invoke('ping')

    expect(served.url).toBe(origin)
    expect(result.toString()).toContain('pong')
  })

  it('does not add 0.3 top-level fields to the card object', () => {
    const server = new A2AExpressServer({
      agent: new Agent({ model: new MockMessageModel(), printer: false }),
      name: 'Card Agent',
    })

    expect('url' in server.agentCard).toBe(false)
    expect(server.agentCard.supportedInterfaces).toHaveLength(2)
  })
})
