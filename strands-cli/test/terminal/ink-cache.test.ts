import { execFile } from 'node:child_process'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

import TextCache from '../../patches/ink/text-cache.js'

const execute = promisify(execFile)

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

  it('preserves UTF-16 contents when copying retained strings', () => {
    const cache = new TextCache()
    const key = '\ud800 key \u0000 😀'
    const value = '\udfff value e\u0301 \ud800'
    cache.set(key, value)
    expect(cache.get(key)).toBe(value)
  })
})

describe('installed Ink cache protection', () => {
  it('does not retain large transcripts through cached excerpts', async () => {
    const { stdout } = await execute(process.execPath, [
      '--expose-gc',
      fileURLToPath(new URL('../fixtures/ink-cache-retention-probe.mjs', import.meta.url)),
    ])
    expect(stdout).toBe('cached excerpts release their source transcripts\n')
  })

  // https://github.com/nodejs/node/issues/57327: importing Ink must not introduce synchronous loader hooks.
  it.each(['before', 'after'])('loads with an async hook registered %s Ink', async (order) => {
    const { stdout } = await execute(process.execPath, [
      fileURLToPath(new URL('../fixtures/ink-loader-probe.mjs', import.meta.url)),
      order,
    ])
    expect(stdout).toBe('bounded Ink cache active\n')
  })
})
