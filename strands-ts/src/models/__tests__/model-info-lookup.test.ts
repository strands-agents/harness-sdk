import { describe, it, expect, vi } from 'vitest'
import {
  DEFAULT_CONTEXT_WINDOW_LIMIT,
  lookupChatCompletionsTools,
  lookupModelInfo,
  lookupSystemPromptPlacement,
  getContextWindowLimit,
  lookupModel,
} from '../model-info.js'
import modelInfoData from '../model-info.json' with { type: 'json' }
import { isNode } from '../../__fixtures__/environment.js'

// Bedrock Converse's image and document types, the widest documented route for Claude and Nova.
const CLAUDE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'text/csv',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/html',
  'text/plain',
  'text/markdown',
]
const NOVA_VIDEO_MIME_TYPES = [
  'video/x-flv',
  'video/x-matroska',
  'video/quicktime',
  'video/mpeg',
  'video/mp4',
  'video/3gpp',
  'video/webm',
  'video/x-ms-wmv',
]

describe('shared model info data', () => {
  it('resolves every spelling of a model to its one entry', () => {
    const entry = lookupModel('claude-opus-5-5')
    expect(entry?.limits?.contextWindow).toBe(1_000_000)
    expect(lookupModel('anthropic.claude-opus-5-5')).toEqual(entry)
    expect(lookupModel('us.anthropic.claude-opus-5-5')).toEqual(entry)
    expect(lookupModel('arn:aws:bedrock:us-west-2:123:inference-profile/global.anthropic.claude-opus-5-5')).toEqual(
      entry
    )
  })

  it('resolves a dated snapshot to the undated model', () => {
    expect(lookupModel('anthropic.claude-opus-5-5-20260401-v1:0')).toEqual(lookupModel('claude-opus-5-5'))
    expect(lookupModel('claude-haiku-4-5@20251001')).toEqual(lookupModel('claude-haiku-4-5'))
    expect(lookupModel('claude-3-5-haiku-20241022')?.limits?.contextWindow).toBe(200_000)
    expect(lookupModel('gpt-5.4-2026-03-05')).toEqual(lookupModel('gpt-5.4'))
    expect(lookupModel('gpt-4o-mini-2024-07-18')).toEqual(lookupModel('gpt-4o-mini'))
  })

  // Regression test for https://github.com/strands-agents/harness-sdk/issues/6347.
  it('drops a leading provider segment', () => {
    expect(lookupModel('openai/gpt-5.6')).toEqual(lookupModel('gpt-5.6'))
    expect(lookupModel('openai/gpt-5.6-2026-04-23')).toEqual(lookupModel('gpt-5.6'))
    expect(lookupModel('anthropic/claude-3-7-sonnet-20250219')).toEqual(lookupModel('claude-3-7-sonnet-20250219'))
    expect(lookupModel('openrouter/openai/gpt-4o')).toEqual(lookupModel('gpt-4o'))
    expect(lookupModel('bedrock/openai.gpt-6.1-sol')).toEqual(lookupModel('openai.gpt-6.1-sol'))
  })

  it('does not read inherited object keys', () => {
    expect(lookupModel('toString')).toBeUndefined()
    expect(lookupModel('x.constructor')).toBeUndefined()
  })

  it('ignores a trailing Bedrock version suffix', () => {
    expect(lookupModel('anthropic.claude-3-5-haiku-20241022-v1:0')).toEqual(lookupModel('claude-3-5-haiku-20241022'))
    expect(lookupModel('us.anthropic.claude-3-5-sonnet-20241022-v2:0')?.limits?.contextWindow).toBe(200_000)
  })

  it('keeps the typed fields and skips the rest', () => {
    // The data entry also carries defaultEffort, which the SDK does not type.
    expect(lookupModelInfo('claude-opus-5-5')).toStrictEqual({
      capabilities: {
        promptCaching: 'cachePoints',
        forcedToolChoice: false,
        nativeStructuredOutput: true,
        serverSideSummary: true,
        temporaryMessages: true,
        deferredToolLoading: 'native',
        acceptedMimeTypes: CLAUDE_MIME_TYPES,
      },
      limits: { contextWindow: 1_000_000, maxOutputTokens: 128_000 },
    })
  })

  it('returns undefined for unknown ids', () => {
    expect(lookupModel('unknown-model')).toBeUndefined()
    expect(lookupModel('')).toBeUndefined()
  })

  it('returns the entry facts and nothing for unknown ids', () => {
    expect(lookupModelInfo('eu.anthropic.claude-sonnet-4-6')).toEqual({
      capabilities: {
        promptCaching: 'cachePoints',
        deferredToolLoading: 'native',
        acceptedMimeTypes: CLAUDE_MIME_TYPES,
      },
      limits: { contextWindow: 1_000_000, maxOutputTokens: 128_000 },
    })
    for (const modelId of [
      'anthropic.claude-opus-5-5',
      'global.anthropic.claude-fable-5-2',
      'claude-mythos-5-2',
      'global.anthropic.claude-opus-5-6',
      'global.anthropic.claude-sonnet-5-6',
    ]) {
      expect(lookupModelInfo(modelId)).toEqual({
        capabilities: {
          promptCaching: 'cachePoints',
          forcedToolChoice: false,
          nativeStructuredOutput: true,
          serverSideSummary: true,
          temporaryMessages: true,
          deferredToolLoading: 'native',
          acceptedMimeTypes: CLAUDE_MIME_TYPES,
        },
        limits: { contextWindow: 1_000_000, maxOutputTokens: 128_000 },
      })
    }
    expect(lookupModelInfo('amazon.nova-pro-v1:0')).toEqual({
      capabilities: {
        forcedToolChoice: true,
        nativeStructuredOutput: false,
        deferredToolLoading: 'unsupported',
        acceptedMimeTypes: [...CLAUDE_MIME_TYPES, ...NOVA_VIDEO_MIME_TYPES],
      },
      limits: { contextWindow: 300_000 },
    })
    expect(lookupModelInfo('claude-future-9')).toEqual({})
    expect(lookupModelInfo('')).toEqual({})
  })

  it('gives gemini-4-carbon the same MIME types as gemini-4-argon', () => {
    const carbon = lookupModelInfo('gemini-4-carbon').capabilities?.acceptedMimeTypes
    expect(carbon).toBeDefined()
    expect(carbon).toEqual(lookupModelInfo('gemini-4-argon').capabilities?.acceptedMimeTypes)
  })

  it.each([
    ['gpt-6-sol', 'reasoningOff'],
    ['us.openai.gpt-6-luna', 'reasoningOff'],
    ['gpt-6-astra', 'unsupported'],
    ['openai.gpt-6.1-sol', 'unsupported'],
    ['openai.gpt-6.2-sol', 'unsupported'],
    ['gpt-5.4', undefined],
    ['unknown-model', undefined],
  ])('reads the chatCompletionsTools fact for %s from the entry the id resolves to', (modelId, support) => {
    expect(lookupChatCompletionsTools(modelId)).toBe(support)
  })

  it.each([
    ['gpt-6.2-sol', 'message'],
    ['openai.gpt-6.2-astra', 'message'],
    ['gpt-6.1-sol', 'message'],
    ['gpt-5.4', undefined],
    ['unknown-model', undefined],
  ])('reads the systemPromptPlacement fact for %s from the entry the id resolves to', (modelId, placement) => {
    expect(lookupSystemPromptPlacement(modelId)).toBe(placement)
  })

  it('keeps getContextWindowLimit working for ids the Python table already knew', () => {
    expect(getContextWindowLimit('mistral-large-latest')).toBe(1_048_576)
    expect(getContextWindowLimit('o3')).toBe(200_000)
  })

  it('exposes the context window default from the data', () => {
    expect(DEFAULT_CONTEXT_WINDOW_LIMIT).toBe(200_000)
  })

  it('has only the fields ModelInfo defines, with the right types, in every entry', () => {
    const data = modelInfoData as Record<string, unknown>
    expect(Object.keys(data).sort()).toEqual(['$comment', 'defaults', 'families', 'models'])
    expect(data.defaults).toEqual({ limits: { contextWindow: expect.any(Number) } })
    const families = data.families as Record<string, Record<string, Record<string, unknown>>>
    for (const pattern of Object.keys(families)) expect(pattern, pattern).toMatch(/^(?=.*\*)[a-z0-9*][a-z0-9.:@*-]*$/)

    const entries = { ...families, ...(data.models as Record<string, Record<string, Record<string, unknown>>>) }
    for (const [id, entry] of Object.entries(entries)) {
      if (!Object.hasOwn(families, id)) expect(id, id).toMatch(/^[a-z0-9][a-z0-9.:@-]*$/)
      expect(
        Object.keys(entry).every((key) => ['limits', 'capabilities'].includes(key)),
        id
      ).toBe(true)
      for (const [key, value] of Object.entries(entry.limits ?? {})) {
        expect(['contextWindow', 'maxOutputTokens'], `${id}.limits.${key}`).toContain(key)
        expect(Number.isInteger(value) && (value as number) > 0, `${id}.limits.${key}`).toBe(true)
      }
      for (const [key, value] of Object.entries(entry.capabilities ?? {})) {
        if (key === 'promptCaching') expect(['unsupported', 'auto', 'cachePoints'], `${id}.${key}`).toContain(value)
        else if (key === 'deferredToolLoading') expect(['unsupported', 'native'], `${id}.${key}`).toContain(value)
        else if (key === 'acceptedMimeTypes') {
          expect(Array.isArray(value) && new Set(value).size === value.length, `${id}.${key}`).toBe(true)
          for (const type of value as string[])
            expect(type, `${id}.${key}`).toMatch(/^(image|video|audio|application|text)\/([a-z0-9.+-]+|\*)$/)
        } else if (
          ['forcedToolChoice', 'nativeStructuredOutput', 'serverSideSummary', 'temporaryMessages'].includes(key)
        )
          expect(typeof value, `${id}.${key}`).toBe('boolean')
        // Read by the OpenAI Chat Completions provider, not part of ModelCapabilities.
        else if (key === 'chatCompletionsTools')
          expect(['reasoningOff', 'unsupported'], `${id}.${key}`).toContain(value)
        // Read by the OpenAI Responses provider, not part of ModelCapabilities.
        else if (key === 'systemPromptPlacement') expect(value, `${id}.${key}`).toBe('message')
        // A record that the model cannot call tools, not part of ModelCapabilities.
        else if (key === 'toolUse') expect(value, `${id}.${key}`).toBe(false)
        // Read by another consumer (the harness), not typed by the SDK.
        else if (key === 'defaultEffort')
          expect(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], `${id}.${key}`).toContain(value)
        else throw new Error(`${id}.capabilities.${key} is not a known model info field`)
      }
    }
  })
})

const GPT_6_FAMILY = { capabilities: { promptCaching: 'cachePoints' }, limits: { contextWindow: 1_000_000 } }

describe('model info families', () => {
  it.each([
    ['claude-opus-5-7', { contextWindow: 1_000_000, maxOutputTokens: 128_000 }, 'cachePoints', 'native'],
    [
      'us.anthropic.claude-sonnet-5-7-v1:0',
      { contextWindow: 1_000_000, maxOutputTokens: 128_000 },
      'cachePoints',
      'native',
    ],
    ['claude-haiku-5-6', { contextWindow: 1_000_000, maxOutputTokens: 128_000 }, 'cachePoints', 'native'],
    ['claude-fable-5-3', { contextWindow: 1_000_000, maxOutputTokens: 128_000 }, 'cachePoints', 'native'],
    ['claude-mythos-5-3', { contextWindow: 1_000_000, maxOutputTokens: 128_000 }, 'cachePoints', 'native'],
    ['gemini-3.9-flash', { contextWindow: 1_048_576 }, undefined, undefined],
    ['gemini-4-xenon', { contextWindow: 1_048_576 }, undefined, undefined],
    ['xai.grok-4.8', { contextWindow: 500_000 }, undefined, 'unsupported'],
    ['us.amazon.nova-2-max-v1:0', { contextWindow: 1_000_000 }, undefined, 'unsupported'],
  ] as const)(
    'gives the unlisted %s its family limits, caching and tool deferral',
    (modelId, limits, caching, deferral) => {
      const info = lookupModel(modelId)
      expect(info?.limits).toStrictEqual(limits)
      expect(info?.capabilities?.promptCaching).toBe(caching)
      expect(info?.capabilities?.deferredToolLoading).toBe(deferral)
    }
  )

  it.each(['gpt-6.4-astra', 'us.openai.gpt-6.9-sol-v1:0', 'openai/gpt-6.4-luna-2027-01-01'])(
    'gives the unlisted %s its family facts',
    (modelId) => {
      expect(lookupModel(modelId)).toStrictEqual(GPT_6_FAMILY)
      expect(lookupSystemPromptPlacement(modelId)).toBe('message')
      expect(lookupChatCompletionsTools(modelId)).toBeUndefined()
    }
  )

  it('lets entries override the family and the shorter id', () => {
    const sol = lookupModelInfo('openai.gpt-6.1-sol')
    expect(sol.limits?.contextWindow).toBe(1_000_000)
    expect(sol.capabilities?.acceptedMimeTypes).toStrictEqual(['image/*', 'application/*', 'text/*'])
    expect(lookupChatCompletionsTools('gpt-6-luna')).toBe('reasoningOff')
  })

  it.each([
    'gpt-5.9',
    'my-gpt-6.4',
    'unknown-model',
    'gemini-2.6-flash',
    'amazon.nova-3-lite-v1:0',
    'claude-opus-4-9',
    'xai.grok-5',
  ])('leaves %s, which no family fully matches, unknown', (modelId) => {
    expect(lookupModel(modelId)).toBeUndefined()
  })

  // Browser mode does not apply vi.doMock to the JSON import.
  it.runIf(isNode)('lets a pattern with more literal characters win', async () => {
    vi.resetModules()
    vi.doMock('../model-info.json', () => ({
      default: {
        defaults: { limits: { contextWindow: 200_000 } },
        // Listed narrow first, so the result shows the lookup orders them.
        families: {
          'gpt-7.1*': { limits: { contextWindow: 1 } },
          'gpt-*': { limits: { contextWindow: 2, maxOutputTokens: 3 } },
        },
        models: {},
      },
    }))
    try {
      const { lookupModel: lookup } = await import('../model-info.js')
      expect(lookup('gpt-7.1-x')).toStrictEqual({ limits: { contextWindow: 1, maxOutputTokens: 3 } })
      expect(lookup('gpt-7.2-x')).toStrictEqual({ limits: { contextWindow: 2, maxOutputTokens: 3 } })
    } finally {
      vi.doUnmock('../model-info.json')
      vi.resetModules()
    }
  })

  // What each listed model inherits from a family or a shorter id's entry; any other change fails the test.
  const INHERITED_FACTS = {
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
      ].map((id) => [`${id} systemPromptPlacement`, 'message'])
    ),
    'openai.gpt-6.1-terra promptCaching': 'cachePoints',
    'gpt-6-cyber promptCaching': 'cachePoints',
    'openai.gpt-6.1-sol deferredToolLoading': 'native',
    'openai.gpt-6.1-terra deferredToolLoading': 'native',
  }

  it('changes no listed model beyond what it is known to inherit', () => {
    // Read by other consumers, not by the SDK.
    const untyped = ['defaultEffort', 'toolUse']
    const changed: Record<string, unknown> = {}
    const models = modelInfoData.models as Record<string, { limits?: object; capabilities?: object }>
    for (const [id, entry] of Object.entries(models)) {
      const own = Object.fromEntries(
        Object.entries({ ...entry.capabilities, ...entry.limits }).filter(([key]) => !untyped.includes(key))
      )
      const info = lookupModelInfo(id)
      const resolved: Record<string, unknown> = {
        ...info.capabilities,
        ...info.limits,
        chatCompletionsTools: lookupChatCompletionsTools(id),
        systemPromptPlacement: lookupSystemPromptPlacement(id),
      }
      for (const key of new Set([...Object.keys(own), ...Object.keys(resolved)])) {
        if (JSON.stringify(resolved[key]) !== JSON.stringify(own[key])) changed[`${id} ${key}`] = resolved[key]
      }
    }
    expect(changed).toStrictEqual(INHERITED_FACTS)
  })
})
