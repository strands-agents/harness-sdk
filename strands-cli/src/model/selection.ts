import { supportsThinking, type HarnessAgentOptions } from '@strands-agents/harness'
import { EFFORT_LEVELS } from '@strands-agents/harness/internal'

import type { ChatEffortOption } from '../agent/types.js'
import { PROVIDER_IDS, type ProfileEffort, type ProviderId } from '../config/store.js'
import { providerModelExists, type ProviderModelDiscovery } from './discovery.js'
import type { DetectedProviderEnvironment } from './environment.js'

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const OPENAI_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const
const GOOGLE_EFFORTS = ['low', 'medium', 'high'] as const
const GOOGLE_MINIMAL_EFFORTS = ['minimal', 'low', 'medium', 'high'] as const
const GOOGLE_XHIGH_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const
// Per-model levels by provider; mirrors MODEL_LEVELS in harness-ts src/models.ts.
// GPT-6 Astra / 6.1 Sol / 6.2 (including healthcare) / 6.3 Astra on OpenAI only accept
// low/medium/high/xhigh/max; they reject none/minimal.
const OPENAI_GPT6_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const MODEL_EFFORTS: Record<string, [string, readonly string[]][]> = {
  google: [
    ['gemini-4-neon', GOOGLE_XHIGH_EFFORTS],
    ['gemini-4-hydrogen', GOOGLE_XHIGH_EFFORTS],
    ['gemini-3.1-flash-lite-image', ['minimal', 'high']],
    ['gemini-3.6-flash', GOOGLE_MINIMAL_EFFORTS],
    ['gemini-3.5-flash', GOOGLE_MINIMAL_EFFORTS],
    ['gemini-3-flash-preview', GOOGLE_MINIMAL_EFFORTS],
    ['gemini-robotics-er-2-preview', GOOGLE_MINIMAL_EFFORTS],
  ],
  openai: [
    ['gpt-6-astra', OPENAI_GPT6_EFFORTS],
    ['gpt-6.1-sol', OPENAI_GPT6_EFFORTS],
    ['gpt-6.2-', OPENAI_GPT6_EFFORTS],
    ['gpt-6.3-astra', OPENAI_GPT6_EFFORTS],
  ],
  'bedrock-mantle': [['google.gemma-4-', ['none', 'high']]],
}
const BEDROCK_GPT_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const
// Converse rejects max on GPT-5.4/5.5 and none on GPT-6 Astra/6.1 Sol/6.2.
const BEDROCK_GPT_NO_MAX_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh'] as const
const BEDROCK_GPT_NO_NONE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const BEDROCK_GPT_NO_NONE_PREFIXES = [
  'openai.gpt-6-astra',
  'openai.gpt-6.1-sol',
  'openai.gpt-6.2-astra',
  'openai.gpt-6.2-sol',
] as const
const BEDROCK_GPT_PREFIXES = ['openai.gpt-5.', 'openai.gpt-daybreak-', 'openai.gpt-6-', 'openai.gpt-6.'] as const
const BEDROCK_GPT_OSS_EFFORTS = ['low', 'medium', 'high'] as const
const BEDROCK_QWEN_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const BEDROCK_XAI_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const
const BEDROCK_NOVA_EFFORTS = ['none', 'low', 'medium', 'high'] as const
const BEDROCK_ERGO_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
/**
 * The CLI's loose runtime form of an effort setting: a level name, `auto`, or a toggle. Narrowed
 * to the library's `Effort` with `profileEffort()` before it reaches `createHarness`.
 */
export type EffortInput = string | boolean | null | undefined

export interface SelectableModel {
  id: string
  name: string
  description: string
  value?: string
  active?: boolean
  catalog?: ProviderId | 'current'
}

export type ProviderModelDiscoveryFunction = (
  provider: ProviderId,
  environment: DetectedProviderEnvironment
) => Promise<ProviderModelDiscovery>

export class ModelControlError extends Error {}

export function modelControlErrorMessage(error: unknown, control: 'model' | 'effort'): string {
  return error instanceof ModelControlError
    ? error.message
    : `Could not change ${control}. Check your provider connection and try again.`
}

export async function validateModelSelection(
  modelId: string,
  discover: ProviderModelDiscoveryFunction | undefined,
  environment: DetectedProviderEnvironment,
  selectionHint = 'Use /model to choose an available model.'
): Promise<void> {
  const target = resolveModelTarget(modelId)
  if (!discover || target.modelId.startsWith('arn:')) {
    return
  }
  const catalog = await discover(target.provider as ProviderId, environment).catch(() => undefined)
  const knownModelIds = catalog?.knownModelIds ?? catalog?.models.map((model) => model.id)
  const normalizeId = (id: string): string =>
    target.provider === 'google'
      ? id.replace(/^models\//u, '')
      : target.provider === 'ollama'
        ? id.replace(/:latest$/u, '')
        : id
  if (knownModelIds?.some((id) => normalizeId(id) === normalizeId(target.modelId))) {
    return
  }
  const complete = catalog?.complete ?? ['ollama', 'openai', 'bedrock-mantle', 'litellm'].includes(target.provider)
  const invalid =
    target.provider === 'anthropic' || target.provider === 'google'
      ? (await providerModelExists(target.provider, target.modelId, environment)) === false
      : catalog?.available && complete
  if (invalid) {
    throw new ModelControlError(`Unknown model ${JSON.stringify(modelId)}. ${selectionHint}`)
  }
}

/** The harness applies an effort only to a model that it builds. */
export const OWN_MODEL_EFFORT = "The agent's code builds this model, so set its reasoning effort there."

export function validateEffortSelection(effort: string, options: readonly ChatEffortOption[]): void {
  const supported = [...options.map((option) => option.id), 'auto', 'off']
  if (!supported.includes(effort)) {
    throw new ModelControlError(
      `Reasoning effort ${JSON.stringify(effort)} is not supported. Choose: ${supported.join(', ')}.`
    )
  }
}

export interface ModelTarget {
  provider: string
  modelId: string
  specifier: string
}

/** The CLI leaves reasoning off on these until the user turns it on. The harness's own `auto` is High. */
const OFF_BY_DEFAULT = /^(?:bedrock\/)?(?:(?:global|apac|us-gov|us|eu|au|jp)\.)?amazon\.nova-2/

export function effortValue(thinking: EffortInput, modelId: string): string {
  if (thinking === null || thinking === false) {
    return 'off'
  }
  if (thinking === true || thinking === undefined || thinking === 'auto') {
    return OFF_BY_DEFAULT.test(modelId) ? 'off' : 'high'
  }
  return thinking
}

/** Gives the harness the CLI's default effort where the two differ. */
export function withDefaultEffort<T extends Pick<HarnessAgentOptions, 'model' | 'effort'>>(options: T): T {
  const { model, effort = 'auto' } = options
  return effort === 'auto' && typeof model === 'string' && OFF_BY_DEFAULT.test(model)
    ? { ...options, effort: 'off' }
    : options
}

/** The persisted form keeps `auto` as `auto`: only an explicitly chosen effort is written as a level. */
export function profileEffort(thinking: EffortInput): ProfileEffort {
  if (thinking === true || thinking === undefined || thinking === 'auto') {
    return 'auto'
  }
  if (thinking === null || thinking === false || thinking === 'none') {
    return 'off'
  }
  return EFFORT_LEVELS.find((level) => level === thinking) ?? 'auto'
}

function effortLevels(modelId: string): readonly string[] {
  const target = resolveModelTarget(modelId)
  if (!supportsThinking(target.specifier)) {
    return []
  }
  const modelEfforts = MODEL_EFFORTS[target.provider]?.find(([prefix]) => target.modelId.startsWith(prefix))?.[1]
  if (modelEfforts) {
    return modelEfforts
  }
  if (target.provider === 'anthropic') {
    return CLAUDE_EFFORTS
  }
  if (target.provider === 'openai' || target.provider === 'bedrock-mantle') {
    return OPENAI_EFFORTS
  }
  if (target.provider === 'google') {
    return GOOGLE_EFFORTS
  }
  const family = target.modelId.replace(/^(?:global|apac|us-gov|us|eu|au|jp)\./, '')
  if (family.startsWith('anthropic.')) {
    return CLAUDE_EFFORTS
  }
  if (family.startsWith('openai.gpt-5.4') || family.startsWith('openai.gpt-5.5')) {
    return BEDROCK_GPT_NO_MAX_EFFORTS
  }
  if (BEDROCK_GPT_NO_NONE_PREFIXES.some((prefix) => family.startsWith(prefix))) {
    return BEDROCK_GPT_NO_NONE_EFFORTS
  }
  if (BEDROCK_GPT_PREFIXES.some((prefix) => family.startsWith(prefix))) {
    return BEDROCK_GPT_EFFORTS
  }
  if (family.startsWith('openai.gpt-oss-')) {
    return BEDROCK_GPT_OSS_EFFORTS
  }
  if (family.startsWith('qwen.')) {
    return BEDROCK_QWEN_EFFORTS
  }
  if (family.startsWith('xai.')) {
    return BEDROCK_XAI_EFFORTS
  }
  if (family.startsWith('amazon.nova-2')) {
    return BEDROCK_NOVA_EFFORTS
  }
  if (family.startsWith('amazon.ergo-')) {
    return BEDROCK_ERGO_EFFORTS
  }
  return []
}

export function effortOptions(modelId: string, thinking: EffortInput): ChatEffortOption[] {
  const levels = effortLevels(modelId)
  const current = effortValue(thinking, modelId)
  return levels.map((effort) => ({
    id: effort,
    label: effort === 'none' ? 'Off' : effortDisplayLabel(effort),
    ...(effort === current || (effort === 'none' && current === 'off') ? { active: true } : {}),
  }))
}

export function effortDisplayLabel(thinking: EffortInput): string {
  if (thinking === null || thinking === false || thinking === 'off') {
    return 'Off'
  }
  if (thinking === true || thinking === undefined || thinking === 'auto') {
    return 'Auto'
  }
  return thinking === 'xhigh' ? 'Extra high' : thinking[0]!.toUpperCase() + thinking.slice(1)
}

export function effortForModel(
  modelId: string,
  thinking: Exclude<EffortInput, undefined>
): Exclude<EffortInput, undefined> {
  const levels = effortLevels(modelId)
  const current = effortValue(thinking, modelId)
  if (current === 'none') {
    return 'off'
  }
  if (current === 'off' || levels.includes(current)) {
    return thinking
  }
  return 'auto'
}

// OpenAI: https://developers.openai.com/api/docs/guides/ultrafast-mode, with dated snapshots of the same models.
// Bedrock: the "Service Tiers" section of each model card. It rejects the tier for GPT-6.2 Sol.
const ULTRAFAST_MODELS = new Map<string, RegExp>([
  ['openai', /^gpt-(?:6\.2-astra|6\.2-sol|6-astra|6\.1-sol)(?:-\d{4}-\d{2}-\d{2})?$/],
  ['bedrock', /^(?:us|global)\.openai\.gpt-(?:6\.2-astra|6-astra|6\.1-sol)$/],
  ['bedrock-mantle', /^openai\.gpt-(?:6\.2-astra|6-astra|6\.1-sol)$/],
])
const MANTLE_ULTRAFAST_REGION = 'us-east-1'

/** `region` is the AWS region that requests go to, which only matters for Bedrock Mantle. */
export function supportsUltrafast(
  { provider, modelId }: Pick<ModelTarget, 'provider' | 'modelId'>,
  region: string | undefined
): boolean {
  if (provider === 'bedrock-mantle' && region !== MANTLE_ULTRAFAST_REGION) return false
  return ULTRAFAST_MODELS.get(provider)?.test(modelId) ?? false
}

export function resolveModelTarget(modelId: string): ModelTarget {
  const trimmed = modelId.trim()
  if (!trimmed) {
    throw new ModelControlError('Model ID must not be empty.')
  }
  if (/\s/u.test(trimmed)) {
    throw new ModelControlError('Enter one model ID without spaces. Use /model to choose an available model.')
  }

  const separator = trimmed.indexOf('/')
  if (separator !== -1) {
    const provider = trimmed.slice(0, separator)
    const targetId = trimmed.slice(separator + 1)
    if (!/^[a-z][a-z0-9_-]*$/i.test(provider)) {
      return { provider: 'bedrock', modelId: trimmed, specifier: trimmed }
    }
    if (!targetId) {
      throw new ModelControlError('Model ID must not be empty.')
    }
    if (!PROVIDER_IDS.includes(provider as ProviderId)) {
      throw new ModelControlError(
        `Unsupported model provider ${JSON.stringify(provider)}. Use /model to choose a model.`
      )
    }
    return { provider, modelId: targetId, specifier: trimmed }
  }
  return { provider: 'bedrock', modelId: trimmed, specifier: trimmed }
}
