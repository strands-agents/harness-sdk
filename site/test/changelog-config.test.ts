import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  changelogProductPath,
  changelogRedirectTarget,
  changelogStreamPath,
  changelogStreams,
  languageForReleaseAnchor,
  packageRegistryLabel,
} from '../src/config/changelog'
import { changelogReleaseStreamPath } from '../src/util/changelog-nav'
import { sdkLanguageFromPath } from '../src/util/language-switch'

describe('sdkLanguageFromPath', () => {
  afterEach(() => vi.unstubAllEnvs())

  it.each(['/docs/user-guide/box/reference/python/', '/blog/tags/rust/'])(
    'ignores SDK names in topic path %s',
    (path) => {
      expect(sdkLanguageFromPath(path)).toBeUndefined()
    }
  )

  it('recognizes routes with or without the preview base', () => {
    vi.stubEnv('BASE_URL', '/pr-cms-42/')
    for (const prefix of ['', '/pr-cms-42']) {
      expect(sdkLanguageFromPath(`${prefix}/docs/user-guide/sdk/quickstart/python/`)).toBe('python')
      expect(sdkLanguageFromPath(`${prefix}/examples/typescript/agent-application/`)).toBe('typescript')
    }
  })
})

describe('changelog pages', () => {
  it('gives every product a page, and SDK and Harness a page per language', () => {
    expect(changelogProductPath('sdk')).toBe('/changelog/sdk/')
    expect(changelogStreamPath('sdk', 'python')).toBe('/changelog/sdk/python/')
    expect(changelogStreamPath('harness', 'rust')).toBe('/changelog/harness/rust/')
    expect(changelogStreamPath('evals', 'python')).toBe('/changelog/evals/')
    expect(changelogStreamPath('box')).toBe('/changelog/box/')
    const paths = changelogStreams().map(({ sdk, language }) => changelogStreamPath(sdk, language))
    expect(paths).toContain('/changelog/sdk/typescript/')
    expect(new Set(paths).size).toBe(paths.length)
  })

  it('gives changelog pages no page language, unlike language-specific docs pages', () => {
    expect(sdkLanguageFromPath('/changelog/harness/typescript/')).toBeUndefined()
    expect(sdkLanguageFromPath('/pr-cms-7011/changelog/sdk/python/')).toBeUndefined()
    expect(sdkLanguageFromPath('/docs/user-guide/quickstart/python/')).toBe('python')
  })

  it('reads the stream page a release page belongs to', () => {
    expect(changelogReleaseStreamPath('/changelog/sdk/rust-v0.1.0/')).toBe('/changelog/sdk/rust/')
    expect(changelogReleaseStreamPath('/changelog/box/v0.4.1/')).toBe('/changelog/box/')
    expect(changelogReleaseStreamPath('/changelog/sdk/python/')).toBeUndefined()
  })

  it('leaves a page alone when the URL already belongs to it', () => {
    const python = { sdk: 'sdk', language: 'python' } as const
    expect(changelogRedirectTarget(null, '', '')).toBeUndefined()
    expect(changelogRedirectTarget(python, '?area=model&q=retry', '#sdk-python-v1.69.0')).toBeUndefined()
    expect(changelogRedirectTarget({ sdk: 'box' }, '', '#box-v0.4.1')).toBeUndefined()
  })

  it('sends an old ?sdk= link from the Overview to the product page, keeping the filters', () => {
    expect(changelogRedirectTarget(null, '?sdk=box', '')).toBe('/changelog/box/')
    expect(changelogRedirectTarget(null, '?sdk=harness&area=model', '')).toBe('/changelog/harness/?area=model')
    expect(changelogRedirectTarget(null, '?sdk=toString', '')).toBe('/changelog/')
    expect(changelogRedirectTarget(null, '?area=model,tool', '')).toBe('/changelog/sdk/?area=model%2Ctool')
    expect(changelogRedirectTarget(null, '?q=retry', '')).toBe('/changelog/sdk/?q=retry')
  })

  it('sends a release anchor to the page of its stream', () => {
    const python = { sdk: 'sdk', language: 'python' } as const
    expect(changelogRedirectTarget(null, '', '#sdk-python-v1.69.0')).toBe('/changelog/sdk/python/#sdk-python-v1.69.0')
    expect(changelogRedirectTarget(null, '?sdk=harness', '#harness-rust-v0.1.0')).toBe(
      '/changelog/harness/rust/#harness-rust-v0.1.0'
    )
    expect(changelogRedirectTarget(python, '', '#sdk-rust-v0.2.0')).toBe('/changelog/sdk/rust/#sdk-rust-v0.2.0')
    expect(changelogRedirectTarget(python, '', '#evals-v1.13.2')).toBe('/changelog/evals/#evals-v1.13.2')
  })

  it('ignores malformed and unrelated anchors', () => {
    expect(changelogRedirectTarget(null, '', '#%E0')).toBeUndefined()
    expect(changelogRedirectTarget({ sdk: 'box' }, '', '#highlights')).toBeUndefined()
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
