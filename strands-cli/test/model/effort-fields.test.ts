import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest'

import { ModelEffortUnavailable, modelEffort } from '../../src/model/effort-fields.js'
import { createHarness } from '@strands-agents/harness'
import { BedrockModel } from '@strands-agents/sdk/models/bedrock'
import { profileEffort, resolveModelTarget, supportsUltrafast } from '../../src/model/selection.js'
import { AgentModelRuntime, type AgentBuildRequest } from '../../src/model/runtime.js'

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

it.each([
  ['openai/gpt-6.2-astra-mini', undefined, false],
  ['bedrock/eu.openai.gpt-6.2-astra', undefined, false],
  ['bedrock-mantle/openai.gpt-6-astra', 'us-east-1', true],
  ['bedrock-mantle/openai.gpt-6-astra', 'us-west-2', false],
])('knows whether %s in region %s has Ultrafast: %s', (specifier, region, supported) => {
  expect(supportsUltrafast(resolveModelTarget(specifier), region)).toBe(supported)
})

describe('Ultrafast', () => {
  const service_tier = 'ultrafast'
  const effort = (level: string) => ({ reasoning: { effort: level } })

  beforeEach(() => {
    vi.stubEnv('OPENAI_API_KEY', 'test-key')
    vi.stubEnv('AWS_REGION', 'us-west-2')
  })
  afterEach(() => vi.unstubAllEnvs())

  const buildAgent = ({ model, thinking }: Pick<AgentBuildRequest, 'model' | 'thinking'>) =>
    createHarness({
      ...(model ? { model } : {}),
      effort: profileEffort(thinking),
      session: false,
      tools: [],
      printer: false,
    })

  async function runtimeOn(initialModel: string, enabled: boolean) {
    const ultrafast = { enabled, save: vi.fn(async () => {}) }
    const options = { initialModel, thinking: 'low', restartAgent: buildAgent, ultrafast }
    const runtime = new AgentModelRuntime(await buildAgent({ model: initialModel, thinking: 'low' }), options)
    return { runtime, ultrafast, options }
  }

  /** The fields that every request to the provider carries. */
  const requestFields = ({ agent }: AgentModelRuntime): unknown => {
    const config = agent.model.getConfig() as Record<string, unknown>
    return config.params ?? config.additionalRequestFields
  }

  it('is left out of requests to a model that would reject it, and comes back', async () => {
    const { runtime } = await runtimeOn('bedrock/us.openai.gpt-6.1-sol', true)
    await runtime.switch('bedrock/us.openai.gpt-6.2-sol')
    expect(requestFields(runtime)).toEqual(effort('low'))
    await expect(runtime.setUltrafast(true)).rejects.toThrow('does not have Ultrafast.')
    await runtime.switch('bedrock/us.openai.gpt-6.2-astra')
    expect(requestFields(runtime)).toEqual({ ...effort('low'), service_tier })

    await runtime.restart('openai/gpt-5.4')
    expect(requestFields(runtime)).not.toHaveProperty('service_tier')
    await runtime.restart('openai/gpt-6.1-sol')
    expect(requestFields(runtime)).toHaveProperty('service_tier', service_tier)
  })

  it("does not touch the user's own model, nor raise its price once another one replaces it", async () => {
    const own = { service_tier, top_k: 1 }
    const model = new BedrockModel({ modelId: 'us.openai.gpt-6-astra', additionalRequestFields: own })
    const agent = await createHarness({ model, session: false, tools: [], printer: false })
    const ultrafast = { enabled: false, save: async () => {} }
    const kept = new AgentModelRuntime(agent, { ultrafast })
    await kept.switch('bedrock/us.openai.gpt-6.1-sol')
    expect(requestFields(kept)).toEqual(own)

    ultrafast.enabled = true
    const runtime = new AgentModelRuntime(agent, { restartAgent: buildAgent, ultrafast })
    await expect(runtime.setEffort('low')).rejects.toThrow('builds this model')
    await runtime.restart('bedrock/us.openai.gpt-6-astra')
    expect(requestFields(runtime)).not.toHaveProperty('service_tier')
  })
})
