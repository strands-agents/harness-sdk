import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type OpenAI from 'openai'
import type { OpenAIDecisionModel as OpenAIDecisionModelClass } from '../openai-decision-model.js'

const create = vi.fn()
const constructedOptions: unknown[] = []
let moduleLoads = 0

const RESPONSE = {
  model: 'gpt-6-luna',
  answers: [{ type: 'predicate', name: 'q', probability: 0.99 }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
}
const BOOLEAN = { q: { question: 'ok?', choices: 'boolean' } } as const

function mockOpenAI(): void {
  vi.doMock('openai', () => {
    moduleLoads += 1
    return {
      default: vi.fn(function (this: { decisions: unknown }, options: unknown) {
        constructedOptions.push(options)
        this.decisions = { create }
      }),
    }
  })
}

async function loadProvider(): Promise<typeof OpenAIDecisionModelClass> {
  return (await import('../openai-decision-model.js')).OpenAIDecisionModel
}

describe('OpenAIDecisionModel', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    constructedOptions.length = 0
    moduleLoads = 0
    create.mockResolvedValue(RESPONSE)
    mockOpenAI()
  })

  afterEach(() => {
    vi.doUnmock('openai')
  })

  describe('constructor', () => {
    it('builds the client from apiKey and clientConfig on the first ask', async () => {
      const OpenAIDecisionModel = await loadProvider()
      const decision = new OpenAIDecisionModel({ apiKey: ' test-key ', clientConfig: { baseURL: 'https://proxy' } })
      expect(moduleLoads).toBe(0)

      await decision.ask('state', BOOLEAN)

      expect(constructedOptions).toEqual([{ baseURL: 'https://proxy', apiKey: 'test-key' }])
    })

    it('reads OPENAI_API_KEY', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'openai-env-key')
      const OpenAIDecisionModel = await loadProvider()

      await new OpenAIDecisionModel().ask('state', BOOLEAN)

      expect(constructedOptions).toEqual([{ apiKey: 'openai-env-key' }])
    })

    it('requires an API key when no client is given', async () => {
      vi.stubEnv('OPENAI_API_KEY', '')
      const OpenAIDecisionModel = await loadProvider()

      expect(() => new OpenAIDecisionModel({ apiKey: ' ' })).toThrow(
        'OpenAIDecisionModel requires an API key: pass apiKey or set OPENAI_API_KEY'
      )
    })

    it('refuses to build a client in a browser', async () => {
      vi.stubGlobal('window', {})
      const OpenAIDecisionModel = await loadProvider()

      expect(() => new OpenAIDecisionModel({ apiKey: 'test-key' })).toThrow(
        'OpenAIDecisionModel cannot run in a browser because that would expose its API key'
      )
      vi.unstubAllGlobals()
    })
  })

  describe('lazy loading', () => {
    it('loads openai and builds the client once for concurrent first calls', async () => {
      const OpenAIDecisionModel = await loadProvider()
      const decision = new OpenAIDecisionModel({ apiKey: 'test-key' })

      await Promise.all([decision.ask('state', BOOLEAN), decision.ask('state', BOOLEAN)])
      await decision.ask('state', BOOLEAN)

      expect(moduleLoads).toBe(1)
      expect(constructedOptions).toHaveLength(1)
      expect(create).toHaveBeenCalledTimes(3)
    })

    it('does not load openai for an injected client', async () => {
      const OpenAIDecisionModel = await loadProvider()
      const client = { decisions: { create } } as unknown as OpenAI

      await new OpenAIDecisionModel({ client }).ask('state', BOOLEAN)

      expect(moduleLoads).toBe(0)
      expect(create).toHaveBeenCalledTimes(1)
    })

    it('keeps a failed load and rejects with install guidance', async () => {
      vi.doMock('openai', () => {
        moduleLoads += 1
        throw new Error("Cannot find package 'openai'")
      })
      const OpenAIDecisionModel = await loadProvider()
      const decision = new OpenAIDecisionModel({ apiKey: 'test-key' })

      const first = await decision.ask('state', BOOLEAN).catch((error: unknown) => error)
      const second = await decision.ask('state', BOOLEAN).catch((error: unknown) => error)

      expect(first).toBeInstanceOf(Error)
      expect((first as Error).message).toBe(
        "OpenAIDecisionModel requires the 'openai' package | install it with: npm install 'openai'"
      )
      expect((first as Error).cause).toBeInstanceOf(Error)
      expect(second).toBe(first)
      expect(moduleLoads).toBe(1)
    })

    it('throws an already-aborted signal before loading openai', async () => {
      const OpenAIDecisionModel = await loadProvider()
      const decision = new OpenAIDecisionModel({ apiKey: 'test-key' })
      const controller = new AbortController()
      controller.abort()

      const error = await decision
        .ask('state', BOOLEAN, { cancelSignal: controller.signal })
        .catch((caught: unknown) => caught)

      // The provider is re-imported per test, so its error classes are matched by name.
      expect((error as Error).name).toBe('ModelError')
      expect((error as Error).message).toBe(`openai decision request failed: ${controller.signal.reason.message}`)
      expect((error as Error).cause).toBe(controller.signal.reason)
      expect(moduleLoads).toBe(0)
      expect(create).not.toHaveBeenCalled()
    })
  })
})
