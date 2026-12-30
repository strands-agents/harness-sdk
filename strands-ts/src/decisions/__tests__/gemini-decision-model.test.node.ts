import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ModelError } from '../../errors.js'

import { GeminiDecisionModel } from '../gemini-decision-model.js'

const sdk = { loads: 0, failLoad: false, create: vi.fn(), constructed: [] as unknown[] }

const BOOLEAN = { q: { question: 'ok?', choices: 'boolean' } } as const

// Registered per test so each test's first `import('@google/genai')` runs the factory again.
function mockGoogleGenAI(): void {
  vi.doMock('@google/genai', () => {
    sdk.loads++
    if (sdk.failLoad) throw new Error('Cannot find package @google/genai')
    return {
      GoogleGenAI: class {
        readonly decisions = { create: sdk.create }
        constructor(options: unknown) {
          sdk.constructed.push(options)
        }
      },
    }
  })
}

beforeEach(() => {
  mockGoogleGenAI()
  sdk.loads = 0
  sdk.failLoad = false
  sdk.constructed = []
  sdk.create = vi.fn(async () => ({ answers: { q: { type: 'noul', noul: 0.9, confidence: 0.9 } } }))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('GeminiDecisionModel', () => {
  describe('construction', () => {
    it('requires an API key when it builds the client', () => {
      vi.stubEnv('GEMINI_API_KEY', '')

      expect(() => new GeminiDecisionModel()).toThrow(
        new Error('GeminiDecisionModel requires an API key: pass apiKey or set GEMINI_API_KEY')
      )
    })

    it('refuses to build a client from an API key in a browser runtime', () => {
      vi.stubGlobal('window', {})

      expect(() => new GeminiDecisionModel({ apiKey: 'test-key' })).toThrow(
        new Error('GeminiDecisionModel cannot run in a browser because that would expose its API key')
      )
    })
  })

  describe('built client', () => {
    it('builds the client from GEMINI_API_KEY and clientConfig', async () => {
      vi.stubEnv('GEMINI_API_KEY', ' env-key ')
      const clientConfig = { httpOptions: { timeout: 1000 } }

      await new GeminiDecisionModel({ clientConfig }).ask('state', BOOLEAN)

      expect(sdk.constructed).toEqual([{ httpOptions: { timeout: 1000 }, apiKey: 'env-key' }])
    })

    it('prefers apiKey over GEMINI_API_KEY', async () => {
      vi.stubEnv('GEMINI_API_KEY', 'env-key')

      await new GeminiDecisionModel({ apiKey: 'option-key' }).ask('state', BOOLEAN)

      expect(sdk.constructed).toEqual([{ apiKey: 'option-key' }])
    })

    it('loads the SDK and builds the client once for concurrent first calls', async () => {
      const decision = new GeminiDecisionModel({ apiKey: 'test-key' })

      await Promise.all([decision.ask('state', BOOLEAN), decision.ask('state', BOOLEAN)])
      await decision.ask('state', BOOLEAN)

      expect(sdk.loads).toBe(1)
      expect(sdk.constructed).toHaveLength(1)
      expect(sdk.create).toHaveBeenCalledTimes(3)
    })

    it('keeps a failed SDK load cached with an install hint', async () => {
      sdk.failLoad = true
      const decision = new GeminiDecisionModel({ apiKey: 'test-key' })
      const expected = new Error(
        "GeminiDecisionModel requires the '@google/genai' package | install it with: npm install '@google/genai'"
      )

      await expect(decision.ask('state', BOOLEAN)).rejects.toThrow(expected)
      sdk.failLoad = false
      await expect(decision.ask('state', BOOLEAN)).rejects.toThrow(expected)

      expect(sdk.loads).toBe(1)
      expect(sdk.create).not.toHaveBeenCalled()
    })

    it('throws an already-aborted cancelSignal before loading the SDK', async () => {
      const reason = new Error('stopped')
      const decision = new GeminiDecisionModel({ apiKey: 'test-key' })

      const error = await decision
        .ask('state', BOOLEAN, { cancelSignal: AbortSignal.abort(reason) })
        .catch((caught: unknown) => caught)

      expect(error).toEqual(new ModelError('gemini decision request failed: stopped'))
      expect((error as Error).cause).toBe(reason)
      expect(sdk.loads).toBe(0)
    })
  })
})
