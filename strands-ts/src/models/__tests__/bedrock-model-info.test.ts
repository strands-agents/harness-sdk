import { describe, expect, it } from 'vitest'

import { bedrockModelInfo } from '../bedrock-model-info.js'

describe('bedrockModelInfo', () => {
  it.each([
    ['claude-sonnet-4-6', 64_000],
    ['global.anthropic.claude-sonnet-4-6', 64_000],
    ['anthropic.claude-sonnet-4-6-v1:0', 64_000],
    ['arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-6', 64_000],
    ['claude-sonnet-4-60', undefined],
    ['my-claude-sonnet-4-6', undefined],
    ['arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123', undefined],
  ])('resolves only Sonnet 4.6 ids and inference profiles: %s', (modelId, maxOutputTokens) => {
    expect(bedrockModelInfo(modelId)?.limits?.maxOutputTokens).toBe(maxOutputTokens)
  })
})
