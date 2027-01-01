import { createHarness } from '@strands-agents/harness'
import { BedrockModel } from '@strands-agents/sdk/models/bedrock'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { profileEffort, resolveModelTarget, supportsUltrafast } from '../../src/model/selection.js'
import { AgentModelRuntime, type AgentBuildRequest } from '../../src/model/runtime.js'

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
