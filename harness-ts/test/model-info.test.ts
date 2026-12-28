import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { AnthropicModel } from '@strands-agents/sdk/models/anthropic'
import { lookupModel } from '../src/model-info.js'
import { EFFORT_LEVELS } from '../src/models.js'

describe('lookupModel', () => {
  it('reads a copy equal to the shared data', () => {
    const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf-8')
    expect(read('../src/model-info.json')).toBe(read('../../shared/model-info.json'))
  })

  it.each([
    'claude-opus-5-5',
    'global.anthropic.claude-opus-5-5',
    'us.anthropic.claude-opus-5-5-20260401-v1:0',
    'arn:aws:bedrock:us-west-2:123:inference-profile/global.anthropic.claude-opus-5-5',
  ])('resolves %s to its entry', (modelId) => {
    expect(lookupModel(modelId)).toEqual(lookupModel('claude-opus-5-5'))
    expect(lookupModel(modelId).limits?.maxOutputTokens).toBe(128_000)
    expect(lookupModel(modelId).capabilities?.defaultEffort).toBe('medium')
  })

  it.each(['gpt-5.4-2026-03-05', 'openai.gpt-5.4-2026-03-05'])(
    'resolves the dated snapshot %s to its model',
    (modelId) => {
      expect(lookupModel(modelId)).toEqual(lookupModel('gpt-5.4'))
      expect(lookupModel(modelId).capabilities?.defaultEffort).toBe('medium')
    }
  )

  it('has an empty entry for an unknown model', () => {
    expect(lookupModel('unknown-model')).toEqual({})
    expect(lookupModel('toString')).toEqual({})
  })

  it('gives every default effort as an effort level', () => {
    type Entries = Record<string, { capabilities?: { defaultEffort?: string } }>
    const data = JSON.parse(readFileSync(new URL('../../shared/model-info.json', import.meta.url), 'utf-8')) as {
      families: Entries
      models: Entries
    }
    for (const [id, entry] of Object.entries({ ...data.families, ...data.models })) {
      const level = entry.capabilities?.defaultEffort
      if (level !== undefined) expect(EFFORT_LEVELS.slice(2), id).toContain(level)
    }
  })

  it.each([
    'claude-opus-5-5',
    'us.anthropic.claude-opus-5-5-20260401-v1:0',
    'arn:aws:bedrock:us-west-2:123:inference-profile/global.anthropic.claude-haiku-4-5-20251001-v1:0',
    'claude-haiku-4-5@20251001',
    'gpt-5.4-2026-03-05',
    'anthropic.claude-3-5-haiku-20241022-v2:0',
    'openai.gpt-6.1-sol',
    'global.openai.gpt-6-astra',
    'amazon.nova-pro-v1:0',
    'gemini-3.5-flash',
    'unknown-model',
  ])('matches %s to the same entry as the SDK', (modelId) => {
    const sdk = new AnthropicModel({ modelId, apiKey: 'test' }).modelInfo
    expect(lookupModel(modelId).limits?.maxOutputTokens).toBe(sdk.limits?.maxOutputTokens)
    expect(lookupModel(modelId).limits?.contextWindow).toBe(sdk.limits?.contextWindow)
  })
})

describe('lookupModel with families', () => {
  it.each(['claude-opus-5-7', 'us.anthropic.claude-sonnet-5-7-v1:0'])(
    'gives the unlisted %s its family limits',
    (modelId) => {
      expect(lookupModel(modelId).limits).toStrictEqual({ contextWindow: 1_000_000, maxOutputTokens: 128_000 })
    }
  )

  it.each(['gpt-6.4-astra', 'us.openai.gpt-6.9-sol-v1:0'])('gives the unlisted %s its family facts', (modelId) => {
    expect(lookupModel(modelId)).toStrictEqual({
      limits: { contextWindow: 1_000_000 },
      capabilities: { promptCaching: 'cachePoints', systemPromptPlacement: 'message', defaultEffort: 'low' },
    })
  })

  it('lets entries override the family', () => {
    expect(lookupModel('gpt-6-luna').capabilities?.defaultEffort).toBe('medium')
    expect(lookupModel('openai.gpt-6.1-sol').limits).toStrictEqual({ contextWindow: 1_000_000 })
  })

  it.each(['gpt-5.9', 'my-gpt-6.4'])('leaves %s, which no family fully matches, unknown', (modelId) => {
    expect(lookupModel(modelId)).toStrictEqual({})
  })

  it('lets a pattern with more literal characters win', async () => {
    vi.resetModules()
    vi.doMock('../src/model-info.json', () => ({
      default: {
        // Listed narrow first, so the result shows the lookup orders them.
        families: {
          'gpt-7.1*': { capabilities: { defaultEffort: 'low' } },
          'gpt-*': { capabilities: { defaultEffort: 'high' }, limits: { maxOutputTokens: 3 } },
        },
        models: {},
      },
    }))
    try {
      const { lookupModel: lookup } = await import('../src/model-info.js')
      expect(lookup('gpt-7.1-x')).toStrictEqual({
        capabilities: { defaultEffort: 'low' },
        limits: { maxOutputTokens: 3 },
      })
      expect(lookup('gpt-7.2-x').capabilities?.defaultEffort).toBe('high')
    } finally {
      vi.doUnmock('../src/model-info.json')
      vi.resetModules()
    }
  })
  it('changes no listed model beyond what it is known to inherit', () => {
    // What each listed model inherits from a family or a shorter id's entry; any other change fails.
    const inherited: Record<string, unknown> = {
      ...Object.fromEntries(
        [
          'gpt-6-astra',
          'gpt-6.1-sol',
          'openai.gpt-6.1-sol',
          'gpt-6.1-terra',
          'openai.gpt-6.1-terra',
          'gpt-6-sol',
          'gpt-6-luna',
          'gpt-6-cyber',
        ].map((modelId) => [`${modelId} systemPromptPlacement`, 'message'])
      ),
      'openai.gpt-6.1-terra promptCaching': 'cachePoints',
      'gpt-6-cyber promptCaching': 'cachePoints',
      'openai.gpt-6.1-sol deferredToolLoading': 'native',
      'openai.gpt-6.1-terra deferredToolLoading': 'native',
      'gpt-6-cyber defaultEffort': 'low',
    }
    type Entry = { limits?: Record<string, unknown>; capabilities?: Record<string, unknown> }
    const data = JSON.parse(readFileSync(new URL('../../shared/model-info.json', import.meta.url), 'utf-8')) as {
      models: Record<string, Entry>
    }
    const flatten = (entry: Entry): Record<string, unknown> => ({ ...entry.limits, ...entry.capabilities })
    const changed: Record<string, unknown> = {}
    for (const [modelId, entry] of Object.entries(data.models)) {
      const own = flatten(entry)
      const resolved = flatten(lookupModel(modelId) as Entry)
      for (const [key, value] of Object.entries(resolved)) {
        if (JSON.stringify(own[key]) !== JSON.stringify(value)) changed[`${modelId} ${key}`] = value
      }
      expect(Object.keys(resolved), modelId).toEqual(expect.arrayContaining(Object.keys(own)))
    }
    expect(changed).toStrictEqual(inherited)
  })
})
