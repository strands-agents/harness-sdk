import { describe, it, expect } from 'vitest'
import {
  DEFAULT_CONTEXT_WINDOW_LIMIT,
  lookupChatCompletionsTools,
  lookupModelInfo,
  lookupSystemPromptPlacement,
  getContextWindowLimit,
  lookupModel,
} from '../model-info.js'
import modelInfoData from '../model-info.json' with { type: 'json' }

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
    expect(lookupModel('anthropic.claude-opus-5-5')).toBe(entry)
    expect(lookupModel('us.anthropic.claude-opus-5-5')).toBe(entry)
    expect(lookupModel('arn:aws:bedrock:us-west-2:123:inference-profile/global.anthropic.claude-opus-5-5')).toBe(entry)
  })

  it('resolves a dated snapshot to the undated model', () => {
    expect(lookupModel('anthropic.claude-opus-5-5-20260401-v1:0')).toBe(lookupModel('claude-opus-5-5'))
    expect(lookupModel('claude-haiku-4-5@20251001')).toBe(lookupModel('claude-haiku-4-5'))
    expect(lookupModel('claude-3-5-haiku-20241022')?.limits?.contextWindow).toBe(200_000)
    expect(lookupModel('gpt-5.4-2026-03-05')).toBe(lookupModel('gpt-5.4'))
    expect(lookupModel('gpt-4o-mini-2024-07-18')).toBe(lookupModel('gpt-4o-mini'))
  })

  // Regression test for https://github.com/strands-agents/harness-sdk/issues/6347.
  it('drops a leading provider segment', () => {
    expect(lookupModel('openai/gpt-5.6')).toBe(lookupModel('gpt-5.6'))
    expect(lookupModel('openai/gpt-5.6-2026-04-23')).toBe(lookupModel('gpt-5.6'))
    expect(lookupModel('anthropic/claude-3-7-sonnet-20250219')).toBe(lookupModel('claude-3-7-sonnet-20250219'))
    expect(lookupModel('openrouter/openai/gpt-4o')).toBe(lookupModel('gpt-4o'))
    expect(lookupModel('bedrock/openai.gpt-6.1-sol')).toBe(lookupModel('openai.gpt-6.1-sol'))
  })

  it('does not read inherited object keys', () => {
    expect(lookupModel('toString')).toBeUndefined()
    expect(lookupModel('x.constructor')).toBeUndefined()
  })

  it('ignores a trailing Bedrock version suffix', () => {
    expect(lookupModel('anthropic.claude-3-5-haiku-20241022-v1:0')).toBe(lookupModel('claude-3-5-haiku-20241022'))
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
    ['us.openai.gpt-6.2-cyber', 'message'],
    ['gpt-6.1-sol', undefined],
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
    expect(Object.keys(data).sort()).toEqual(['$comment', 'defaults', 'models'])
    expect(data.defaults).toEqual({ limits: { contextWindow: expect.any(Number) } })

    for (const [id, entry] of Object.entries(data.models as Record<string, Record<string, Record<string, unknown>>>)) {
      expect(id, id).toMatch(/^[a-z0-9][a-z0-9.:@-]*$/)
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
