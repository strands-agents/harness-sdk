import { afterEach, describe, expect, test } from 'vitest'

import { previewVersionedHref } from '../src/util/links'

const originalBasePath = process.env.ASTRO_BASE_PATH
const originalHeadSha = process.env.PR_HEAD_SHA

afterEach(() => {
  if (originalBasePath === undefined) delete process.env.ASTRO_BASE_PATH
  else process.env.ASTRO_BASE_PATH = originalBasePath
  if (originalHeadSha === undefined) delete process.env.PR_HEAD_SHA
  else process.env.PR_HEAD_SHA = originalHeadSha
})

describe('previewVersionedHref', () => {
  test('keeps production URLs clean', () => {
    process.env.ASTRO_BASE_PATH = '/'
    process.env.PR_HEAD_SHA = 'd11ab512739b0b6b0aef2cd12f2d93646d1bf4d0'

    expect(previewVersionedHref('/examples/typescript/agent-application/structured-output/')).toBe(
      '/examples/typescript/agent-application/structured-output/'
    )
  })

  test('versions internal PR preview URLs with the head commit', () => {
    process.env.ASTRO_BASE_PATH = '/pr-cms-6648/'
    process.env.PR_HEAD_SHA = 'd11ab512739b0b6b0aef2cd12f2d93646d1bf4d0'

    expect(
      previewVersionedHref('/pr-cms-6648/examples/typescript/agent-application/structured-output/?tab=code#result')
    ).toBe('/pr-cms-6648/examples/typescript/agent-application/structured-output/?tab=code&preview=d11ab5127#result')
  })

  test('does not change external or fragment-only URLs', () => {
    process.env.ASTRO_BASE_PATH = '/pr-cms-6648/'
    process.env.PR_HEAD_SHA = 'd11ab512739b0b6b0aef2cd12f2d93646d1bf4d0'

    expect(previewVersionedHref('https://example.com/guide')).toBe('https://example.com/guide')
    expect(previewVersionedHref('//example.com/guide')).toBe('//example.com/guide')
    expect(previewVersionedHref('#result')).toBe('#result')
  })
})
