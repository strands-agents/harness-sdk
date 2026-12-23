/**
 * Recovery for replayed thinking blocks that a history edit invalidated.
 *
 * Preserved-thinking Claude models bind each thinking block to the content before it. When that content
 * changes, enforcing accounts reject the request unless it asks the API to drop the stale blocks.
 */

import { encodeBase64 } from '../types/media.js'

/**
 * Beta that lets a request drop thinking blocks invalidated by an edit to the history before them.
 *
 * @internal
 */
export const THINKING_BINDING_BETA = 'thinking-binding-controls-2026-08-01'

const THINKING_BINDING_ERROR = 'bound to a different conversation'

// Caps a model's stale thinking keys; past it the oldest go first, costing their conversation one rejected request.
const MAX_STALE_THINKING = 4096

/**
 * Whether the provider rejected a replayed thinking block because history before it changed.
 *
 * @internal
 */
export function isThinkingBindingError(error: unknown): boolean {
  return error instanceof Error && error.message.includes(THINKING_BINDING_ERROR)
}

/**
 * Return the thinking config with stale blocks dropped, or undefined if it cannot or should not change.
 *
 * A caller-set `block_binding` is left as written. Without a config, adaptive thinking is added, since these models
 * think adaptively by default and some reject a config without a type; a forced tool rules thinking out.
 *
 * @internal
 */
export function thinkingWithDropBlock<T>(
  thinking: T | undefined,
  toolForced = false
): (T & { block_binding: { prefix_mismatch_behavior: 'drop_block' } }) | undefined {
  const config = (thinking === undefined || thinking === null) && !toolForced ? ({ type: 'adaptive' } as T) : thinking
  if (typeof config !== 'object' || config === null || Array.isArray(config) || 'block_binding' in config) {
    return undefined
  }
  return { ...config, block_binding: { prefix_mismatch_behavior: 'drop_block' } }
}

/**
 * Return a key per thinking block a formatted request replays: its signature, or a redacted block's data.
 *
 * Signatures are unique per generation, so keys recorded after one conversation's retry match only requests that
 * replay the same blocks: that conversation's later turns and summaries, or a fork of it.
 *
 * @internal
 */
export function replayedThinkingKeys(modelId: string | undefined, messages: readonly unknown[] | undefined): string[] {
  const keys: string[] = []
  for (const message of messages ?? []) {
    const content = (message as { content?: unknown }).content
    for (const block of Array.isArray(content) ? (content as Record<string, unknown>[]) : []) {
      const reasoning = block?.reasoningContent as
        { reasoningText?: { signature?: string }; redactedContent?: Uint8Array } | undefined
      const key = reasoning
        ? (reasoning.reasoningText?.signature ??
          (reasoning.redactedContent ? encodeBase64(reasoning.redactedContent) : undefined))
        : block?.type === 'thinking' || block?.type === 'redacted_thinking'
          ? ((block.signature ?? block.data) as string | undefined)
          : undefined
      if (key) keys.push(`${modelId} ${key}`)
    }
  }
  return keys
}

/**
 * Record `keys` as stale, evicting the oldest keys once there are more than the cap.
 *
 * @internal
 */
export function recordStaleThinking(stale: Set<string>, keys: readonly string[], max = MAX_STALE_THINKING): void {
  for (const key of keys) stale.add(key)
  for (const key of stale) {
    if (stale.size <= max) break
    stale.delete(key)
  }
}
