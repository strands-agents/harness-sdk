import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  isMultiLanguagePage,
  pageLanguageAvailability,
  sdkLanguageFromPath,
  showLanguageSupportAside,
} from '../src/util/multi-language-pages'

describe('isMultiLanguagePage', () => {
  it.each([
    '/',
    '/harness/',
    '/harness-sdk/',
    '/shell/',
    '/evals/',
    '/docs/user-guide/harness/',
    '/docs/user-guide/sdk/quickstart/python/',
    '/docs/user-guide/build-with-ai/',
    '/docs/user-guide/migrate/langgraph/',
    '/docs/user-guide/shell/configuration/',
    '/docs/user-guide/evals-sdk/quickstart/',
    '/docs/api/typescript/Agent/',
    '/examples/',
    '/examples/typescript/agent-application/',
    '/integrations/',
    '/docs/integrations/tools/strands-sql/',
    '/docs/learning/how-agents-really-work/',
    '/docs/contribute/contributing/core-sdk/',
  ])('counts %s as a multi-language page', (path) => {
    expect(isMultiLanguagePage(path)).toBe(true)
  })

  it.each([
    '/box/',
    '/faq/',
    '/careers/',
    '/blog/',
    '/blog/tags/rust/',
    '/changelog/sdk/python/',
    '/docs/user-guide/box/reference/python/',
    '/docs/user-guide/stash/overview/',
    '/docs/user-guide/strands-decider/quickstart/',
    '/docs/labs/',
  ])('does not count %s as a multi-language page', (path) => {
    expect(isMultiLanguagePage(path)).toBe(false)
  })

  it('does not treat a shared prefix as the same section', () => {
    expect(isMultiLanguagePage('/docs/user-guide/sdk-other/')).toBe(false)
    expect(isMultiLanguagePage('/examplesx/')).toBe(false)
  })
})

describe('sdkLanguageFromPath', () => {
  afterEach(() => vi.unstubAllEnvs())

  it.each([
    '/docs/user-guide/box/reference/python/',
    '/blog/tags/rust/',
    '/blog/tags/typescript/',
    '/docs/user-guide/stash/python/',
    '/changelog/sdk/python/',
  ])('gives %s no page language', (path) => {
    expect(sdkLanguageFromPath(path)).toBeUndefined()
  })

  it('reads the language of SDK pages with or without the preview base', () => {
    expect(sdkLanguageFromPath('/docs/user-guide/sdk/quickstart/python/')).toBe('python')
    vi.stubEnv('BASE_URL', '/pr-cms-42/')
    for (const prefix of ['', '/pr-cms-42']) {
      expect(sdkLanguageFromPath(`${prefix}/docs/user-guide/sdk/quickstart/python/`)).toBe('python')
      expect(sdkLanguageFromPath(`${prefix}/examples/typescript/agent-application/`)).toBe('typescript')
      expect(sdkLanguageFromPath(`${prefix}/docs/api/rust/`)).toBe('rust')
      expect(sdkLanguageFromPath(`${prefix}/docs/user-guide/box/reference/python/`)).toBeUndefined()
      expect(isMultiLanguagePage(`${prefix}/`)).toBe(true)
    }
  })
})

describe('language frontmatter outside multi-language pages', () => {
  it('never hides the body, whatever the page declares', () => {
    for (const language of ['python', 'typescript', 'rust'] as const) {
      expect(pageLanguageAvailability('/docs/labs/probe/', language, ['python'], ['rust'])).toBe('available')
    }
    expect(pageLanguageAvailability('/docs/user-guide/sdk/probe/', 'rust', ['python'], ['rust'])).toBe('unsupported')
  })

  it('shows the language support aside only on multi-language pages without a route language', () => {
    expect(showLanguageSupportAside('/docs/labs/probe/', ['Python'])).toBe(false)
    expect(showLanguageSupportAside('/docs/user-guide/box/reference/python/', ['Python'])).toBe(false)
    expect(showLanguageSupportAside('/docs/user-guide/shell/configuration/', undefined, ['Rust'])).toBe(true)
    expect(showLanguageSupportAside('/docs/user-guide/sdk/quickstart/python/', ['Python'])).toBe(false)
    expect(showLanguageSupportAside('/docs/user-guide/shell/configuration/')).toBe(false)
  })
})
