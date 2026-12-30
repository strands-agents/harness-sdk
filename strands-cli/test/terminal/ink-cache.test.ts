import { describe, expect, it } from 'vitest'

import TextCache from '../../patches/ink/text-cache.js'

describe('bounded text cache', () => {
  it('bounds both entry count and retained text, including wrapped values', () => {
    const cache = new TextCache()
    cache.set('sentinel', 'value')
    for (let index = 0; index < 1_000; index++) {
      cache.set('overwrite', 'x'.repeat(6_000))
    }
    expect(cache.get('sentinel')).toBe('value')
    for (let index = 0; index < 1_000; index++) {
      cache.set(`revision-${index}`, 'value')
    }
    expect(cache.get('sentinel')).toBeUndefined()
    expect(cache.get('revision-999')).toBe('value')

    cache.set('large', 'x'.repeat(600_000))
    cache.set('other', 'y'.repeat(600_000))
    expect(cache.get('large')).toBeUndefined()
    expect(cache.get('other')).toHaveLength(600_000)

    const oversized = 'z'.repeat(1_048_577)
    cache.set(oversized, 'value')
    cache.set('oversized', oversized)
    expect(cache.get(oversized)).toBeUndefined()
    expect(cache.get('oversized')).toBeUndefined()
  })
})
