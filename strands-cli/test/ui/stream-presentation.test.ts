import { describe, expect, it, vi } from 'vitest'
import { setImmediate } from 'node:timers'

import { presentChatStream } from '../../src/ui/chat/stream-presentation.js'
import type { ChatEvent, ChatRunResult } from '../../src/agent/types.js'

describe('presentChatStream', () => {
  it('backpressures source consumption while presentation is paused', async () => {
    const totalDeltas = 100
    let consumed = 0
    async function* source(): AsyncGenerator<ChatEvent, ChatRunResult, undefined> {
      for (let index = 0; index < totalDeltas; index++) {
        consumed++
        yield { type: 'textDelta', text: 'x' }
      }
      return { stopReason: 'endTurn' }
    }
    let releaseFrame: () => void = () => undefined
    const frameDelay = new Promise<void>((resolve) => {
      releaseFrame = resolve
    })
    const stream = presentChatStream(source(), {
      minChunkSize: 1,
      maxBufferedText: 8,
      targetDrainFrames: 4,
      delay: async () => frameDelay,
    })

    const first = await stream.next()
    const pending = stream.next()
    await vi.waitFor(() => expect(consumed).toBeGreaterThan(0))
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(first.done).toBe(false)
    const presented = first.done || first.value.type !== 'textDelta' ? 0 : first.value.text.length
    expect(consumed - presented).toBeLessThanOrEqual(8)
    const pausedConsumption = consumed
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(consumed).toBe(pausedConsumption)

    releaseFrame()
    const events: ChatEvent[] = first.done ? [] : [first.value]
    let next = await pending
    while (!next.done) {
      events.push(next.value)
      next = await stream.next()
    }
    expect(events.map((event) => ('text' in event ? event.text : '')).join('')).toBe('x'.repeat(totalDeltas))
    expect(next.value).toEqual({ stopReason: 'endTurn' })
  })
})
