import { afterAll, describe, expect, it } from 'vitest'
import express from 'express'
import type { Server as HttpServer } from 'node:http'
import { A2AExpressServer } from '../express-server.js'
import { A2AAgent } from '../a2a-agent.js'
import { Agent } from '../../agent/agent.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'

// These tests go through the real `agentCardHandler` and client of `@a2a-js/sdk` 0.3, with nothing mocked.
// The card is adapted for 0.3 in the constructor and never again, so what a user sets on `agentCard` after
// the server is built (typically `url`, once `listen(0)` has given the real port) is what is served.
// The server does not validate those values; a client keeps its requests on the origin it fetched the card from.

const CARD_PATH = '/.well-known/agent-card.json'
/** The discard port: nothing listens here, so a request that reaches it fails at once. */
const GUESSED_URL = 'http://127.0.0.1:9'

type ServedCard = Record<string, unknown> & { url: string; supportedInterfaces: { url: string }[] }

const closers: (() => void)[] = []
afterAll(() => closers.forEach((close) => close()))

function newServer(overrides: { httpUrl?: string; name?: string; replies?: number } = {}): A2AExpressServer {
  const model = new MockMessageModel()
  for (let i = 0; i < (overrides.replies ?? 1); i++) model.addTurn({ type: 'textBlock', text: 'pong' })
  return new A2AExpressServer({
    agent: new Agent({ model, printer: false }),
    name: overrides.name ?? 'Card Agent',
    description: 'Original description',
    httpUrl: overrides.httpUrl ?? GUESSED_URL,
  })
}

/** Mounts the middleware as an app does, binds a dynamic loopback port, and returns the origin. */
async function listen(server: A2AExpressServer, prefix = ''): Promise<string> {
  const app = express()
  app.use(prefix, server.createMiddleware())
  const listener: HttpServer = app.listen(0, '127.0.0.1')
  closers.push(() => listener.close())
  await new Promise((resolve) => listener.once('listening', resolve))
  const address = listener.address()
  if (typeof address !== 'object' || address === null) throw new Error('no address')
  if (address.address !== '127.0.0.1') throw new Error(`listener is not loopback: ${address.address}`)
  return `http://127.0.0.1:${address.port}`
}

async function fetchCard(base: string): Promise<ServedCard> {
  const response = await globalThis.fetch(`${base}${CARD_PATH}`)
  return (await response.json()) as ServedCard
}

const card = (server: A2AExpressServer): Record<string, unknown> =>
  server.agentCard as unknown as Record<string, unknown>

describe('A2AExpressServer agent card on 0.3', () => {
  it('adapts the card in the constructor and serves it unchanged when nobody mutates it', async () => {
    const server = newServer()
    expect(server.agentCard.supportedInterfaces).toStrictEqual([
      expect.objectContaining({ url: GUESSED_URL, protocolVersion: '0.3' }),
    ])

    const served = await fetchCard(await listen(server))

    expect(served).toMatchObject({ url: GUESSED_URL, protocolVersion: '0.3.0', preferredTransport: 'JSONRPC' })
  })

  it('serves the url, name, description, skills, capabilities and interfaces set before the first request', async () => {
    const server = newServer()
    const origin = await listen(server)
    Object.assign(card(server), {
      url: `${origin}/a2a`,
      name: 'Renamed',
      description: 'Changed',
      skills: [{ id: 's1', name: 'Skill', description: 'd', tags: [] }],
      capabilities: { streaming: false },
      additionalInterfaces: [{ url: `${origin}/extra`, transport: 'JSONRPC' }],
      preferredTransport: 'HTTP+JSON',
      protocolVersion: '0.3.1',
    })

    const served = await fetchCard(origin)

    expect(served).toMatchObject({
      url: `${origin}/a2a`,
      name: 'Renamed',
      description: 'Changed',
      skills: [{ id: 's1' }],
      capabilities: { streaming: false },
      additionalInterfaces: [{ url: `${origin}/extra` }],
      preferredTransport: 'HTTP+JSON',
      protocolVersion: '0.3.1',
    })
  })

  it('keeps a mutation made after the card was first served, across repeated fetches', async () => {
    const server = newServer()
    const origin = await listen(server)
    expect((await fetchCard(origin)).url).toBe(GUESSED_URL)

    card(server)['url'] = `${origin}/later`
    card(server)['name'] = 'Later'

    for (let i = 0; i < 3; i++) {
      expect(await fetchCard(origin)).toMatchObject({ url: `${origin}/later`, name: 'Later' })
    }
  })

  it('serves a mutation made before any of several concurrent first requests', async () => {
    const server = newServer()
    const origin = await listen(server)
    card(server)['url'] = `${origin}/concurrent`

    const cards = await Promise.all(Array.from({ length: 10 }, () => fetchCard(origin)))

    expect(cards.map((served) => served.url)).toStrictEqual(Array(10).fill(`${origin}/concurrent`))
  })

  it('keeps each server instance its own card', async () => {
    const first = newServer({ name: 'First' })
    const second = newServer({ name: 'Second' })
    const firstOrigin = await listen(first)
    const secondOrigin = await listen(second)
    card(first)['url'] = firstOrigin
    card(second)['url'] = secondOrigin

    expect(await fetchCard(firstOrigin)).toMatchObject({ name: 'First', url: firstOrigin })
    expect(await fetchCard(secondOrigin)).toMatchObject({ name: 'Second', url: secondOrigin })
  })

  it('serves url and supportedInterfaces as the user left them, without making them agree', async () => {
    const server = newServer()
    const origin = await listen(server)
    card(server)['url'] = `${origin}/a`
    server.agentCard.supportedInterfaces[0]!.url = `${origin}/b`

    const served = await fetchCard(origin)

    // The user owns both fields; the server does not copy one into the other.
    expect(served.url).toBe(`${origin}/a`)
    expect(served.supportedInterfaces[0]!.url).toBe(`${origin}/b`)
  })

  it('serves an invalid or off-origin url as set, and a client stays on the origin it fetched the card from', async () => {
    const server = newServer({ replies: 2 })
    const origin = await listen(server)

    for (const url of ['not a url', 'https://public.example.com/a2a']) {
      card(server)['url'] = url
      expect((await fetchCard(origin)).url).toBe(url)
    }

    // The server serves what it is given; the client refuses a card with no interface on its own origin.
    await expect(new A2AAgent({ url: origin }).invoke('ping')).rejects.toThrow(/lists no interface on/)

    // A card that also lists an interface on the origin is used through that one.
    card(server)['additionalInterfaces'] = [{ url: origin, transport: 'JSONRPC' }]
    const result = await new A2AAgent({ url: origin }).invoke('ping')
    expect(result.toString()).toContain('pong')
  })

  it('reaches the real port after the card is patched, as the middleware pattern does', async () => {
    // The card advertises GUESSED_URL, a port nothing listens on, until the app patches it after `listen`.
    const server = newServer()
    const origin = await listen(server)
    // Only `url` is patched, as middleware users do; the interface list keeps the guess.
    card(server)['url'] = origin

    const served = await fetchCard(origin)
    const result = await new A2AAgent({ url: origin }).invoke('ping')

    expect(served.url).toBe(origin)
    expect(result.toString()).toContain('pong')
  })

  it('completes a message on a same-origin path the card was patched to, under a custom card path', async () => {
    const server = newServer()
    const origin = await listen(server, '/api')
    card(server)['url'] = `${origin}/api`

    const response = await globalThis.fetch(`${origin}/api${CARD_PATH}`)
    expect(((await response.json()) as ServedCard).url).toBe(`${origin}/api`)
    const result = await new A2AAgent({ url: origin, agentCardPath: `/api${CARD_PATH}` }).invoke('ping')

    expect(result.toString()).toContain('pong')
  })

  it('serves the bound address from serve() and keeps a url set after it', async () => {
    const abort = new AbortController()
    closers.push(() => abort.abort())
    const server = new A2AExpressServer({
      agent: new Agent({ model: new MockMessageModel(), printer: false }),
      name: 'Served',
      port: 0,
    })
    await server.serve({ signal: abort.signal })
    const bound = `http://127.0.0.1:${server.port}`

    expect((await fetchCard(bound)).url).toBe(bound)

    card(server)['url'] = 'https://public.example.com/a2a'
    expect((await fetchCard(bound)).url).toBe('https://public.example.com/a2a')
  })
})
