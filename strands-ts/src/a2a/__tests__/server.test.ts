import { describe, expect, it, vi } from 'vitest'
import { A2AServer } from '../server.js'
import { Agent } from '../../agent/agent.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'
import { major } from '../__fixtures__/protocol.js'

describe('A2AServer', () => {
  describe('constructor', () => {
    it('builds agent card with provided values', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const server = new A2AServer({
        agent: new Agent({ model, printer: false }),
        name: 'Base Agent',
        description: 'A base agent',
        httpUrl: 'http://example.com',
        version: '2.0.0',
      })

      const v1Interface = { url: 'http://example.com', protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '1.0' }
      const v03Interface = { ...v1Interface, protocolVersion: '0.3' }
      expect(server.agentCard).toStrictEqual({
        name: 'Base Agent',
        description: 'A base agent',
        version: '2.0.0',
        // The JSON-RPC endpoint is advertised for 1.0 and again for 0.3 peers. With 0.3 installed the card
        // keeps the 0.3 entry and carries the top-level fields a 0.3 client reads, from construction.
        ...(major === 'v1'
          ? { supportedInterfaces: [v1Interface, v03Interface] }
          : {
              supportedInterfaces: [v03Interface],
              url: 'http://example.com',
              protocolVersion: '0.3.0',
              preferredTransport: 'JSONRPC',
            }),
        provider: undefined,
        defaultInputModes: ['text/plain'],
        defaultOutputModes: ['text/plain'],
        skills: [],
        capabilities: { streaming: true, extensions: [] },
        securitySchemes: {},
        securityRequirements: [],
        signatures: [],
      })
    })

    it('uses default values when optional config is omitted', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const server = new A2AServer({
        agent: new Agent({ model, printer: false }),
        name: 'Minimal Agent',
      })

      expect(server.agentCard.description).toBe('')
      expect(server.agentCard.version).toBe('0.0.1')
      expect(server.agentCard.supportedInterfaces.map((entry) => entry.url)).toStrictEqual(
        major === 'v1' ? ['', ''] : ['']
      )
      expect(server.agentCard.skills).toStrictEqual([])
    })

    it('accepts custom taskStore', () => {
      const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'Hello' })
      const taskStore = { save: vi.fn(), load: vi.fn(), list: vi.fn() }
      const server = new A2AServer({
        agent: new Agent({ model, printer: false }),
        name: 'Agent',
        taskStore,
      })
      expect(server.agentCard).toBeDefined()
    })

    it('fills the fields of a skill that the caller leaves out', () => {
      const server = new A2AServer({
        agent: new Agent({ model: new MockMessageModel(), printer: false }),
        name: 'Skilled Agent',
        skills: [{ id: 'skill-1', name: 'Skill 1', description: 'A skill', tags: ['demo'] }],
      })

      expect(server.agentCard.skills).toStrictEqual([
        {
          id: 'skill-1',
          name: 'Skill 1',
          description: 'A skill',
          tags: ['demo'],
          examples: [],
          inputModes: [],
          outputModes: [],
          securityRequirements: [],
        },
      ])
    })

    it('builds an agent card from a factory-built representative agent', () => {
      const built: string[] = []
      const server = new A2AServer({
        agentFactory: (contextId) => {
          built.push(contextId)
          return new Agent({ model: new MockMessageModel(), printer: false })
        },
        name: 'Factory Agent',
      })

      // Factory invoked once at construction (placeholder context) for card metadata.
      expect(built).toHaveLength(1)
      expect(server.agentCard.name).toBe('Factory Agent')
    })

    it('throws when neither agent nor agentFactory is provided', () => {
      expect(() => new A2AServer({ name: 'No Agent' })).toThrow("Provide exactly one of 'agent' or 'agentFactory'.")
    })

    it('throws when both agent and agentFactory are provided', () => {
      const agent = new Agent({ model: new MockMessageModel(), printer: false })
      expect(() => new A2AServer({ agent, agentFactory: () => agent, name: 'Both' })).toThrow(
        "Provide exactly one of 'agent' or 'agentFactory'."
      )
    })
  })
})
