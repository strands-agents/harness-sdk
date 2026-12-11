/**
 * The shared model info (`shared/model-info.json`), read directly for the fields the harness uses.
 * The copy is written by the `prepare` / `prebuild` scripts and git-ignored.
 */

import modelInfoData from './model-info.json' with { type: 'json' }

export interface ModelEntry {
  readonly limits?: { readonly maxOutputTokens?: number }
  readonly capabilities?: { readonly defaultEffort?: string }
}

const MODELS = modelInfoData.models as Readonly<Record<string, ModelEntry>>
// Family patterns (`gpt-6*`), where `*` matches any run of characters.
const FAMILIES = Object.entries(modelInfoData.families as Readonly<Record<string, ModelEntry>>).map(
  ([key, entry]) => [key, new RegExp(`^${key.split('*').map(escapeRegExp).join('.*')}$`), entry] as const
)
const VERSION_SUFFIX = /-(?:v\d+(?::\d+)?|\d+:\d+)$/
const DATE_SUFFIX = /[-@](?:\d{8}|\d{4}-\d{2}-\d{2})$/

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * The model's entry by the SDK's rule (version suffix, date, leading segments, families); empty when unknown.
 * Every matching family and entry is merged per section, the more specific winning, as the SDK does.
 */
export function lookupModel(modelId: string): ModelEntry {
  const candidates: string[] = []
  let candidate = modelId
  for (;;) {
    const unversioned = candidate.replace(VERSION_SUFFIX, '')
    candidates.push(candidate, unversioned, unversioned.replace(DATE_SUFFIX, ''))
    const dotIndex = candidate.indexOf('.')
    if (dotIndex === -1) break
    candidate = candidate.substring(dotIndex + 1)
  }
  const families = FAMILIES.filter(([, pattern]) => candidates.some((id) => pattern.test(id)))
  families.sort(([a], [b]) => a.replaceAll('*', '').length - b.replaceAll('*', '').length)
  const exact = [...new Set(candidates.reverse())]
    .filter((key) => Object.hasOwn(MODELS, key))
    .map((key) => MODELS[key]!)
  const merged: Record<string, object> = {}
  for (const entry of [...families.map(([, , entry]) => entry), ...exact]) {
    for (const [section, fields] of Object.entries(entry)) merged[section] = { ...merged[section], ...fields }
  }
  return merged as ModelEntry
}
