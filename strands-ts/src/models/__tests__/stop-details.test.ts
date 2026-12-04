import { describe, expect, it } from 'vitest'
import { toStopDetails } from '../stop-details.js'

describe('toStopDetails', () => {
  it.each([
    [
      { type: 'refusal', category: 'cyber', explanation: 'why' },
      { type: 'refusal', category: 'cyber', explanation: 'why' },
    ],
    [
      { type: 'refusal', category: null, explanation: null },
      { type: 'refusal', category: null, explanation: null },
    ],
    [{ type: 'refusal', category: 7 }, { type: 'refusal' }],
    [{ category: 'cyber' }, undefined],
    [null, undefined],
    ['refusal', undefined],
    [['refusal'], undefined],
  ])('should read %j as %j', (raw, expected) => {
    expect(toStopDetails(raw)).toStrictEqual(expected)
  })
})
