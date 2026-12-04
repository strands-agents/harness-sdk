import type { StopDetails } from '../types/messages.js'

/**
 * Reads Anthropic's `stop_details` object into {@link StopDetails}.
 *
 * @param raw - The `stop_details` value from an Anthropic response or Bedrock `additionalModelResponseFields`
 * @returns The details, or `undefined` when `raw` is absent or not an object with a string `type`
 * @internal
 */
export const toStopDetails = (raw: unknown): StopDetails | undefined => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const { type, category, explanation } = raw as Record<string, unknown>
  if (typeof type !== 'string') return undefined
  return {
    type,
    ...(typeof category === 'string' || category === null ? { category } : {}),
    ...(typeof explanation === 'string' || explanation === null ? { explanation } : {}),
  }
}
