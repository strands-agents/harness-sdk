import { expect } from 'vitest'
import { Message, ReasoningBlock, TextBlock } from '../types/messages.js'

/**
 * Asymmetric matcher for a message's `trackingId` in whole-object assertions.
 *
 * `Message.trackingId` is a required `string`, but a minted UUID is non-deterministic, so tests
 * match it with `expect.any(String)`. Typed as `string` so it drops into a `Message`/`MessageData`
 * literal without a per-call-site cast.
 */
export const anyTrackingId = expect.any(String) as unknown as string

/** A history whose assistant turn replays a thinking block signed with `signature`. */
export function thinkingHistory(signature: string): Message[] {
  return [
    new Message({ role: 'user', content: [new TextBlock('Hi')] }),
    new Message({
      role: 'assistant',
      content: [new ReasoningBlock({ text: 'thought', signature }), new TextBlock('Hello')],
    }),
    new Message({ role: 'user', content: [new TextBlock('Again')] }),
  ]
}
