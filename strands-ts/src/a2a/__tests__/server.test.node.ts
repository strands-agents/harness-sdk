import { describe, expect, it, vi } from 'vitest'
import { A2AExpressServer, type A2AExpressServerConfig } from '../express-server.js'
import { A2AServer } from '../server.js'
import { Agent } from '../../agent/agent.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'
import { major } from '../__fixtures__/protocol.js'

// Mock express
vi.mock('express', () => {
  const mockRouter = {
    get: vi.fn(),
    post: vi.fn(),
    use: vi.fn(),
  }
  const mockApp = {
    use: vi.fn(),
    listen: vi.fn((_port: number, _host: string, cb: () => void) => {
      cb()
      return { on: vi.fn(), close: vi.fn(), address: () => ({ port: _port || 54321 }) }
    }),
  }
  const express = Object.assign(
    vi.fn(() => mockApp),
    {
      Router: vi.fn(() => mockRouter),
      json: vi.fn(() => 'json-middleware'),
    }
  )
  return { default: express }
})

// Mock A2A SDK express middleware
const mockAgentCardHandler = vi.fn(() => 'agent-card-handler')
const mockJsonRpcHandler = vi.fn(() => 'json-rpc-handler')

vi.mock('@a2a-js/sdk/server/express', () => ({
  agentCardHandler: (...args: Parameters<typeof mockAgentCardHandler>) => mockAgentCardHandler(...args),
  jsonRpcHandler: (...args: Parameters<typeof mockJsonRpcHandler>) => mockJsonRpcHandler(...args),
  UserBuilder: { noAuthentication: vi.fn() },
}))

function createTestConfig(overrides?: Partial<A2AExpressServerConfig>): A2AExpressServerConfig {
  const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
  return {
    agent: new Agent({ model, printer: false }),
    name: 'Test Agent',
    ...overrides,
  }
}

describe('A2AExpressServer', () => {
  describe('constructor', () => {
    it('builds agent card with default values', () => {
      const server = new A2AExpressServer(createTestConfig())

      const v1Interface = {
        url: 'http://127.0.0.1:9000',
        protocolBinding: 'JSONRPC',
        tenant: '',
        protocolVersion: '1.0',
      }
      expect(server.agentCard.supportedInterfaces).toStrictEqual(
        major === 'v1'
          ? [v1Interface, { ...v1Interface, protocolVersion: '0.3' }]
          : [{ ...v1Interface, protocolVersion: '0.3' }]
      )
      expect(server.agentCard).toMatchObject({
        name: 'Test Agent',
        description: '',
        version: '0.0.1',
        defaultInputModes: ['text/plain'],
        defaultOutputModes: ['text/plain'],
        skills: [],
        capabilities: { streaming: true, extensions: [] },
      })
    })

    it('uses custom config values', () => {
      const server = new A2AExpressServer(
        createTestConfig({
          description: 'A helpful agent',
          host: '0.0.0.0',
          port: 8080,
          version: '1.0.0',
          skills: [{ id: 'skill-1', name: 'Skill 1', description: 'A skill', tags: [] }],
        })
      )

      expect(server.agentCard.supportedInterfaces.map((entry) => entry.url)).toStrictEqual(
        major === 'v1' ? ['http://0.0.0.0:8080', 'http://0.0.0.0:8080'] : ['http://0.0.0.0:8080']
      )
      expect(server.agentCard).toMatchObject({
        name: 'Test Agent',
        description: 'A helpful agent',
        version: '1.0.0',
        skills: [{ id: 'skill-1', name: 'Skill 1', description: 'A skill', tags: [] }],
      })
    })

    it('uses httpUrl override when provided', () => {
      const server = new A2AExpressServer(createTestConfig({ httpUrl: 'https://my-agent.example.com' }))

      expect(server.agentCard.supportedInterfaces.map((entry) => entry.url)).toStrictEqual(
        major === 'v1'
          ? ['https://my-agent.example.com', 'https://my-agent.example.com']
          : ['https://my-agent.example.com']
      )
    })

    it('accepts custom taskStore', () => {
      const taskStore = { save: vi.fn(), load: vi.fn(), list: vi.fn() }
      const server = new A2AExpressServer(createTestConfig({ taskStore }))
      expect(server.agentCard).toBeDefined()
    })

    it('is an instance of A2AServer', () => {
      const server = new A2AExpressServer(createTestConfig())
      expect(server).toBeInstanceOf(A2AServer)
    })
  })

  describe('createMiddleware', () => {
    it('returns an express router with SDK middleware', async () => {
      const server = new A2AExpressServer(createTestConfig())
      const router = server.createMiddleware()

      expect(router).toBeDefined()
      expect(router.use).toHaveBeenCalledTimes(2)
      expect(router.use).toHaveBeenCalledWith('/.well-known/agent-card.json', 'agent-card-handler')
      expect(router.use).toHaveBeenCalledWith('/', 'json-rpc-handler')
      // The compat layer lets 0.3 peers use the same routes.
      expect(mockAgentCardHandler).toHaveBeenCalledWith({
        agentCardProvider: expect.any(Function),
        legacyCompat: { enabled: true },
      })
      expect(mockJsonRpcHandler).toHaveBeenCalledWith({
        requestHandler: expect.anything(),
        userBuilder: expect.anything(),
        legacyCompat: { enabled: true },
      })
    })

    describe('a 0.3 message/send without blocking', () => {
      const sent = (configuration: Record<string, unknown> | undefined, method = 'message/send') => ({
        method,
        params: { message: {}, ...(configuration !== undefined && { configuration }) },
      })

      /** Runs a body through the user builder the server gives the SDK, and returns the body afterwards. */
      async function throughUserBuilder(body: unknown, userBuilder?: A2AExpressServerConfig['userBuilder']) {
        mockJsonRpcHandler.mockClear()
        new A2AExpressServer(createTestConfig({ ...(userBuilder !== undefined && { userBuilder }) })).createMiddleware()
        const options = (mockJsonRpcHandler.mock.calls as unknown[][])[0]![0] as {
          userBuilder: (req: unknown) => Promise<unknown>
        }
        const user = await options.userBuilder({ body })
        return { body, user }
      }

      it.skipIf(major !== 'v1')('waits for the answer, as 0.3 servers did', async () => {
        const { body } = await throughUserBuilder(sent({ acceptedOutputModes: ['text/plain'] }))
        expect(body).toStrictEqual(sent({ acceptedOutputModes: ['text/plain'], blocking: true }))
      })

      it.each([
        ['an explicit blocking: false', sent({ blocking: false })],
        ['an explicit blocking: true', sent({ blocking: true })],
        ['no configuration', sent(undefined)],
        ['another method', sent({}, 'tasks/get')],
        ['a 1.0 method', sent({}, 'SendMessage')],
        ['a body that is not an object', 'not json'],
        ['a configuration that is not an object', { method: 'message/send', params: { configuration: 'x' } }],
      ])('leaves %s as it is', async (_name, input) => {
        const before: unknown = JSON.parse(JSON.stringify(input))
        const { body } = await throughUserBuilder(input)
        expect(body).toStrictEqual(before)
      })

      it('hands the request to the configured user builder', async () => {
        const configured = vi.fn(async () => ({ isAuthenticated: true, userName: 'ada' }))
        const { user } = await throughUserBuilder(sent({}), configured as never)
        expect(configured).toHaveBeenCalledTimes(1)
        expect(user).toStrictEqual({ isAuthenticated: true, userName: 'ada' })
      })
    })
  })
})
