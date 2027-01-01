import { type Model } from '@strands-agents/sdk'

import type { ChatContextWindow } from '../agent/types.js'

export function effectiveContextWindow(modelLimit?: number, cap?: number): ChatContextWindow | undefined {
  if (cap === undefined || cap === modelLimit) {
    return modelLimit === undefined ? undefined : { tokens: modelLimit, source: 'modelDefault' }
  }
  if (modelLimit !== undefined && modelLimit < cap) return { tokens: modelLimit, source: 'modelLimit' }
  return { tokens: cap, source: 'harnessCap' }
}

export function formatContextWindow({ tokens, source }: ChatContextWindow): string {
  const count = formatTokenCount(tokens)
  if (!source) return `${count} context`
  const label = { modelDefault: 'model default', harnessCap: 'harness cap', modelLimit: 'model limit' }[source]
  return `${count} context (${label})`
}

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(2))}m`
  return tokens % 1000 === 0 ? `${tokens / 1000}k` : tokens.toLocaleString('en-US')
}

export function contextWindowLimit(model: Model): number | undefined {
  const limit = model.modelInfo.limits?.contextWindow
  return limit !== undefined && Number.isFinite(limit) && limit > 0 ? limit : undefined
}

const VERSIONED_MODELS = [
  [/^gpt-(\d+o?)(?:[.-](\d+))?(?:-(.+))?$/, 'GPT-'],
  [/^gemini-(\d+)(?:[.-](\d+))?(?:-(.+))?$/, 'Gemini '],
  [/^llama-?(\d+)(?:[.-](\d+))?(?:-(.+))?$/, 'Llama '],
  [/^grok-(\d+)(?:[.-](\d+))?(?:-(.+))?$/, 'Grok '],
] as const

export function modelDisplayName(model: string): string {
  const original = model.trim()
  if (!original || /\s/u.test(original)) {
    return original
  }

  const identifier = original
    .replace(/^bedrock\//, '')
    .replace(/^(?:apac|au|eu|global|jp|us)\./, '')
    .replace(/^(?:amazon|anthropic|google|meta|mistral|openai|xai)\./, '')
    .replace(/-v\d+(?::\d+)?$/u, '')
    .replace(/-\d{8}$/u, '')
    .toLowerCase()

  const claudeTierFirst = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[.-](\d+))?/.exec(identifier)
  if (claudeTierFirst) {
    return `Claude ${titleWord(claudeTierFirst[1]!)} ${version(claudeTierFirst[2]!, claudeTierFirst[3])}`
  }

  const claudeVersionFirst = /^claude-(\d+)(?:[.-](\d+))?-(opus|sonnet|haiku|fable|mythos)/.exec(identifier)
  if (claudeVersionFirst) {
    return `Claude ${titleWord(claudeVersionFirst[3]!)} ${version(claudeVersionFirst[1]!, claudeVersionFirst[2])}`
  }

  for (const [pattern, prefix] of VERSIONED_MODELS) {
    const match = pattern.exec(identifier)
    if (match) {
      return [`${prefix}${version(match[1]!, match[2])}`, displaySuffix(match[3])].filter(Boolean).join(' ')
    }
  }

  const gptOss = /^gpt-oss-(.+)$/.exec(identifier)
  if (gptOss) {
    return `GPT OSS ${displaySuffix(gptOss[1])}`
  }

  const nova = /^nova-(.+)$/.exec(identifier)
  if (nova) {
    return `Nova ${displaySuffix(nova[1])}`
  }

  return original
}

function version(major: string, minor?: string): string {
  return minor ? `${major}.${minor}` : major
}

function displaySuffix(value?: string): string {
  if (!value) {
    return ''
  }
  return value
    .split(/[-_.]/u)
    .filter(Boolean)
    .map((word) => (/^\d+b$/u.test(word) ? word.toUpperCase() : titleWord(word)))
    .join(' ')
}

function titleWord(value: string): string {
  return value[0]!.toUpperCase() + value.slice(1)
}
