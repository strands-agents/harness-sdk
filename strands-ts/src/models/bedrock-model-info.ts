/**
 * Model facts specific to Amazon Bedrock routes.
 *
 * @internal
 */

import type { ModelInfo } from './model-info.js'

// Bedrock caps Sonnet 4.6 at 64K output tokens while the Claude API accepts 128K.
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-4-6.html
const BEDROCK_OUTPUT_LIMITS: Readonly<Record<string, number>> = { 'claude-sonnet-4-6': 64_000 }

/**
 * Facts that differ between Amazon Bedrock and the model's other providers.
 *
 * @internal
 * @param modelId - A Bedrock model id, inference profile id, or ARN
 * @returns The Bedrock override, or undefined when the shared model info applies
 */
export function bedrockModelInfo(modelId: string): ModelInfo | undefined {
  const normalized = modelId.toLowerCase()
  for (const [modelName, maxOutputTokens] of Object.entries(BEDROCK_OUTPUT_LIMITS)) {
    if (matchesModel(normalized, modelName)) return { limits: { maxOutputTokens } }
  }
  return undefined
}

function matchesModel(modelId: string, modelName: string): boolean {
  return modelId.split(/[./]/).some((segment) => {
    if (segment === modelName) return true
    if (!segment.startsWith(modelName)) return false
    return ['-', '@', ':'].some((separator) => segment.substring(modelName.length).startsWith(separator))
  })
}
