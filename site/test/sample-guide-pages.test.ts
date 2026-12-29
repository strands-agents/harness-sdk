import { readFileSync } from 'node:fs'
import path from 'node:path'
import { getCollection } from 'astro:content'
import { parse } from 'node-html-parser'
import { beforeAll, describe, expect, it } from 'vitest'
import { SAMPLE_LANGUAGES, type SampleLanguage } from '../src/config/samples'
import { DEFAULT_LANGUAGE_LABEL, LANGUAGE_STORAGE_KEY } from '../src/util/language-preference'
import { pathWithBase } from '../src/util/links'
import {
  buildSampleGuideSidebar,
  groupSampleGuideCategories,
  groupSampleGuideFamilies,
  groupSampleGuideWorkshops,
  isSampleGuidePath,
  sampleGuideKind,
  sampleGuideLanguageFromPath,
  sampleGuidePath,
  sampleGuideSwitchPath,
  sampleGuideWorkshopForGuide,
  sampleGuideWorkshopLesson,
  sampleGuideWorkshopSummary,
  sampleWorkshopGuideSequence,
  sortSampleGuides,
  standaloneSampleGuides,
  type SampleGuideEntry,
  type SampleGuideKind,
} from '../src/util/sample-guides'
import { languageLabel } from '../src/util/source-links'

let guides: SampleGuideEntry[]

type FamilyMetadataFixture = NonNullable<SampleGuideEntry['data']['familyMetadata']>
type WorkshopLessonReferenceFixture = NonNullable<SampleGuideEntry['data']['workshopLesson']>

interface GuideFixtureOptions {
  catalogMode?: 'legacy' | 'curated'
  guideKind?: SampleGuideKind
  family?: string
  category?: string
  categoryLabel?: string
  collection?: { id: string; label: string; description?: string; order: number }
  familyMetadata?: FamilyMetadataFixture
  workshopLesson?: WorkshopLessonReferenceFixture
  sourceUrl?: string
  title?: string
  description?: string
}

function guideFixture(
  slug: string,
  language: SampleLanguage,
  order: number,
  options: GuideFixtureOptions = {}
): SampleGuideEntry {
  const catalogMode = options.catalogMode ?? 'curated'
  return {
    id: slug,
    collection: 'sampleGuides',
    data: {
      catalogMode,
      guideKind: options.guideKind ?? (options.familyMetadata ? 'workshop-overview' : 'sample'),
      title: options.title ?? slug,
      description: options.description ?? `${slug} description`,
      slug,
      language,
      category: options.category ?? 'learn',
      categoryLabel: options.categoryLabel ?? 'Learn',
      collection: options.collection,
      docs: [],
      family: options.family,
      familyMetadata: options.familyMetadata,
      workshopLesson: options.workshopLesson,
      sourceUrl: options.sourceUrl ?? `https://github.com/strands-agents/samples/tree/commit/${slug}`,
      order,
    },
  } as SampleGuideEntry
}

const workshopLessons = [
  {
    id: 'first-agent',
    section: 'Agent fundamentals',
    title: 'Create your first agent',
    description: 'Configure a minimal agent.',
    checkpoint: 'The agent responds using its system prompt.',
    implementation: 'assembly',
    sources: {
      python: { path: '01_first_agent.py', run: 'python 01_first_agent.py' },
      typescript: { path: 'src/01_first_agent.ts', run: 'npm run lesson:1' },
      rust: { path: 'examples/first_agent.rs', run: 'cargo run --example first_agent' },
    },
  },
  {
    id: 'add-a-tool',
    section: 'Build the application',
    title: 'Add a tool',
    description: 'Give the agent one capability.',
    checkpoint: 'The agent returns the known order fixture.',
    implementation: 'assembly',
    sources: {
      python: { path: '02_add_a_tool.py', run: 'python 02_add_a_tool.py' },
      typescript: { path: 'src/02_add_a_tool.ts', run: 'npm run lesson:2' },
      rust: { path: 'examples/add_a_tool.rs', run: 'cargo run --example add_a_tool' },
    },
  },
] as const

const workshopMetadata = {
  id: 'agent-application',
  order: 0,
  kind: 'workshop',
  title: 'Build an Agent Application',
  description: 'Start with one agent and progressively turn it into an interactive application.',
  level: 'beginner',
  durationMinutes: 60,
  defaultImplementation: 'harness',
  lessons: workshopLessons,
  samples: {
    python: 'python/agent-application',
    typescript: 'typescript/agent-application',
    rust: 'rust/agent-application',
  },
} as unknown as FamilyMetadataFixture

function workshopOverview(language: SampleLanguage, order: number): SampleGuideEntry {
  return guideFixture(`${language}/agent-application`, language, order, {
    guideKind: 'workshop-overview',
    family: 'agent-application',
    familyMetadata: workshopMetadata,
    title: `Build an Agent Application (${languageLabel(language)})`,
  })
}

function workshopLesson(language: SampleLanguage, lessonIndex: number, order: number): SampleGuideEntry {
  const lesson = workshopLessons[lessonIndex]!
  const source = lesson.sources[language]
  const sampleSlug = `${language}/agent-application`
  return guideFixture(`${sampleSlug}/${lesson.id}`, language, order, {
    guideKind: 'workshop-lesson',
    family: 'agent-application',
    title: lesson.title,
    description: lesson.description,
    workshopLesson: {
      id: lesson.id,
      order: lessonIndex,
      run: source.run,
      sourcePath: source.path,
    },
    sourceUrl: `https://github.com/strands-agents/samples/blob/commit/${sampleSlug}/${source.path}`,
  })
}

function workshopFixtures(): SampleGuideEntry[] {
  return SAMPLE_LANGUAGES.flatMap((language, languageIndex) => {
    const offset = languageIndex * (workshopLessons.length + 1)
    return [
      workshopOverview(language, offset),
      ...workshopLessons.map((_, lessonIndex) => workshopLesson(language, lessonIndex, offset + lessonIndex + 1)),
    ]
  })
}

beforeAll(async () => {
  guides = sortSampleGuides(await getCollection('sampleGuides'))
})

function builtPage(guide?: SampleGuideEntry) {
  const relativePath = guide
    ? path.join('examples', guide.data.slug, 'index.html')
    : path.join('examples', 'index.html')
  return parse(readFileSync(new URL(`../dist/${relativePath}`, import.meta.url), 'utf8'))
}

function builtMarkdownPage(guide: SampleGuideEntry): string {
  const relativePath = path.join('examples', guide.data.slug, 'index.md')
  return readFileSync(new URL(`../dist/${relativePath}`, import.meta.url), 'utf8')
}

function configuredPathWithBase(value: string): string {
  const base = (process.env.ASTRO_BASE_PATH ?? '/').replace(/\/$/, '')
  const normalizedValue = value.startsWith('/') ? value : `/${value}`
  return `${base}${normalizedValue}`
}

function renderedPathWithBase(value: string): string {
  return configuredPathWithBase(value)
}

function sampleGuideHref(guide: SampleGuideEntry): string {
  return renderedPathWithBase(sampleGuidePath(guide))
}

function normalizeText(value: string | undefined): string {
  return value?.replace(/\s+/g, ' ').trim() ?? ''
}

function configuredLinks(items: unknown[]): string[] {
  return items.flatMap((item) => {
    const entry = item as { link?: string; items?: unknown[] }
    if (entry.link) return [renderedPathWithBase(entry.link)]
    return entry.items ? configuredLinks(entry.items) : []
  })
}

function expectSidebarMatchesConfig(
  page: ReturnType<typeof parse>,
  sidebar: ReturnType<typeof buildSampleGuideSidebar>
) {
  const renderedGroups = page.querySelectorAll('.sidebar-content .top-level > li > .section-group')
  expect(renderedGroups).toHaveLength(sidebar.length)

  sidebar.forEach((group, index) => {
    const rendered = renderedGroups[index]!
    expect(normalizeText(rendered.querySelector(':scope > .section-label')?.textContent)).toBe(group.label)
    expect(rendered.querySelectorAll('a').map((link) => link.getAttribute('href'))).toEqual(
      configuredLinks(group.items)
    )
  })
}

function expectLanguageToggle(
  page: ReturnType<typeof parse>,
  allGuides: SampleGuideEntry[],
  current: SampleGuideEntry
) {
  const toggle = page.querySelector('language-toggle')
  expect(toggle).not.toBeNull()
  expect(toggle?.querySelectorAll('[data-lang]').map((option) => option.getAttribute('data-lang'))).toEqual([
    'TypeScript',
    'Python',
    'Rust',
  ])

  for (const language of SAMPLE_LANGUAGES) {
    const label = languageLabel(language)
    const switchTarget = sampleGuideSwitchPath(allGuides, current.data.slug, language)
    const option = toggle?.querySelector(`[data-lang="${label}"]`)
    expect(option, `${current.id}/${language}`).not.toBeNull()
    expect(option?.hasAttribute('disabled')).toBe(current.data.language !== language && switchTarget === undefined)
    expect(option?.getAttribute('data-switch-href')).toBe(switchTarget ? renderedPathWithBase(switchTarget) : undefined)
  }
}

function expectPersistentSidebar(
  page: ReturnType<typeof parse>,
  allGuides: SampleGuideEntry[],
  currentGuide: SampleGuideEntry
): void {
  expect(page.querySelector('html[data-has-sidebar]')).not.toBeNull()
  expect(page.querySelector('.product-switcher__slug')?.textContent.trim()).toBe('/examples')

  const sidebar = buildSampleGuideSidebar(allGuides, currentGuide)
  expectSidebarMatchesConfig(page, sidebar)
  expect(
    page
      .querySelectorAll('.sidebar-content a[aria-current="page"]')
      .map((link) => link.getAttribute('href'))
      .includes(sampleGuideHref(currentGuide))
  ).toBe(true)
  expectLanguageToggle(page, allGuides, currentGuide)

  const expectedMobileHrefs = new Set(sidebar.flatMap((group) => configuredLinks(group.items)))
  const mobileHrefs = new Set(
    page.querySelectorAll('.mobile-menu__pages a').map((link) => link.getAttribute('href') ?? '')
  )
  for (const href of expectedMobileHrefs) expect(mobileHrefs.has(href), href).toBe(true)

  const workshop = sampleGuideWorkshopForGuide(allGuides, currentGuide)
  if (workshop) {
    const sequence = sampleWorkshopGuideSequence(allGuides, currentGuide)
    const currentIndex = sequence.findIndex((guide) => guide.data.slug === currentGuide.data.slug)
    const previous = currentIndex > 0 ? sampleGuideHref(sequence[currentIndex - 1]!) : undefined
    const next = currentIndex < sequence.length - 1 ? sampleGuideHref(sequence[currentIndex + 1]!) : undefined
    expect(page.querySelector('.pagination-links a[rel="prev"]')?.getAttribute('href')).toBe(previous)
    expect(page.querySelector('.pagination-links a[rel="next"]')?.getAttribute('href')).toBe(next)

    const context = page.querySelector('.sample-guide__workshop-context')
    const trailText = normalizeText(context?.querySelector('.sample-guide__workshop-trail')?.textContent)
    const lesson = sampleGuideWorkshopLesson(currentGuide, workshop)
    if (lesson) {
      expect(trailText).toContain(workshop.metadata.title)
      if (lesson.section) expect(trailText).toContain(lesson.section)
      expect(trailText).toContain(`${lesson.order + 1} / ${workshop.metadata.lessons.length}`)
      expect(trailText).not.toContain(languageLabel(currentGuide.data.language))
    } else {
      expect(trailText).not.toContain(workshop.metadata.title)
      expect(trailText).not.toContain(languageLabel(currentGuide.data.language))
      expect(trailText).toContain(`${workshop.metadata.lessons.length} lessons`)
    }
    expect(context?.querySelector('.sample-guide__workshop-source')?.getAttribute('href')).toBe(
      currentGuide.data.sourceUrl
    )
    return
  }

  const flattenedSidebarHrefs = sidebar.flatMap((group) => configuredLinks(group.items))
  const currentIndex = flattenedSidebarHrefs.indexOf(sampleGuideHref(currentGuide))
  expect(page.querySelector('.pagination-links a[rel="prev"]')?.getAttribute('href')).toBe(
    flattenedSidebarHrefs[currentIndex - 1]
  )
  expect(page.querySelector('.pagination-links a[rel="next"]')?.getAttribute('href')).toBe(
    flattenedSidebarHrefs[currentIndex + 1]
  )
  expect(page.querySelector('.sample-guide__workshop-context')).toBeNull()
}

describe('generated sample guide pages', () => {
  it('redirects /examples/ to the preferred workshop language without rendering a catalog', () => {
    const page = builtPage()

    expect(page.querySelector('#_top')?.textContent.trim()).toBe('Examples')
    expect(page.querySelector('html[data-has-sidebar]')).toBeNull()
    expect(page.querySelector('[data-pagefind-body]')).toBeNull()

    if (guides.length === 0) {
      expect(page.querySelector('[data-sample-guide-redirect]')).toBeNull()
      expect(page.textContent).toContain('Sample guides are not available in this local build.')
      expect(page.textContent).toContain('SAMPLES_SOURCE_DIR')
      return
    }

    const workshops = groupSampleGuideWorkshops(guides)
    const entryGuides = workshops[0]?.guides ?? guides.filter((guide) => sampleGuideKind(guide) !== 'workshop-lesson')
    const targetFor = (language: SampleLanguage) => {
      const guide = entryGuides.find((entry) => entry.data.language === language)
      return guide ? sampleGuideHref(guide) : undefined
    }
    const defaultTarget =
      targetFor(DEFAULT_LANGUAGE_LABEL.toLowerCase() as SampleLanguage) ?? SAMPLE_LANGUAGES.map(targetFor).find(Boolean)
    const redirect = page.querySelector('[data-sample-guide-redirect]')

    expect(redirect).not.toBeNull()
    expect(redirect?.getAttribute('data-storage-key')).toBe(LANGUAGE_STORAGE_KEY)
    expect(redirect?.getAttribute('data-default-language')).toBe(DEFAULT_LANGUAGE_LABEL)
    expect(redirect?.getAttribute('data-default-target')).toBe(defaultTarget)
    for (const language of SAMPLE_LANGUAGES) {
      expect(redirect?.getAttribute(`data-target-${language}`)).toBe(targetFor(language))
    }
    expect(redirect?.querySelector('a')?.getAttribute('href')).toBe(defaultTarget)
    expect(normalizeText(redirect?.textContent)).toContain('Opening the workshop in your preferred language.')
    expect(page.querySelector('.sample-catalog__intro')).toBeNull()
    expect(page.querySelector('[data-sample-workshop]')).toBeNull()
    expect(page.querySelector('[data-sample-category]')).toBeNull()
    expect(page.querySelectorAll('.sl-link-card')).toHaveLength(0)
  })

  it('renders every overview, lesson, and standalone guide with the right workshop context', () => {
    for (const guide of guides) {
      const page = builtPage(guide)

      expect(page.querySelector('#_top')?.textContent.trim()).toBe(guide.data.title)
      expect(page.querySelectorAll('h1'), guide.id).toHaveLength(1)
      const workshop = sampleGuideWorkshopForGuide(guides, guide)
      const lesson = sampleGuideWorkshopLesson(guide, workshop)
      const sourceLinks = workshop
        ? page.querySelectorAll('.sample-guide__workshop-source')
        : page.querySelectorAll('.sample-guide__source a')
      expect(sourceLinks[0]?.getAttribute('href')).toBe(guide.data.sourceUrl)
      expectPersistentSidebar(page, guides, guide)
      expect(page.querySelector('[data-pagefind-body]')).not.toBeNull()
      expect(page.querySelector('.sample-guide__metadata')).toBeNull()

      const workshopContext = page.querySelector('.sample-guide__workshop-context')
      expect(workshopContext?.classList.contains('sample-guide__workshop-context--overview') ?? false, guide.id).toBe(
        sampleGuideKind(guide) === 'workshop-overview'
      )
      if (sampleGuideKind(guide) === 'workshop-lesson') {
        expect(sourceLinks).toHaveLength(1)
        expect(page.querySelector('.sample-guide__workshop-header')).not.toBeNull()
        expect(page.querySelector('.sample-guide__setup')).toBeNull()
        expect(page.querySelector('.sample-guide__source')).toBeNull()
        expect(page.querySelector('.sample-guide__docs')).toBeNull()
        if (lesson?.story) {
          expect(page.querySelector('#build-it')).not.toBeNull()
          expect(page.querySelector('#run-and-verify')).not.toBeNull()
          expect(page.querySelector('#where-you-are')).toBeNull()
          expect(page.querySelector('#what-you-will-learn')).toBeNull()
          expect(page.querySelector('#study-the-implementation')).toBeNull()
        } else {
          expect(page.querySelector('#run')).not.toBeNull()
          expect(page.querySelector('#source')).not.toBeNull()
          expect(page.querySelector('#checkpoint')).not.toBeNull()
        }
      } else {
        expect(sourceLinks).toHaveLength(1)
        expect(page.querySelector('.sample-guide__source code')).toBeNull()
        if (workshop) {
          const summary = sampleGuideWorkshopSummary(workshop, guide.data.language)
          expect(normalizeText(workshopContext?.textContent)).toContain(summary.lessonLabel)
          expect(normalizeText(workshopContext?.textContent)).toContain(summary.levelLabel)
          expect(page.querySelectorAll('.sample-guide__workshop-doc')).toHaveLength(guide.data.docs.length)
          expect(page.querySelector('.sample-guide__source')).toBeNull()
          expect(page.querySelector('.sample-guide__docs')).toBeNull()
        } else {
          expect(page.querySelector('.sample-guide__workshop-header')).toBeNull()
        }
      }

      const markdownHref = page.querySelector('link[rel="alternate"][type="text/markdown"]')?.getAttribute('href')
      expect(markdownHref).toBe(configuredPathWithBase(`${sampleGuidePath(guide)}index.md`))

      const structuredData = JSON.parse(page.querySelector('script[type="application/ld+json"]')?.textContent ?? '{}')
      const breadcrumbs = structuredData['@graph']?.find(
        (item: { '@type'?: string }) => item['@type'] === 'BreadcrumbList'
      )
      expect(breadcrumbs?.itemListElement).toHaveLength(2)
      expect(breadcrumbs?.itemListElement[0]?.name).toBe('Examples')
      expect(breadcrumbs?.itemListElement[0]?.item).toMatch(/\/examples\/$/)
      expect(breadcrumbs?.itemListElement[1]?.name).toBe(guide.data.title)
      expect(breadcrumbs?.itemListElement[1]?.item).toBeUndefined()
    }
  })

  it('publishes every route as Markdown and exposes every curated guide on discovery surfaces', () => {
    const llms = readFileSync(new URL('../dist/llms.txt', import.meta.url), 'utf8')
    const llmsFull = readFileSync(new URL('../dist/llms-full.txt', import.meta.url), 'utf8')

    for (const guide of guides) {
      const rawMarkdown = builtMarkdownPage(guide)
      const sourcePath = configuredPathWithBase(`/examples/${guide.data.slug}/index.md`)
      const label = `${guide.data.title} (${languageLabel(guide.data.language)})`

      expect(rawMarkdown.trim(), guide.id).not.toBe('')
      expect(rawMarkdown, guide.id).toContain('## Upstream source')
      expect(rawMarkdown, guide.id).toContain(guide.data.sourceUrl)
      expect(llms, guide.id).toContain(`[${label}](`)
      expect(llms, guide.id).toContain(sourcePath)
      expect(llmsFull, guide.id).toContain(`## ${label}`)
      expect(llmsFull, guide.id).toContain(guide.data.sourceUrl)
      expect(llmsFull, guide.id).toContain('Markdown: ')
      expect(llmsFull, guide.id).toContain(sourcePath)
    }
  })

  it('publishes exactly the generated guide routes in the sitemap', () => {
    const sitemap = readFileSync(new URL('../dist/sitemap-0.xml', import.meta.url), 'utf8')
    const exampleRoot = configuredPathWithBase('/examples/')
    const sitemapGuidePaths = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)]
      .map((match) => new URL(match[1]!).pathname)
      .filter((pathname) => pathname.startsWith(exampleRoot) && pathname !== exampleRoot)
      .sort()

    expect(sitemapGuidePaths).toEqual(guides.map((guide) => configuredPathWithBase(sampleGuidePath(guide))).sort())
  })

  it('renders fenced code with Expressive Code', () => {
    const guide = guides.find((entry) => entry.body?.includes('```'))

    if (!guide) {
      expect(guides).toHaveLength(0)
      return
    }

    expect(builtPage(guide).querySelector('.expressive-code')).not.toBeNull()
  })

  it('compares real assembly variants without duplicating shared lesson code', () => {
    const guideForImplementation = (implementation: 'assembly' | 'sdk-extension' | 'application') =>
      guides.find((guide) => {
        if (guide.data.language !== 'python' || sampleGuideKind(guide) !== 'workshop-lesson') return false
        const workshop = sampleGuideWorkshopForGuide(guides, guide)
        return sampleGuideWorkshopLesson(guide, workshop)?.implementation === implementation
      })

    const assemblyGuide = guideForImplementation('assembly')
    const extensionGuide = guideForImplementation('sdk-extension')
    const applicationGuide = guideForImplementation('application')
    if (!assemblyGuide && !extensionGuide && !applicationGuide) return

    if (!assemblyGuide || !extensionGuide || !applicationGuide) {
      throw new Error(
        'Expected either no generated implementation variants or a complete assembly, SDK extension, and application set.'
      )
    }

    const assemblyPage = builtPage(assemblyGuide)
    const implementationTabs = assemblyPage.querySelectorAll(
      'starlight-tabs[data-sync-key="workshop-agent-implementation"]'
    )
    expect(implementationTabs).toHaveLength(2)

    for (const tabs of implementationTabs) {
      expect(tabs.getAttribute('data-sync-key')).toBe('workshop-agent-implementation')
      expect(tabs.querySelectorAll('[role="tab"]').map((tab) => normalizeText(tab.textContent))).toEqual([
        'Harness (recommended)',
        'Harness SDK (direct)',
      ])
    }

    const [codeTabs, runTabs] = implementationTabs
    const implementationCode = codeTabs!
      .querySelectorAll('button[data-code]')
      .map((button) => button.getAttribute('data-code'))
    expect(implementationCode).toHaveLength(2)
    expect(new Set(implementationCode).size).toBe(2)

    const implementationSources = codeTabs!
      .querySelectorAll('[role="tabpanel"] a')
      .map((link) => link.getAttribute('href'))
      .filter((href): href is string => href?.startsWith('https://github.com/strands-agents/samples/blob/') ?? false)
    expect(implementationSources).toHaveLength(2)
    expect(new Set(implementationSources).size).toBe(2)

    const runCommands = runTabs!.querySelectorAll('button[data-code]').map((button) => button.getAttribute('data-code'))
    expect(runCommands).toHaveLength(2)
    expect(new Set(runCommands).size).toBe(2)

    const extensionPage = builtPage(extensionGuide)
    expect(extensionPage.querySelector('#strands-harness-sdk-capability')).not.toBeNull()
    expect(extensionPage.querySelector('[data-sync-key="workshop-agent-implementation"]')).toBeNull()

    const applicationPage = builtPage(applicationGuide)
    expect(applicationPage.querySelector('#application-code')).not.toBeNull()
    expect(applicationPage.querySelector('[data-sync-key="workshop-agent-implementation"]')).toBeNull()
  })
})

describe('isSampleGuidePath', () => {
  it('matches only the examples root and its descendants', () => {
    expect(isSampleGuidePath('/examples')).toBe(true)
    expect(isSampleGuidePath('/examples/')).toBe(true)
    expect(isSampleGuidePath('/examples/typescript/agent-application/first-agent/')).toBe(true)
    expect(isSampleGuidePath('/docs/examples/')).toBe(false)
    expect(isSampleGuidePath('/examples-archive/')).toBe(false)
  })
})

describe('sampleGuideLanguageFromPath', () => {
  it('returns the route language for overview and lesson pages', () => {
    expect(sampleGuideLanguageFromPath(pathWithBase('/examples/python/agent-application/'))).toBe('python')
    expect(sampleGuideLanguageFromPath(pathWithBase('/examples/typescript/agent-application/add-a-tool/'))).toBe(
      'typescript'
    )
    expect(sampleGuideLanguageFromPath(pathWithBase('/examples/rust/agent-application/first-agent/'))).toBe('rust')
    expect(sampleGuideLanguageFromPath(pathWithBase('/examples/'))).toBeUndefined()
    expect(sampleGuideLanguageFromPath(pathWithBase('/docs/examples/python/first-agent/'))).toBeUndefined()
  })
})

describe('sampleGuideSwitchPath', () => {
  it('switches only between standalone guides with the same explicit family', () => {
    const entries = [
      guideFixture('python/first-agent', 'python', 0, { family: 'first-agent' }),
      guideFixture('typescript/fallback', 'typescript', 1),
      guideFixture('typescript/renamed-agent', 'typescript', 2, { family: 'first-agent' }),
    ]

    expect(sampleGuideSwitchPath(entries, 'python/first-agent', 'typescript')).toBe(
      '/examples/typescript/renamed-agent/'
    )
  })

  it('preserves the workshop lesson ID when switching languages', () => {
    const entries = workshopFixtures()
    expect(sampleGuideSwitchPath(entries, 'python/agent-application/add-a-tool', 'rust')).toBe(
      '/examples/rust/agent-application/add-a-tool/'
    )
    expect(sampleGuideSwitchPath(entries, 'rust/agent-application/first-agent', 'typescript')).toBe(
      '/examples/typescript/agent-application/first-agent/'
    )
    expect(sampleGuideSwitchPath(entries, 'python/agent-application', 'rust')).toBe('/examples/rust/agent-application/')
  })

  it('does not guess a counterpart by slug or fall back to another guide', () => {
    const entries = [
      guideFixture('python/python-only', 'python', 0),
      guideFixture('typescript/python-only', 'typescript', 1),
      guideFixture('typescript/fallback', 'typescript', 2),
    ]

    expect(sampleGuideSwitchPath(entries, 'python/python-only', 'typescript')).toBeUndefined()
  })

  it('preserves exact counterpart switching for legacy catalogs', () => {
    const entries = [
      guideFixture('python/first-agent', 'python', 0, { catalogMode: 'legacy' }),
      guideFixture('typescript/fallback', 'typescript', 1, { catalogMode: 'legacy' }),
      guideFixture('typescript/first-agent', 'typescript', 2, { catalogMode: 'legacy' }),
    ]

    expect(sampleGuideSwitchPath(entries, 'python/first-agent', 'typescript')).toBe('/examples/typescript/first-agent/')
  })

  it('preserves ordered-language fallback switching for legacy catalogs', () => {
    const entries = [
      guideFixture('python/python-only', 'python', 0, { catalogMode: 'legacy' }),
      guideFixture('typescript/second', 'typescript', 2, { catalogMode: 'legacy' }),
      guideFixture('typescript/first', 'typescript', 1, { catalogMode: 'legacy' }),
    ]

    expect(sampleGuideSwitchPath(entries, 'python/python-only', 'typescript')).toBe('/examples/typescript/first/')
  })
})

describe('groupSampleGuideFamilies', () => {
  it('groups standalone language variants into one editorial family', () => {
    const entries = [
      guideFixture('python/dynamic-ui', 'python', 0, { family: 'dynamic-ui' }),
      guideFixture('typescript/dynamic-ui', 'typescript', 1, { family: 'dynamic-ui' }),
      guideFixture('python/standalone', 'python', 2),
    ]

    expect(
      groupSampleGuideFamilies(entries).map((family) => ({
        key: family.key,
        primary: family.primary.data.slug,
        guides: family.guides.map((guide) => guide.data.slug),
      }))
    ).toEqual([
      {
        key: 'dynamic-ui',
        primary: 'python/dynamic-ui',
        guides: ['python/dynamic-ui', 'typescript/dynamic-ui'],
      },
      {
        key: 'python/standalone',
        primary: 'python/standalone',
        guides: ['python/standalone'],
      },
    ])
  })
})

describe('groupSampleGuideWorkshops', () => {
  it('separates language overviews from their real lesson routes', () => {
    const entries = workshopFixtures()
    const workshop = groupSampleGuideWorkshops(entries)[0]!

    expect(workshop.guides.map((guide) => guide.data.language)).toEqual([...SAMPLE_LANGUAGES])
    expect(
      workshop.lessonGuides.map((guide) => `${guide.data.language}/${guide.data.workshopLesson?.id ?? 'missing'}`)
    ).toEqual([
      'python/first-agent',
      'python/add-a-tool',
      'typescript/first-agent',
      'typescript/add-a-tool',
      'rust/first-agent',
      'rust/add-a-tool',
    ])
    expect(standaloneSampleGuides(entries)).toEqual([])
  })

  it('summarizes published levels and singular lesson counts for workshop headers', () => {
    const workshop = groupSampleGuideWorkshops(workshopFixtures())[0]!
    const pythonLesson = workshop.lessonGuides.find(
      (guide) => guide.data.language === 'python' && guide.data.workshopLesson?.order === 0
    )!
    const summary = sampleGuideWorkshopSummary(
      {
        ...workshop,
        metadata: {
          ...workshop.metadata,
          sections: [
            {
              id: 'integrate',
              title: 'Integrate',
              description: 'Connect the application to external systems.',
              outcome: 'The application uses an integration.',
              level: 'intermediate',
              durationMinutes: 30,
              status: 'available',
            },
            {
              id: 'extend',
              title: 'Extend',
              description: 'Explore advanced application patterns.',
              outcome: 'The application supports an advanced pattern.',
              level: 'advanced',
              durationMinutes: 30,
              status: 'planned',
            },
            {
              id: 'learn',
              title: 'Learn',
              description: 'Build the application fundamentals.',
              outcome: 'The application handles a support request.',
              level: 'beginner',
              durationMinutes: 30,
              status: 'available',
            },
          ],
        },
        lessonGuides: [pythonLesson],
      },
      'python'
    )

    expect(summary).toEqual({
      lessonCount: 1,
      lessonLabel: '1 lesson',
      levelLabel: 'Beginner → Intermediate',
    })
  })
})

describe('groupSampleGuideCategories', () => {
  it('groups editorial families by manifest collection and preserves ordering and copy', () => {
    const userExperiences = {
      id: 'user-experiences',
      label: 'User experiences',
      description: 'Build interactive agent interfaces and human approval flows.',
      order: 0,
    }
    const migrate = {
      id: 'migrate',
      label: 'Migrate',
      description: 'Move an existing agent application to Strands.',
      order: 1,
    }
    const entries = [
      guideFixture('python/langgraph', 'python', 0, { family: 'langgraph', collection: migrate }),
      guideFixture('python/dynamic-ui', 'python', 1, { family: 'dynamic-ui', collection: userExperiences }),
      guideFixture('typescript/dynamic-ui', 'typescript', 2, {
        family: 'dynamic-ui',
        collection: userExperiences,
      }),
      guideFixture('python/ungrouped', 'python', 3, {
        category: 'technical-use-cases',
        categoryLabel: 'Technical use cases',
      }),
    ]

    expect(
      groupSampleGuideCategories(entries).map((category) => ({
        key: category.key,
        label: category.label,
        description: category.description,
        families: category.families.map((family) => ({
          key: family.key,
          guides: family.guides.map((guide) => guide.data.slug),
        })),
      }))
    ).toEqual([
      {
        key: 'user-experiences',
        label: 'User experiences',
        description: 'Build interactive agent interfaces and human approval flows.',
        families: [{ key: 'dynamic-ui', guides: ['python/dynamic-ui', 'typescript/dynamic-ui'] }],
      },
      {
        key: 'migrate',
        label: 'Migrate',
        description: 'Move an existing agent application to Strands.',
        families: [{ key: 'langgraph', guides: ['python/langgraph'] }],
      },
      {
        key: 'technical-use-cases',
        label: 'Technical use cases',
        description: undefined,
        families: [{ key: 'python/ungrouped', guides: ['python/ungrouped'] }],
      },
    ])
  })
})

describe('buildSampleGuideSidebar', () => {
  it('does not build a sidebar for the redirect-only examples root', () => {
    expect(buildSampleGuideSidebar(workshopFixtures())).toEqual([])
  })

  it('renders the workshop plus standalone examples for only the selected language', () => {
    const learn = { id: 'learn', label: 'Learn', order: 0 }
    const entries = [
      ...workshopFixtures(),
      guideFixture('python/observe', 'python', 99, {
        family: 'observe',
        collection: learn,
        title: 'Observe an agent',
      }),
      guideFixture('rust/observe', 'rust', 100, {
        family: 'observe',
        collection: learn,
        title: 'Observe an agent',
      }),
      guideFixture('typescript/dynamic-ui', 'typescript', 101, {
        family: 'dynamic-ui',
        collection: learn,
        title: 'Build a dynamic UI',
      }),
    ]
    const current = entries.find((guide) => guide.data.slug === 'python/agent-application/add-a-tool')!

    expect(buildSampleGuideSidebar(entries, current)).toEqual([
      {
        label: 'Build an Agent Application',
        collapsed: false,
        items: [
          { label: 'Overview', link: '/examples/python/agent-application/' },
          {
            label: 'Agent fundamentals',
            collapsed: true,
            items: [
              {
                label: '01 Create your first agent',
                link: '/examples/python/agent-application/first-agent/',
              },
            ],
          },
          {
            label: 'Build the application',
            collapsed: false,
            items: [
              {
                label: '02 Add a tool',
                link: '/examples/python/agent-application/add-a-tool/',
              },
            ],
          },
        ],
      },
      {
        label: 'More examples',
        collapsed: false,
        items: [{ label: 'Observe an agent', link: '/examples/python/observe/' }],
      },
    ])

    const overview = entries.find((guide) => guide.data.slug === 'python/agent-application')!
    expect(buildSampleGuideSidebar(entries, overview)).toEqual([
      {
        label: 'Build an Agent Application',
        collapsed: false,
        items: [
          { label: 'Overview', link: '/examples/python/agent-application/' },
          {
            label: 'Agent fundamentals',
            collapsed: true,
            items: [
              {
                label: '01 Create your first agent',
                link: '/examples/python/agent-application/first-agent/',
              },
            ],
          },
          {
            label: 'Build the application',
            collapsed: true,
            items: [
              {
                label: '02 Add a tool',
                link: '/examples/python/agent-application/add-a-tool/',
              },
            ],
          },
        ],
      },
      {
        label: 'More examples',
        collapsed: false,
        items: [{ label: 'Observe an agent', link: '/examples/python/observe/' }],
      },
    ])
  })

  it('omits More examples when the selected language has no standalone guides', () => {
    const entries = [
      ...workshopFixtures(),
      guideFixture('typescript/dynamic-ui', 'typescript', 99, {
        family: 'dynamic-ui',
        title: 'Build a dynamic UI',
      }),
    ]
    const current = entries.find((guide) => guide.data.slug === 'python/agent-application')!

    expect(buildSampleGuideSidebar(entries, current).map((group) => group.label)).toEqual([
      'Build an Agent Application',
    ])
  })

  it('preserves curated category navigation for a standalone guide', () => {
    const entries = [
      guideFixture('python/first-agent', 'python', 0, {
        category: 'learn',
        categoryLabel: 'Learn',
        title: 'Create your first agent',
      }),
      guideFixture('python/lambda', 'python', 1, {
        category: 'deploy',
        categoryLabel: 'Deploy',
        title: 'Deploy to Lambda',
      }),
      guideFixture('typescript/first-agent', 'typescript', 2, {
        category: 'learn',
        categoryLabel: 'Learn',
        title: 'Create your first agent',
      }),
    ]

    expect(buildSampleGuideSidebar(entries, entries[0])).toEqual([
      {
        label: 'Python',
        collapsed: false,
        items: [
          {
            label: 'Learn',
            collapsed: false,
            items: [{ label: 'Create your first agent', link: '/examples/python/first-agent/' }],
          },
          {
            label: 'Deploy',
            collapsed: false,
            items: [{ label: 'Deploy to Lambda', link: '/examples/python/lambda/' }],
          },
        ],
      },
    ])
  })

  it('uses curated category navigation when the current guide is outside the available workshop', () => {
    const entries = [
      ...workshopFixtures(),
      guideFixture('rust/observe', 'rust', 99, {
        category: 'integrate',
        categoryLabel: 'Integrate',
        title: 'Observe an agent',
      }),
    ]
    const current = entries.at(-1)!

    expect(buildSampleGuideSidebar(entries, current)).toEqual([
      {
        label: 'Rust',
        collapsed: false,
        items: [
          {
            label: 'Learn',
            collapsed: false,
            items: [{ label: 'Build an Agent Application (Rust)', link: '/examples/rust/agent-application/' }],
          },
          {
            label: 'Integrate',
            collapsed: false,
            items: [{ label: 'Observe an agent', link: '/examples/rust/observe/' }],
          },
        ],
      },
    ])
  })

  it('preserves category groups for legacy guide sidebars', () => {
    const legacyEntries = [
      guideFixture('python/first-agent', 'python', 0, {
        catalogMode: 'legacy',
        category: 'learn',
        categoryLabel: 'Learn',
      }),
      guideFixture('python/lambda', 'python', 1, {
        catalogMode: 'legacy',
        category: 'deploy',
        categoryLabel: 'Deploy',
      }),
      guideFixture('typescript/first-agent', 'typescript', 2, {
        catalogMode: 'legacy',
        category: 'learn',
        categoryLabel: 'Learn',
      }),
    ]

    expect(buildSampleGuideSidebar(legacyEntries, legacyEntries[0])).toEqual([
      {
        label: 'Python',
        collapsed: false,
        items: [
          {
            label: 'Learn',
            collapsed: false,
            items: [{ label: 'python/first-agent', link: '/examples/python/first-agent/' }],
          },
          {
            label: 'Deploy',
            collapsed: false,
            items: [{ label: 'python/lambda', link: '/examples/python/lambda/' }],
          },
        ],
      },
    ])
  })
})
