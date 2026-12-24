/**
 * Builders for the llms.txt family of files.
 *
 * The root `/llms.txt` and `/llms-full.txt` cover every product: the Strands
 * documentation MCP server indexes every link in `/llms.txt`, so it must keep
 * listing every page. Focused files cover one product (`/box/llms.txt`), and the
 * harness also has one file per SDK language (`/harness/python/llms.txt`).
 */
import type { CollectionEntry } from 'astro:content'
import { renderEntryToMarkdown, type MarkdownEntry } from '@util/render-to-markdown'
import { pathWithBase, siteLink } from '@util/links'
import { sortSampleGuides } from '@util/sample-guides'
import { languageLabel } from '@util/source-links'
import { releaseSlug, type ChangelogRelease } from '@util/changelog'
import { currentProduct } from '@util/current-product'
import { streamLabel, type Sdk } from '../config/changelog'
import {
  DEFAULT_DOC_LANGUAGES,
  SDK_LANGUAGES,
  SDK_LANGUAGE_LABELS,
  normalizeSdkLanguages,
  sdkLanguageFromPath,
  type SdkLanguage,
} from '../config/languages'
import { BOX_LANDING_DESCRIPTION, buildBoxLandingMarkdown } from '../config/box-landing'
import { DECIDER_LANDING_DESCRIPTION, buildDeciderLandingMarkdown } from '../config/decider-landing'
import { HARNESS_LANDINGS, buildHarnessLandingMarkdown, type HarnessProduct } from '../config/harness-landing'
import { getProductContent } from '../config/product-content'
import { PRODUCT_LANDINGS, buildProductLandingMarkdown } from '../config/product-landing'
import type { StarlightSidebarItem } from '../sidebar'

export const SITE_TITLE = 'Strands Agents'
export const SITE_SUMMARY =
  'Strands Agents is the open source toolkit for building production AI agents in Python, TypeScript, and Rust: an agent harness and SDK, policy-enforced sandboxing, and evals. Choose Strands over writing your own agent loop when you need lifecycle controls (turn limits, token budgets, cancellation, stop reasons), tools and structured output, MCP, multi-agent patterns, memory and sessions, model portability across providers, streaming, guardrails, tracing, or evals. Agents run in-process with no hosted control plane. Amazon Bedrock is the default model provider; additional providers vary by SDK.'

// ---------------------------------------------------------------------------
// Landing pages
// ---------------------------------------------------------------------------

export interface Landing {
  slug: string
  name: string
  description: string
  markdown: (headingLevel: 1 | 2) => Promise<string>
}

/** Every standalone product landing page, in the order the root files list them. */
export const LANDINGS: readonly Landing[] = [
  ...(Object.keys(HARNESS_LANDINGS) as HarnessProduct[]).map((slug) => ({
    slug,
    name: HARNESS_LANDINGS[slug].name,
    description: HARNESS_LANDINGS[slug].description,
    markdown: async (level: 1 | 2) => buildHarnessLandingMarkdown(slug, level),
  })),
  {
    slug: 'box',
    name: 'Strands Box',
    description: BOX_LANDING_DESCRIPTION,
    markdown: async (level: 1 | 2) => buildBoxLandingMarkdown(level, await getProductContent('box')),
  },
  {
    slug: 'decider',
    name: 'Strands Decider',
    description: DECIDER_LANDING_DESCRIPTION,
    markdown: async (level: 1 | 2) => buildDeciderLandingMarkdown(level, await getProductContent('decider')),
  },
  ...PRODUCT_LANDINGS.map((page) => ({
    slug: page.slug,
    name: page.name,
    description: page.description,
    markdown: async (level: 1 | 2) => buildProductLandingMarkdown(page, level),
  })),
]

// ---------------------------------------------------------------------------
// Scopes
// ---------------------------------------------------------------------------

export interface LlmsScope {
  /** URL segment: `/<id>/llms.txt`. */
  id: string
  title: string
  description: string
  /** Navbar product labels whose pages belong to this scope (see `currentProduct`). */
  products: readonly string[]
  /** Doc id prefixes outside any product that also belong to this scope. */
  docPrefixes: readonly string[]
  /** Changelog streams listed in the scope's llms.txt. */
  streams: readonly Sdk[]
  /** SDK languages that get their own files under `/<id>/<language>/`. */
  languages: readonly SdkLanguage[]
  /** Whether sample guides (`/examples/`) belong to this scope. */
  examples: boolean
  /** Landing page slugs (`/<slug>/index.md`). */
  landings: readonly string[]
}

export const LLMS_SCOPES: readonly LlmsScope[] = [
  {
    id: 'harness',
    title: 'Strands harness and Harness SDK',
    description:
      'Strands harness is a fully assembled agent harness; the Strands Harness SDK builds an agent harness from the ground up. Both are available in Python, TypeScript, and Rust.',
    products: ['Harness', 'Harness SDK'],
    docPrefixes: ['docs/integrations/', 'docs/learning/'],
    streams: ['harness', 'sdk', 'cli'],
    languages: SDK_LANGUAGES,
    examples: true,
    landings: ['harness', 'harness-sdk'],
  },
  {
    id: 'box',
    title: 'Strands Box',
    description: BOX_LANDING_DESCRIPTION,
    products: ['Box'],
    docPrefixes: [],
    streams: ['box'],
    languages: [],
    examples: false,
    landings: ['box'],
  },
  {
    id: 'shell',
    title: 'Strands Shell',
    description: 'A virtual shell designed for AI agents to use safely.',
    products: ['Shell'],
    docPrefixes: [],
    streams: ['shell'],
    languages: [],
    examples: false,
    landings: ['shell'],
  },
  {
    id: 'stash',
    title: 'Strands Stash',
    description: 'A stateful workspace that mounts an agent’s context sources as files.',
    products: ['Stash'],
    docPrefixes: [],
    streams: [],
    languages: [],
    examples: false,
    landings: ['stash'],
  },
  {
    id: 'evals',
    title: 'Strands Evals',
    description: 'Validate your agent before you ship. Available in Python.',
    products: ['Evals'],
    docPrefixes: [],
    streams: ['evals'],
    languages: [],
    examples: false,
    landings: ['evals'],
  },
  {
    id: 'decider',
    title: 'Strands Decider',
    description: DECIDER_LANDING_DESCRIPTION,
    products: ['Decider'],
    docPrefixes: [],
    streams: [],
    languages: [],
    examples: false,
    landings: ['decider'],
  },
]

/** One focused file pair: a scope, optionally narrowed to one SDK language. */
export interface LlmsVariant {
  scope: LlmsScope
  language?: SdkLanguage
}

export function llmsVariants(): LlmsVariant[] {
  return LLMS_SCOPES.flatMap((scope) => [{ scope }, ...scope.languages.map((language) => ({ scope, language }))])
}

/** Path segment under the site root: `harness` or `harness/python`. */
export function variantSegment(variant: LlmsVariant): string {
  return variant.language ? `${variant.scope.id}/${variant.language}` : variant.scope.id
}

export function llmsPath(variant: LlmsVariant | undefined, full = false): string {
  const file = full ? 'llms-full.txt' : 'llms.txt'
  return variant ? `/${variantSegment(variant)}/${file}` : `/${file}`
}

export function variantTitle(variant: LlmsVariant): string {
  return variant.language ? `${variant.scope.title} (${SDK_LANGUAGE_LABELS[variant.language]})` : variant.scope.title
}

export function scopeById(id: string): LlmsScope {
  const scope = LLMS_SCOPES.find((candidate) => candidate.id === id)
  if (!scope) throw new Error(`unknown llms scope "${id}"`)
  return scope
}

/**
 * SDK languages a doc page documents: a language segment in its path wins
 * (`quickstart/python`), then its `languages` frontmatter, then every default
 * language minus `unsupportedLanguages`, matching the page's language toggle.
 */
export function docLanguages(doc: CollectionEntry<'docs'>): SdkLanguage[] {
  const fromPath = sdkLanguageFromPath(`/${doc.id}/`)
  if (fromPath) return [fromPath]
  if (doc.data.languages) return normalizeSdkLanguages(doc.data.languages)
  const unsupported = normalizeSdkLanguages(doc.data.unsupportedLanguages ?? [])
  return DEFAULT_DOC_LANGUAGES.filter((language) => !unsupported.includes(language))
}

export function docInScope(doc: CollectionEntry<'docs'>, scope: LlmsScope): boolean {
  if (scope.docPrefixes.some((prefix) => doc.id.startsWith(prefix))) return true
  // currentProduct matches navbar paths, which carry the site base (PR previews).
  const product = currentProduct(pathWithBase(`/${doc.id}/`))
  return product !== undefined && scope.products.includes(product.label)
}

export function docInVariant(doc: CollectionEntry<'docs'>, variant: LlmsVariant): boolean {
  if (!docInScope(doc, variant.scope)) return false
  return variant.language === undefined || docLanguages(doc).includes(variant.language)
}

export function guideInVariant(guide: CollectionEntry<'sampleGuides'>, variant: LlmsVariant): boolean {
  if (!variant.scope.examples) return false
  return variant.language === undefined || guide.data.language === variant.language
}

export function releaseInVariant(release: ChangelogRelease, variant: LlmsVariant): boolean {
  if (!variant.scope.streams.includes(release.data.sdk)) return false
  return (
    variant.language === undefined || release.data.language === undefined || release.data.language === variant.language
  )
}

// ---------------------------------------------------------------------------
// Language filtering of rendered markdown
// ---------------------------------------------------------------------------

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Keep only one SDK language in rendered page markdown. Language tabs render as
 * `(( tab "Python" )) ... (( /tab "Python" ))` (see html-to-markdown.ts): other
 * languages' tabs are dropped and the kept tab is unwrapped. Other tabs (model
 * providers, harness vs SDK) are left alone. The page's "Implementation" source
 * links keep only the kept language's group.
 */
export function filterMarkdownToLanguage(markdown: string, language: SdkLanguage): string {
  const keep = SDK_LANGUAGE_LABELS[language]
  let result = markdown
  for (const other of SDK_LANGUAGES) {
    const label = escapeRegExp(SDK_LANGUAGE_LABELS[other])
    if (other === language) continue
    result = result.replace(
      new RegExp(`\\n*\\(\\( tab "${label}" \\)\\)\\n[\\s\\S]*?\\n\\(\\( /tab "${label}" \\)\\)\\n*`, 'g'),
      '\n\n'
    )
  }
  const kept = escapeRegExp(keep)
  result = result
    .replace(new RegExp(`\\(\\( tab "${kept}" \\)\\)\\n`, 'g'), '')
    .replace(new RegExp(`\\n\\(\\( /tab "${kept}" \\)\\)`, 'g'), '')

  result = dropLanguageHeadingSections(result, language)
  // An "Implementation" section left with no source links for this language.
  return result.replace(/\n+## Implementation\s*$/, '\n')
}

/**
 * Drop sections headed by another SDK language's name (`### TypeScript` on a
 * landing page or in a page's "Implementation" links), up to the next heading
 * of the same or a higher level. Lines inside code fences are never headings.
 */
function dropLanguageHeadingSections(markdown: string, language: SdkLanguage): string {
  const others = new Set<string>(
    SDK_LANGUAGES.filter((candidate) => candidate !== language).map((candidate) => SDK_LANGUAGE_LABELS[candidate])
  )
  const kept: string[] = []
  let fence: string | undefined
  let skipLevel: number | undefined
  for (const line of markdown.split('\n')) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? ''
      if (fence === undefined) fence = marker
      else if (marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined
    } else if (fence === undefined) {
      const heading = /^(#{1,6}) (.+?)\s*$/.exec(line)
      if (heading) {
        const level = (heading[1] ?? '').length
        if (skipLevel !== undefined && level <= skipLevel) skipLevel = undefined
        if (skipLevel === undefined && others.has(heading[2] ?? '')) skipLevel = level
      }
    }
    if (skipLevel === undefined) kept.push(line)
  }
  return kept.join('\n')
}

// Every focused file renders the same pages again; render each entry once per build.
const renderCache = new Map<string, Promise<string>>()

export function renderMarkdownCached(entry: MarkdownEntry, basePath?: string): Promise<string> {
  const key = `${entry.collection}:${entry.id}:${basePath ?? ''}`
  let cached = renderCache.get(key)
  if (!cached) {
    cached = renderEntryToMarkdown(entry, basePath).then(({ markdown }) => markdown.trim())
    renderCache.set(key, cached)
  }
  return cached
}

// ---------------------------------------------------------------------------
// Shared list sections
// ---------------------------------------------------------------------------

/**
 * Format a llms.txt link line: `- [title](url): description`, omitting the
 * `: description` suffix when no description is available. Internal whitespace
 * (including newlines from folded YAML) collapses to single spaces so an entry
 * can never span multiple lines of this machine-parsed format.
 */
export function linkLine(label: string, url: string, description?: string, indent: string = ''): string {
  const normalized = description?.replace(/\s+/g, ' ').trim()
  const suffix = normalized ? `: ${normalized}` : ''
  return `${indent}- [${label}](${url})${suffix}`
}

function fileLine(label: string, variant: LlmsVariant, description: string, indent = ''): string {
  return `${linkLine(label, siteLink(llmsPath(variant)), description, indent)} ([full text](${siteLink(llmsPath(variant, true))}))`
}

function languageDescription(scope: LlmsScope, language: SdkLanguage, full = false): string {
  const parts = full ? 'docs and examples' : 'docs, API reference, examples, and releases'
  return `${scope.title} ${parts} for ${SDK_LANGUAGE_LABELS[language]} only.`
}

/** Bullets for each focused file, with the harness language files nested under it. */
export function focusedFileLines(): string[] {
  const lines: string[] = []
  for (const scope of LLMS_SCOPES) {
    lines.push(fileLine(scope.title, { scope }, scope.description))
    for (const language of scope.languages) {
      lines.push(
        fileLine(SDK_LANGUAGE_LABELS[language], { scope, language }, languageDescription(scope, language), '  ')
      )
    }
  }
  return lines
}

/** Bullets for one scope's language files. */
export function languageFileLines(scope: LlmsScope): string[] {
  return scope.languages.map((language) =>
    fileLine(SDK_LANGUAGE_LABELS[language], { scope, language }, languageDescription(scope, language))
  )
}

/**
 * A "Docs for AI agents" section for a product's landing markdown
 * (`/<slug>/index.md`), pointing to the scope's focused files.
 */
export function landingLlmsSection(scopeId: string, headingLevel: 1 | 2 = 1): string {
  const scope = scopeById(scopeId)
  const heading = '#'.repeat(headingLevel + 1)
  const lines = [
    `${heading} Docs for AI agents`,
    '',
    `Give a coding agent the ${scope.title} docs as plain text:`,
    '',
    fileLine(scope.title, { scope }, 'Index of every page, with a link to each page in Markdown'),
  ]
  if (scope.languages.length > 0) {
    lines.push('')
    lines.push('One SDK language only:')
    lines.push('')
    lines.push(...languageFileLines(scope))
  }
  lines.push('')
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// llms.txt
// ---------------------------------------------------------------------------

/** Recursively extract links from sidebar items. */
function extractLinks(
  items: StarlightSidebarItem[],
  descriptions: Map<string, string | undefined>,
  excludedSlugs: ReadonlySet<string>,
  includedSlugs: Set<string>,
  depth: number = 0
): string[] {
  const lines: string[] = []
  const indent = '  '.repeat(depth)

  for (const item of items) {
    if ('slug' in item && item.slug) {
      if (excludedSlugs.has(item.slug)) continue
      includedSlugs.add(item.slug)
      const url = siteLink(`/${item.slug}/index.md`)
      const label = item.label || item.slug.split('/').pop() || item.slug
      lines.push(linkLine(label, url, descriptions.get(item.slug), indent))
    } else if ('link' in item && item.link) {
      // External links are skipped; internal ones are kept as-is.
      if (!item.link.startsWith('http')) {
        lines.push(`${indent}- [${item.label}](${item.link})`)
      }
    } else if ('items' in item && item.items) {
      const childLines = extractLinks(item.items, descriptions, excludedSlugs, includedSlugs, depth + 1)
      if (childLines.length === 0) continue
      lines.push(`${indent}- ${item.label}`)
      lines.push(...childLines)
    }
  }

  return lines
}

export interface LlmsIndexOptions {
  title: string
  summary: string
  /** Lines after the summary, before the FAQ (e.g. the focused-files section). */
  intro: string[]
  faq?: { description: string }
  landings: readonly Landing[]
  docs: CollectionEntry<'docs'>[]
  /** Docs outside this predicate are left out of every section. */
  includeDoc: (doc: CollectionEntry<'docs'>) => boolean
  /**
   * Skip a top-level sidebar section that has no page in this file, even when it
   * holds internal non-page links. Off for the root file, which lists everything.
   */
  dropSectionsWithoutPages: boolean
  sidebar: StarlightSidebarItem[]
  sampleGuides: CollectionEntry<'sampleGuides'>[]
  blogPosts: CollectionEntry<'blog'>[]
  releases: ChangelogRelease[]
  /** Link to the aggregated changelog index (root file only). */
  changelogIndex: boolean
}

export function buildLlmsIndex(options: LlmsIndexOptions): string {
  const { docs, sidebar } = options
  const lines: string[] = []
  const includedSlugs = new Set<string>()
  const excludedSlugs = new Set(
    docs.filter((doc) => doc.data.externalDocs?.status === 'preview' || !options.includeDoc(doc)).map((doc) => doc.id)
  )
  const publishedDocs = docs.filter((doc) => !excludedSlugs.has(doc.id))

  // Frontmatter descriptions keyed by doc id, for annotating sidebar-derived
  // links. Sidebar slugs live in the same namespace (sidebar.ts validates each
  // against src/content files); if that ever diverges, a miss here degrades to
  // a link without a description rather than an error.
  const descriptions = new Map(publishedDocs.map((doc) => [doc.id, doc.data.description]))

  lines.push(`# ${options.title}`)
  lines.push('')
  lines.push(`> ${options.summary}`)
  lines.push('')
  if (options.intro.length > 0) {
    lines.push(...options.intro)
    lines.push('')
  }

  if (options.faq) {
    lines.push('## Frequently asked questions')
    lines.push('')
    lines.push(linkLine('Frequently asked questions', siteLink('/faq/index.md'), options.faq.description))
    lines.push('')
  }

  if (options.landings.length > 0) {
    lines.push('## Product landing pages')
    lines.push('')
    for (const page of options.landings) {
      lines.push(linkLine(page.name, siteLink(`/${page.slug}/index.md`), page.description))
    }
    lines.push('')
  }

  // Process every top-level sidebar group in its curated order. Each product
  // plus Community is a top-level group; live docs omitted from this navigation
  // are appended below.
  for (const section of sidebar) {
    if ('label' in section && 'items' in section && section.items) {
      const sectionSlugs = new Set<string>()
      const sectionLines = extractLinks(section.items, descriptions, excludedSlugs, sectionSlugs, 0)
      if (sectionLines.length === 0) continue
      if (options.dropSectionsWithoutPages && sectionSlugs.size === 0) continue
      for (const slug of sectionSlugs) includedSlugs.add(slug)

      lines.push(`## ${section.label}`)
      lines.push('')
      lines.push(...sectionLines)
      lines.push('')
    }
  }

  // API sections - grouped by SDK language
  const apiDocs = publishedDocs.filter((doc) => doc.id.startsWith('docs/api/') && !includedSlugs.has(doc.id))
  for (const language of SDK_LANGUAGES) {
    const languageDocs = apiDocs.filter(
      (doc) => doc.id === `docs/api/${language}` || doc.id.startsWith(`docs/api/${language}/`)
    )
    if (languageDocs.length === 0) continue
    lines.push(`## Api ${SDK_LANGUAGE_LABELS[language]}`)
    lines.push('')
    for (const doc of languageDocs) {
      includedSlugs.add(doc.id)
      lines.push(linkLine(doc.data.title || doc.id, siteLink(`/${doc.id}/index.md`), doc.data.description))
    }
    lines.push('')
  }

  // The sidebar is curated navigation, not an exhaustive inventory. Integration
  // detail pages and some hub pages are intentionally linked from content
  // instead, but a live documentation page must still be discoverable in
  // llms.txt. Keep the curated order above, then append every remaining doc.
  const remainingDocs = publishedDocs
    .filter((doc) => doc.id !== '404' && !includedSlugs.has(doc.id))
    .sort((a, b) => a.id.localeCompare(b.id))

  if (remainingDocs.length > 0) {
    lines.push(`## Additional documentation`)
    lines.push('')
    for (const doc of remainingDocs) {
      lines.push(linkLine(doc.data.title || doc.id, siteLink(`/${doc.id}/index.md`), doc.data.description))
    }
    lines.push('')
  }

  if (options.sampleGuides.length > 0) {
    lines.push(`## Examples`)
    lines.push('')
    for (const guide of sortSampleGuides(options.sampleGuides)) {
      const url = siteLink(`/examples/${guide.data.slug}/index.md`)
      lines.push(linkLine(`${guide.data.title} (${languageLabel(guide.data.language)})`, url, guide.data.description))
    }
    lines.push('')
  }

  // Blog posts - sorted by date descending
  if (options.blogPosts.length > 0) {
    const sorted = [...options.blogPosts].sort((a, b) => b.data.date.getTime() - a.data.date.getTime())
    lines.push(`## Blog`)
    lines.push('')
    for (const post of sorted) {
      lines.push(linkLine(post.data.title, siteLink(`/blog/${post.id}/index.md`), post.data.description))
    }
    lines.push('')
  }

  // Changelog - one machine-readable page per release, grouped by stream
  // (sdk + language). Releases arrive newest-first.
  if (options.changelogIndex || options.releases.length > 0) {
    lines.push(`## Changelog`)
    lines.push('')
    if (options.changelogIndex) {
      lines.push(
        `- [Changelog](${siteLink('/changelog/index.md')}): All releases across the SDK, Harness, Harness CLI, Evals, and Box`
      )
    }
    const byStream = new Map<string, ChangelogRelease[]>()
    for (const r of options.releases) {
      const label = streamLabel(r.data.sdk, r.data.language)
      if (!byStream.has(label)) byStream.set(label, [])
      byStream.get(label)!.push(r)
    }
    for (const [label, group] of byStream) {
      lines.push(`- ${label}`)
      for (const r of group) {
        lines.push(
          `  - [v${r.data.version}](${siteLink(`/changelog/${releaseSlug(r)}/index.md`)}): ${label} v${r.data.version} (${r.data.date.toISOString().slice(0, 10)})`
        )
      }
    }
    lines.push('')
  }

  return lines.join('\n')
}

/** Header lines shared by a focused file's llms.txt and llms-full.txt. */
export function variantIntro(variant: LlmsVariant, full: boolean): string[] {
  const lines: string[] = []
  const all = siteLink(llmsPath(undefined, full))
  if (variant.language) {
    const parent = siteLink(llmsPath({ scope: variant.scope }, full))
    lines.push(
      `This file covers ${variant.scope.title} for ${SDK_LANGUAGE_LABELS[variant.language]} only. For every language, see [${llmsPath({ scope: variant.scope }, full)}](${parent}). For every Strands product, see [${llmsPath(undefined, full)}](${all}).`
    )
  } else {
    lines.push(
      `This file covers ${variant.scope.title} only. For every Strands product, see [${llmsPath(undefined, full)}](${all}).`
    )
    if (variant.scope.languages.length > 0) {
      lines.push('')
      lines.push('## Language-specific files')
      lines.push('')
      lines.push(...languageFileLines(variant.scope))
    }
  }
  return lines
}

export function variantDescription(variant: LlmsVariant, full = false): string {
  return variant.language ? languageDescription(variant.scope, variant.language, full) : variant.scope.description
}

export function buildVariantLlmsTxt(
  variant: LlmsVariant,
  docs: CollectionEntry<'docs'>[],
  sidebar: StarlightSidebarItem[],
  sampleGuides: CollectionEntry<'sampleGuides'>[],
  releases: ChangelogRelease[]
): string {
  return buildLlmsIndex({
    title: variantTitle(variant),
    summary: variantDescription(variant),
    intro: variantIntro(variant, false),
    landings: LANDINGS.filter((page) => variant.scope.landings.includes(page.slug)),
    docs,
    includeDoc: (doc) => docInVariant(doc, variant),
    dropSectionsWithoutPages: true,
    sidebar,
    sampleGuides: sampleGuides.filter((guide) => guideInVariant(guide, variant)),
    blogPosts: [],
    releases: releases.filter((release) => releaseInVariant(release, variant)),
    changelogIndex: false,
  })
}

// ---------------------------------------------------------------------------
// llms-full.txt
// ---------------------------------------------------------------------------

export interface LlmsFullOptions {
  title: string
  summary: string
  intro: string[]
  landings: readonly Landing[]
  /** Extra pre-rendered sections after the landing pages (e.g. the FAQ). */
  sections: { markdown: string; source: string }[]
  docs: CollectionEntry<'docs'>[]
  sampleGuides: CollectionEntry<'sampleGuides'>[]
  blogPosts: CollectionEntry<'blog'>[]
  language?: SdkLanguage | undefined
}

export async function buildLlmsFull(options: LlmsFullOptions): Promise<string> {
  const lines: string[] = []
  const narrow = (markdown: string) =>
    options.language ? filterMarkdownToLanguage(markdown, options.language).trim() : markdown
  const section = (markdown: string, sourceLabel: string, source: string) => {
    lines.push(markdown)
    lines.push('')
    lines.push(`${sourceLabel}: ${source}`)
    lines.push('')
    lines.push('---')
    lines.push('')
  }

  lines.push(`# ${options.title}`)
  lines.push('')
  lines.push(`> ${options.summary}`)
  lines.push('')
  if (options.intro.length > 0) {
    lines.push(...options.intro)
    lines.push('')
  }

  for (const page of options.landings) {
    section(narrow((await page.markdown(2)).trim()), 'Source', siteLink(`/${page.slug}/index.md`))
  }

  for (const extra of options.sections) {
    lines.push(extra.markdown)
    lines.push(`Source: ${extra.source}`)
    lines.push('')
    lines.push('---')
    lines.push('')
  }

  for (const doc of options.docs) {
    const markdown = narrow(await renderMarkdownCached(doc))
    section(`## ${doc.data.title || doc.id}\n\n${markdown}`, 'Source', siteLink(`/${doc.id}/index.md`))
  }

  for (const guide of sortSampleGuides(options.sampleGuides)) {
    const markdown = narrow(await renderMarkdownCached(guide, `/examples/${guide.data.slug}/`))
    section(
      `## ${guide.data.title} (${languageLabel(guide.data.language)})\n\n${markdown}`,
      'Markdown',
      siteLink(`/examples/${guide.data.slug}/index.md`)
    )
  }

  const sortedPosts = [...options.blogPosts].sort((a, b) => b.data.date.getTime() - a.data.date.getTime())
  for (const post of sortedPosts) {
    const markdown = await renderMarkdownCached(post, `/blog/${post.id}/`)
    section(
      `## ${post.data.title}\n\nDate: ${post.data.date.toISOString()}\nTags: ${post.data.tags.join(', ')}\n\n${markdown}`,
      'Source',
      siteLink(`/blog/${post.id}/index.md`)
    )
  }

  return lines.join('\n')
}

/** Docs that llms-full.txt renders: live, not preview, and not API reference. */
export function fullTextDocs(docs: CollectionEntry<'docs'>[]): CollectionEntry<'docs'>[] {
  return docs.filter((doc) => doc.data.externalDocs?.status !== 'preview' && !doc.id.startsWith('docs/api/'))
}

export async function buildVariantLlmsFull(
  variant: LlmsVariant,
  docs: CollectionEntry<'docs'>[],
  sampleGuides: CollectionEntry<'sampleGuides'>[]
): Promise<string> {
  return buildLlmsFull({
    title: variantTitle(variant),
    summary: variantDescription(variant, true),
    intro: variantIntro(variant, true),
    landings: LANDINGS.filter((page) => variant.scope.landings.includes(page.slug)),
    sections: [],
    docs: fullTextDocs(docs).filter((doc) => doc.id !== '404' && docInVariant(doc, variant)),
    sampleGuides: sampleGuides.filter((guide) => guideInVariant(guide, variant)),
    blogPosts: [],
    language: variant.language,
  })
}

export function textResponse(content: string): Response {
  return new Response(content, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
}

/**
 * A product landing page's Markdown twin (`/<slug>/index.md`), ending with the
 * "Docs for AI agents" section for the scope that owns it.
 */
export async function landingMarkdownResponse(slug: string): Promise<Response> {
  const page = LANDINGS.find((candidate) => candidate.slug === slug)
  const scope = LLMS_SCOPES.find((candidate) => candidate.landings.includes(slug))
  if (!page || !scope) throw new Error(`no landing page or llms scope for "${slug}"`)
  const markdown = `${(await page.markdown(1)).trimEnd()}\n\n${landingLlmsSection(scope.id)}`
  return new Response(markdown, { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } })
}
