import { type HarnessAgentConfig, type HarnessAgentOptions } from '@strands-agents/harness'
import { Model, type Agent, type BaseModelConfig, type ModelStreamEvent } from '@strands-agents/sdk'

import { contextWindowLimit, formatTokenCount } from './metadata.js'

/** A smaller window leaves too little room once the system prompt and the built-in tools are in it. */
export const MIN_CONTEXT_WINDOW_LIMIT = 32_000

/** The slider stop that removes the limit. */
const MODEL_DEFAULT_STOP = 'default'

const STOPS = [32_000, 64_000, 100_000, 150_000, 200_000, 300_000, 400_000, 500_000, 750_000]

export interface ContextWindowSetting {
  /** The saved limit in tokens, or null for the model's own window. */
  limit: number | null
  /** The model's own window, when known. */
  window?: number
}

interface ContextWindowStop {
  id: string
  label: string
  active?: true
}

/** Reads a saved limit. An unusable value means no limit, and one below the minimum is raised to it. */
export function parseContextWindowLimit(value: unknown): number | null {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) return null
  return Math.max(value as number, MIN_CONTEXT_WINDOW_LIMIT)
}

/** Rejects a new limit that `parseContextWindowLimit` would change or drop. */
export function requireContextWindowLimit(value: unknown): void {
  if (value === undefined || value === null || value === parseContextWindowLimit(value)) return
  throw new Error(
    `agentConfig.contextWindowLimit must be a whole number of tokens, at least ${MIN_CONTEXT_WINDOW_LIMIT}, ` +
      'or null for the model default.'
  )
}

export function profileContextWindowLimit(profile: Pick<HarnessAgentConfig, 'agentConfig'>): number | null {
  return parseContextWindowLimit(profile.agentConfig.contextWindowLimit)
}

export function withContextWindowLimit(
  agentConfig: HarnessAgentConfig['agentConfig'],
  limit: number | null
): HarnessAgentConfig['agentConfig'] {
  const { contextWindowLimit: _previous, ...rest } = agentConfig
  return limit === null ? rest : { ...rest, contextWindowLimit: limit }
}

/**
 * Sets the window that the SDK measures the conversation against. A limit past the model's window would let
 * a conversation outgrow the model, so the smaller one applies.
 */
export function applyContextWindowLimit(
  model: Model,
  limit: number | null,
  window = modelContextWindow(model.modelId ?? '')
): void {
  const applied = limit === null ? window : Math.min(limit, window ?? limit)
  model.updateConfig({ contextWindowLimit: applied } as BaseModelConfig)
}

/**
 * Separates the limit from the options that `createHarness` accepts. It is undefined without context management,
 * as nothing would enforce it.
 */
export function takeContextWindowLimit(configured: HarnessAgentOptions): {
  options: HarnessAgentOptions
  limit: number | null | undefined
} {
  const { contextWindowLimit: saved, ...options } = configured as HarnessAgentOptions & { contextWindowLimit?: unknown }
  return { options, limit: options.contextManager === false ? undefined : parseContextWindowLimit(saved) }
}

/** Builds an agent for a run without the interactive runtime, with the saved limit applied. */
export async function buildWithContextWindowLimit(
  configured: HarnessAgentOptions,
  build: (options: HarnessAgentOptions) => Promise<Agent>
): Promise<Agent> {
  const { options, limit } = takeContextWindowLimit(configured)
  const agent = await build(options)
  // A model object from the user's code carries its own window.
  if (typeof limit === 'number' && typeof options.model !== 'object') applyContextWindowLimit(agent.model, limit)
  return agent
}

/** Reads what the SDK knows about a model id without creating a provider client. */
class ModelFacts extends Model {
  constructor(private readonly _id: string) {
    super()
  }

  getConfig(): BaseModelConfig {
    return { modelId: this._id }
  }

  updateConfig(): void {}

  // eslint-disable-next-line require-yield
  async *stream(): AsyncGenerator<ModelStreamEvent> {
    throw new Error('Model facts cannot run a model.')
  }
}

/** The window that the SDK knows for a model id, without any limit. */
export function modelContextWindow(modelId: string): number | undefined {
  return contextWindowLimit(new ModelFacts(modelId))
}

/** Slider stops below the model's window, that window, and any other saved limit, in order of size. */
export function contextWindowStops({ limit, window = Infinity }: ContextWindowSetting): readonly ContextWindowStop[] {
  const saved = limit === window ? null : limit
  const limits = STOPS.filter((stop) => stop < window)
  if (saved !== null && !limits.includes(saved)) limits.push(saved)
  return [...limits, window]
    .sort((left, right) => left - right)
    .map((stop) => ({
      id: stop === window ? MODEL_DEFAULT_STOP : String(stop),
      label: Number.isFinite(stop) ? formatTokenCount(stop) : 'Max',
      ...(stop === (saved ?? window) ? { active: true as const } : {}),
    }))
}

/** What the active stop does not say: that the model's own window applies. */
export function contextWindowNote({ limit, window = Infinity }: ContextWindowSetting): string {
  if (limit !== null && limit < window) return ''
  const own = Number.isFinite(window) ? ` (${formatTokenCount(window)})` : ''
  return limit !== null && limit > window ? `Model limit${own}` : `Model default${own}`
}

export function contextWindowStopLimit(stop: string): number | null {
  return stop === MODEL_DEFAULT_STOP ? null : parseContextWindowLimit(Number(stop))
}
