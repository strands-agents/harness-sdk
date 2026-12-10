import { describe, expect, it } from 'vitest'

import {
  changelogProductPath,
  changelogRedirectTarget,
  languageForReleaseAnchor,
  packageRegistryLabel,
  SDK_META,
  type Sdk,
} from '../src/config/changelog'

describe('changelog product pages', () => {
  it('serves the SDK at /changelog/ and every other product at its own path', () => {
    expect(changelogProductPath('sdk')).toBe('/changelog/')
    expect(changelogProductPath('harness')).toBe('/changelog/harness/')
    expect(changelogProductPath('box')).toBe('/changelog/box/')
    const paths = (Object.keys(SDK_META) as Sdk[]).map(changelogProductPath)
    expect(new Set(paths).size).toBe(paths.length)
  })

  it('leaves a page alone when the URL already belongs to it', () => {
    expect(changelogRedirectTarget('sdk', '', '')).toBeUndefined()
    expect(changelogRedirectTarget('sdk', '?area=model&q=retry', '#sdk-python-v1.69.0')).toBeUndefined()
    expect(changelogRedirectTarget('harness', '', '#harness-rust-v0.1.0')).toBeUndefined()
  })

  it('sends an old ?sdk= link to the product page, keeping the other filters and the anchor', () => {
    expect(changelogRedirectTarget('sdk', '?sdk=box', '')).toBe('/changelog/box/')
    expect(changelogRedirectTarget('sdk', '?sdk=harness&area=model', '#harness-python-v0.4.0')).toBe(
      '/changelog/harness/?area=model#harness-python-v0.4.0'
    )
    expect(changelogRedirectTarget('sdk', '?sdk=sdk&q=retry', '')).toBe('/changelog/?q=retry')
  })

  it('sends an old anchor for another product to that product page', () => {
    expect(changelogRedirectTarget('sdk', '', '#evals-v1.13.2')).toBe('/changelog/evals/#evals-v1.13.2')
    expect(changelogRedirectTarget('box', '', '#sdk-typescript-v1.28.0')).toBe('/changelog/#sdk-typescript-v1.28.0')
  })

  it('ignores unknown products and malformed anchors', () => {
    expect(changelogRedirectTarget('sdk', '?sdk=toString', '')).toBe('/changelog/')
    expect(changelogRedirectTarget('sdk', '', '#%E0')).toBeUndefined()
    expect(changelogRedirectTarget('sdk', '', '#highlights')).toBeUndefined()
  })
})

describe('changelog configuration', () => {
  it('labels package registries for every SDK language', () => {
    expect(packageRegistryLabel('python', 'https://pypi.org/project/strands-agents/1.0.0/')).toBe('PyPI')
    expect(packageRegistryLabel('typescript', 'https://www.npmjs.com/package/@strands-agents/sdk/v/1.0.0')).toBe('npm')
    expect(packageRegistryLabel('rust', 'https://crates.io/crates/strands/1.0.0')).toBe('crates.io')
  })

  it('selects Rust for a Harness release deep link', () => {
    expect(languageForReleaseAnchor('harness', 'rust')).toBe('rust')
    expect(languageForReleaseAnchor('sdk', 'rust')).toBe('rust')
    expect(languageForReleaseAnchor('evals', 'rust')).toBeUndefined()
  })
})
