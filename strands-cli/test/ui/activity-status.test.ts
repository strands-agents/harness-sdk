import { describe, expect, it } from 'vitest'

import { toolActivity, toolGroupActivity } from '../../src/ui/chat/transcript-turn.js'

describe('activity status', () => {
  it('pauses only a running tool call and ranks a group by its most pressing member', () => {
    expect(toolActivity('running', true)).toBe('paused')
    expect(toolActivity('success', true)).toBe('succeeded')
    expect(toolActivity('error', false)).toBe('failed')
    expect(toolGroupActivity(['success', 'running', 'error'], false)).toBe('running')
    expect(toolGroupActivity(['success', 'running'], true)).toBe('paused')
    expect(toolGroupActivity(['success', 'cancelled', 'error'], false)).toBe('failed')
    expect(toolGroupActivity(['success', 'cancelled'], false)).toBe('cancelled')
    expect(toolGroupActivity(['success'], false)).toBe('succeeded')
  })
})
