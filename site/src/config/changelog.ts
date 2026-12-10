export type Sdk = 'sdk' | 'harness' | 'cli' | 'evals' | 'box' | 'shell'
export type Language = 'python' | 'typescript' | 'rust'
export type PackageRegistryLabel = 'PyPI' | 'npm' | 'crates.io' | 'Package'

export const LANGUAGE_META: Record<Language, { label: string; short: string }> = {
  python: { label: 'Python', short: 'Py' },
  typescript: { label: 'TypeScript', short: 'TS' },
  rust: { label: 'Rust', short: 'Rs' },
}

// Key order is the order of the product toggle; the first is the default.
// An empty `languages` marks a product with no language streams (one stream).
export const SDK_META: Record<Sdk, { label: string; languages: Language[] }> = {
  sdk: { label: 'SDK', languages: ['python', 'typescript', 'rust'] },
  harness: { label: 'Harness', languages: ['python', 'typescript', 'rust'] },
  cli: { label: 'Harness CLI', languages: [] },
  evals: { label: 'Evals', languages: ['python'] },
  box: { label: 'Box', languages: [] },
  shell: { label: 'Shell', languages: [] },
}

/**
 * Release stream for each navbar product, used by the docs footer to show the
 * release of the product being read. Every product label needs an entry (a
 * test enforces it); `null` marks a product with no release stream yet, which
 * shows no release. The `cli` stream has no docs product of its own, so it
 * surfaces only on the changelog.
 */
export const PRODUCT_RELEASE_STREAM: Record<string, Sdk | null> = {
  Harness: 'harness',
  'Harness SDK': 'sdk',
  Shell: 'shell',
  Box: 'box',
  Stash: null,
  Evals: 'evals',
  Decider: null,
}

function isSdk(value: string): value is Sdk {
  return Object.hasOwn(SDK_META, value)
}

/** A changelog page: a product, plus a language for products with per-language streams. */
export interface ChangelogStream {
  sdk: Sdk
  language?: Language | undefined
}

/**
 * Changelog page of a product, without the site base. For a product with
 * per-language streams this page forwards to one of its language pages.
 */
export function changelogProductPath(sdk: Sdk): string {
  return `/changelog/${sdk}/`
}

/** Page of one language stream (`/changelog/sdk/python/`), or the product page when it has one stream. */
export function changelogStreamPath(sdk: Sdk, language?: string): string {
  const own = SDK_META[sdk].languages.find((candidate) => candidate === language)
  return own && hasLanguageStreams(sdk) ? `/changelog/${sdk}/${own}/` : changelogProductPath(sdk)
}

/** Every changelog stream in sidebar order: each language of SDK and Harness, then one per other product. */
export function changelogStreams(): ChangelogStream[] {
  return (Object.keys(SDK_META) as Sdk[]).flatMap((sdk) =>
    hasLanguageStreams(sdk) ? SDK_META[sdk].languages.map((language) => ({ sdk, language })) : [{ sdk }]
  )
}

/** The language stream a path such as `/changelog/sdk/python/` shows, without the site base. */
export function changelogLanguageRoute(path: string): ChangelogStream | undefined {
  const [, sdk, language] = /^\/changelog\/([a-z]+)\/([a-z]+)\/$/.exec(path) ?? []
  if (!sdk || !isSdk(sdk) || !hasLanguageStreams(sdk)) return undefined
  const own = SDK_META[sdk].languages.find((candidate) => candidate === language)
  return own ? { sdk, language: own } : undefined
}

/** Product and language of a release anchor such as `harness-python-v0.4.0` or `evals-v1.13.2`. */
function streamFromAnchor(hash: string): ChangelogStream | undefined {
  let id: string
  try {
    id = decodeURIComponent(hash.replace(/^#/, ''))
  } catch {
    return undefined
  }
  const sdk = (Object.keys(SDK_META) as Sdk[]).find((s) => id.startsWith(`${s}-`) && /-v\d/.test(id))
  if (!sdk) return undefined
  const language = SDK_META[sdk].languages.find((l) => id.startsWith(`${sdk}-${l}-v`))
  return { sdk, language }
}

function onPage(current: ChangelogStream | null, stream: ChangelogStream): boolean {
  if (!current || stream.sdk !== current.sdk) return false
  return !current.language || !stream.language || stream.language === current.language
}

/**
 * Where a changelog URL belongs, without the site base, or undefined when it
 * belongs on the current page. `current` is the stream the page shows, or null
 * on the Overview. A release anchor for another stream goes to that stream's
 * page; the `?sdk=` parameter older links use goes to that product's page and
 * is otherwise dropped; an Overview link with SDK filters (`?area=`, `?q=`)
 * goes to the SDK page. Other query parameters and the anchor are kept.
 */
export function changelogRedirectTarget(
  current: ChangelogStream | null,
  search: string,
  hash: string
): string | undefined {
  const params = new URLSearchParams(search)
  const requested = params.get('sdk')
  const anchor = streamFromAnchor(hash)
  const here = current ? changelogStreamPath(current.sdk, current.language) : '/changelog/'
  let target: string | undefined
  if (anchor && !onPage(current, anchor)) target = changelogStreamPath(anchor.sdk, anchor.language)
  else if (requested !== null && isSdk(requested) && requested !== current?.sdk)
    target = changelogProductPath(requested)
  else if (requested !== null) target = here
  // Before the Overview, /changelog/ was the SDK feed, so its filters mean SDK releases.
  else if (!current && (params.has('area') || params.has('q'))) target = changelogProductPath('sdk')
  if (!target) return undefined
  params.delete('sdk')
  const query = params.toString()
  return target + (query ? `?${query}` : '') + hash
}

/** Products released as separate per-language streams; only these carry `language`. */
export function hasLanguageStreams(sdk: Sdk): boolean {
  return SDK_META[sdk].languages.length > 1
}

/** Language encoded by a release anchor when that product has per-language streams. */
export function languageForReleaseAnchor(sdk: Sdk, language: string | undefined): Language | undefined {
  if (!hasLanguageStreams(sdk)) return undefined
  return SDK_META[sdk].languages.find((candidate) => candidate === language)
}

/** Registry label shown next to a release package link. */
export function packageRegistryLabel(language: Language | undefined, packageUrl: string): PackageRegistryLabel {
  if (language === 'python') return 'PyPI'
  if (language === 'typescript') return 'npm'
  if (language === 'rust') return 'crates.io'
  if (packageUrl.includes('pypi.org')) return 'PyPI'
  if (packageUrl.includes('npmjs.com')) return 'npm'
  if (packageUrl.includes('crates.io')) return 'crates.io'
  return 'Package'
}

// The site-wide language preference key + default live in
// util/language-preference.ts (shared with LanguageToggle and the landing page).

/**
 * Canonical human label for a release stream, e.g. "SDK Python", "Harness CLI".
 * Single source so the detail page, markdown endpoints, RSS, and llms.txt don't
 * each hand-roll it (they previously drifted between "Strands harness Python" and
 * "Strands harness (python)").
 */
export function streamLabel(sdk: Sdk, language?: Language): string {
  return [SDK_META[sdk].label, language ? LANGUAGE_META[language].label : ''].filter(Boolean).join(' ')
}

// Package-registry URL construction lives in the devtools changelog-release-pr
// action (the producer of `packageUrl` frontmatter) — not duplicated here.
