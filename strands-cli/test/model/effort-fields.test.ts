import { afterEach, describe, expect, it, vi } from 'vitest'

import { ModelEffortUnavailable, modelEffort } from '../../src/model/effort-fields.js'

const SONNET = 'us.anthropic.claude-sonnet-4-5-20250929-v1:0'

const bedrock = (fields?: unknown, maxTokens?: number) =>
  modelEffort({ className: 'BedrockModel', python: false, modelId: SONNET, fields, maxTokens })

afterEach(() => vi.unstubAllEnvs())

describe('modelEffort', () => {
  it('shouldKeepTheOtherFieldsAndReplaceOnlyTheReasoningFieldsWhenTheEffortChanges', async () => {
    const effort = await bedrock({ thinking: { type: 'enabled', budget_tokens: 4000 }, anthropic_beta: ['beta'] })

    expect(effort.fieldsFor('medium')).toEqual({
      anthropic_beta: ['beta'],
      thinking: { type: 'enabled', budget_tokens: 8192 },
    })
    expect(effort.fieldsFor('off')).toEqual({ anthropic_beta: ['beta'] })
  })

  it('shouldKeepTheThinkingBudgetBelowTheMaximumTokensWhenTheModelSetsThem', async () => {
    const effort = await bedrock(undefined, 4096)

    expect(effort.fieldsFor('high')).toEqual({ thinking: { type: 'enabled', budget_tokens: 4095 } })
  })

  it.each([
    [
      'an unsupported class',
      { className: 'LlamaModel', python: false, modelId: 'llama' },
      'strands dev can set effort only on BedrockModel, AnthropicModel, OpenAIModel objects, not on LlamaModel.',
    ],
    [
      'the Python Chat Completions class',
      { className: 'OpenAIModel', python: true, modelId: 'gpt-5' },
      'strands dev can set effort only on BedrockModel, AnthropicModel, OpenAIResponsesModel objects, not on OpenAIModel.',
    ],
    [
      'the Chat Completions API',
      { className: 'OpenAIModel', python: false, modelId: 'gpt-5', api: 'chat' },
      'The OpenAIModel uses the Chat Completions API, and the harness sets effort only for the Responses API.',
    ],
    [
      'no model id',
      { className: 'BedrockModel', python: false, modelId: undefined },
      'The BedrockModel sets no model id, so strands dev cannot look up its reasoning settings.',
    ],
  ])('shouldRefuseWhenTheModelHas %s', async (_case, model, message) => {
    await expect(modelEffort({ ...model, fields: undefined })).rejects.toThrow(new ModelEffortUnavailable(message))
  })

  it('shouldNameTheProviderErrorWhenNoLevelCanBeRead', async () => {
    vi.stubEnv('OPENAI_API_KEY', '')

    await expect(
      modelEffort({ className: 'OpenAIModel', python: false, modelId: 'gpt-5.5', fields: undefined })
    ).rejects.toThrow(/^strands dev could not read the reasoning settings for openai\/gpt-5\.5: .*API key/u)
  })
})
