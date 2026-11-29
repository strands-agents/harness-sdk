import { describe, expect, it } from 'vitest'
import { SAMPLE_LANGUAGES, type SampleLanguage } from '../src/config/samples'
import {
  buildSampleGuideSidebar,
  groupSampleGuideWorkshops,
  sampleGuideLanguageFromPath,
  sampleGuideSwitchPath,
  sampleWorkshopGuideSequence,
  standaloneSampleGuides,
  type SampleGuideEntry,
} from '../src/util/sample-guides'

const lessonDefinitions = [
  {
    id: 'first-agent',
    sectionId: 'fundamentals',
    title: 'Create your first agent',
    description: 'Configure a minimal agent.',
    checkpoint: 'The agent responds using its system prompt.',
  },
  {
    id: 'add-a-tool',
    sectionId: 'application',
    title: 'Add a tool',
    description: 'Give the agent one capability.',
    checkpoint: 'The agent returns the known order fixture.',
  },
  {
    id: 'test-agent',
    sectionId: 'operate',
    title: 'Test the agent',
    description: 'Verify deterministic behavior.',
    checkpoint: 'The offline checks pass.',
  },
  {
    id: 'deploy-agent',
    sectionId: 'deployment',
    title: 'Deploy the agent',
    description: 'Move the application into production.',
    checkpoint: 'The production endpoint responds.',
  },
] as const

const workshopSections = [
  {
    id: 'fundamentals',
    title: 'Agent fundamentals',
    description: 'Build the agent loop.',
    outcome: 'The agent answers one support request.',
    level: 'beginner' as const,
    durationMinutes: 15,
    status: 'available' as const,
  },
  {
    id: 'application',
    title: 'Build the application',
    description: 'Add the application contract.',
    outcome: 'The application exposes the support workflow.',
    level: 'beginner' as const,
    durationMinutes: 20,
    status: 'available' as const,
  },
  {
    id: 'operate',
    title: 'Test and operate',
    description: 'Verify the workflow.',
    outcome: 'The deterministic contract passes.',
    level: 'intermediate' as const,
    durationMinutes: 25,
    status: 'available' as const,
  },
  {
    id: 'deployment',
    title: 'Deploy and observe',
    description: 'Run the application in production.',
    outcome: 'The application exposes operational signals.',
    level: 'intermediate' as const,
    durationMinutes: 30,
    status: 'planned' as const,
    topics: ['deployment', 'observability'],
  },
]

const sources = {
  python: { path: '01_first_agent.py', run: 'python 01_first_agent.py' },
  typescript: { path: 'src/01_first_agent.ts', run: 'npm run lesson:1' },
  rust: { path: 'examples/first_agent.rs', run: 'cargo run --example first_agent' },
}

const workshopMetadata = {
  id: 'agent-application',
  order: 0,
  kind: 'workshop' as const,
  title: 'Build an Agent Application',
  description: 'Start with one agent and progressively turn it into an interactive application.',
  level: 'beginner' as const,
  durationMinutes: 60,
  sections: workshopSections,
  lessons: lessonDefinitions.map((lesson) => ({ ...lesson, sources })),
  samples: {
    python: 'python/agent-application',
    typescript: 'typescript/agent-application',
    rust: 'rust/agent-application',
  },
}

function overview(language: SampleLanguage, order: number): SampleGuideEntry {
  const slug = `${language}/agent-application`
  return {
    id: slug,
    collection: 'sampleGuides',
    data: {
      catalogMode: 'curated',
      guideKind: 'workshop-overview',
      title: `Build an Agent Application in ${language}`,
      description: `Build the workshop in ${language}.`,
      slug,
      language,
      category: 'learn',
      categoryLabel: 'Learn',
      docs: [],
      family: 'agent-application',
      familyMetadata: workshopMetadata,
      sourceUrl: `https://github.com/strands-agents/samples/tree/commit/${slug}`,
      order,
    },
  } as SampleGuideEntry
}

function lesson(language: SampleLanguage, lessonIndex: number, order: number): SampleGuideEntry {
  const definition = lessonDefinitions[lessonIndex]!
  const slug = `${language}/agent-application/${definition.id}`
  const source = workshopMetadata.lessons[lessonIndex]!.sources[language]
  return {
    id: slug,
    collection: 'sampleGuides',
    data: {
      catalogMode: 'curated',
      guideKind: 'workshop-lesson',
      title: definition.title,
      description: definition.description,
      slug,
      language,
      category: 'learn',
      categoryLabel: 'Learn',
      docs: [],
      family: 'agent-application',
      familyMetadata: workshopMetadata,
      workshopLesson: {
        ...definition,
        order: lessonIndex,
        run: source.run,
        sourcePath: source.path,
      },
      sampleSourceUrl: `https://github.com/strands-agents/samples/tree/commit/${language}/agent-application`,
      sourceUrl: `https://github.com/strands-agents/samples/blob/commit/${language}/agent-application/${source.path}`,
      order,
    },
  } as SampleGuideEntry
}

const guides = SAMPLE_LANGUAGES.flatMap((language, languageIndex) => {
  const offset = languageIndex * (lessonDefinitions.length + 1)
  return [
    overview(language, offset),
    ...lessonDefinitions.map((_, lessonIndex) => lesson(language, lessonIndex, offset + lessonIndex + 1)),
  ]
})

describe('cross-language sample workshops', () => {
  it('keeps one ordered overview and real lesson set per language', () => {
    const workshops = groupSampleGuideWorkshops(guides)

    expect(workshops).toHaveLength(1)
    expect(workshops[0]?.metadata.lessons.map((entry) => entry.id)).toEqual([
      'first-agent',
      'add-a-tool',
      'test-agent',
      'deploy-agent',
    ])
    expect(workshops[0]?.guides.map((entry) => entry.data.language)).toEqual([...SAMPLE_LANGUAGES])
    expect(
      workshops[0]?.lessonGuides.map((entry) => `${entry.data.language}/${entry.data.workshopLesson?.id}`)
    ).toEqual([
      'python/first-agent',
      'python/add-a-tool',
      'python/test-agent',
      'typescript/first-agent',
      'typescript/add-a-tool',
      'typescript/test-agent',
      'rust/first-agent',
      'rust/add-a-tool',
      'rust/test-agent',
    ])
    expect(
      sampleWorkshopGuideSequence(
        guides,
        guides.find((entry) => entry.data.slug === 'rust/agent-application')!
      ).map((entry) => entry.data.slug)
    ).toEqual([
      'rust/agent-application',
      'rust/agent-application/first-agent',
      'rust/agent-application/add-a-tool',
      'rust/agent-application/test-agent',
    ])
    expect(standaloneSampleGuides(guides)).toEqual([])
  })

  it('does not build a sidebar for the redirect-only examples root', () => {
    expect(buildSampleGuideSidebar(guides)).toEqual([])
  })

  it('uses real overview and lesson routes inside a language guide', () => {
    const current = guides.find((entry) => entry.data.slug === 'rust/agent-application/add-a-tool')!

    expect(buildSampleGuideSidebar(guides, current)).toEqual([
      {
        label: 'Build an Agent Application',
        collapsed: false,
        items: [
          {
            label: 'Overview',
            link: '/examples/rust/agent-application/',
          },
          {
            label: 'Agent fundamentals',
            collapsed: true,
            items: [
              {
                label: '01 Create your first agent',
                link: '/examples/rust/agent-application/first-agent/',
              },
            ],
          },
          {
            label: 'Build the application',
            collapsed: false,
            items: [
              {
                label: '02 Add a tool',
                link: '/examples/rust/agent-application/add-a-tool/',
              },
            ],
          },
          {
            label: 'Test and operate',
            collapsed: true,
            items: [
              {
                label: '03 Test the agent',
                link: '/examples/rust/agent-application/test-agent/',
              },
            ],
          },
        ],
      },
    ])
  })

  it('preserves the current lesson while switching languages', () => {
    expect(sampleGuideSwitchPath(guides, 'python/agent-application/add-a-tool', 'rust')).toBe(
      '/examples/rust/agent-application/add-a-tool/'
    )
    expect(sampleGuideSwitchPath(guides, 'rust/agent-application/first-agent', 'typescript')).toBe(
      '/examples/typescript/agent-application/first-agent/'
    )
    expect(sampleGuideSwitchPath(guides, 'python/agent-application', 'rust')).toBe('/examples/rust/agent-application/')
  })

  it('recognizes Rust lesson routes', () => {
    expect(sampleGuideLanguageFromPath('/examples/rust/agent-application/add-a-tool/')).toBe('rust')
  })
})
