import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { load } from 'js-yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildSampleGuides } from '../scripts/samples/importer'

interface ManifestFixture {
  version: 1
  catalog?: 'curated'
  categories: Array<{
    language: string
    id: string
    label: string
  }>
  collections?: Array<{
    id: string
    label: string
    description?: string
    samples: string[]
  }>
  families?: Record<
    string,
    {
      kind: 'workshop'
      title: string
      description: string
      level: 'beginner' | 'intermediate' | 'advanced'
      durationMinutes: number
      defaultImplementation: 'harness'
      implementationSources?: Partial<
        Record<
          'python' | 'typescript' | 'rust',
          {
            harness: { path: string; region: string }
            sdk: { path: string; region: string }
          }
        >
      >
      sections?: Array<{
        id: string
        title: string
        description: string
        outcome: string
        level: 'beginner' | 'intermediate' | 'advanced'
        durationMinutes: number
        status: 'available' | 'planned'
        topics?: string[]
      }>
      lessons: Array<{
        id: string
        section?: string
        sectionId?: string
        title: string
        description: string
        story?: string
        concepts?: string[]
        walkthrough?: string
        tryIt?: string
        checkpoint: string
        challenge?: string
        implementation: 'assembly' | 'sdk-extension' | 'application'
        sources: Partial<Record<'python' | 'typescript' | 'rust', { path: string; run: string }>>
      }>
      samples: Partial<Record<'python' | 'typescript' | 'rust', string>>
    }
  >
  samples: Array<{
    id?: string
    slug?: string
    language: string
    category: string
    categoryLabel?: string
    title: string
    description: string
    tags?: string[]
    path: string
    notebook?: string
    url?: string
    docs?: Array<{ label: string; url: string }>
    family?: string
  }>
}

type WorkshopLessonFixture = NonNullable<ManifestFixture['families']>[string]['lessons'][number]

let fixtureDir: string
let sourceDir: string
let outputDir: string

const readmeDescription =
  'Build a TypeScript sample guide from README content while preserving links, images, code blocks, task lists, and repository source references.'
const notebookDescription =
  'Build a Python sample guide from a Jupyter notebook while preserving readable Markdown and executable code without publishing cell output data.'

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: sourceDir, encoding: 'utf8' }).trim()
}

function write(relativePath: string, content: string): void {
  const filePath = path.join(sourceDir, relativePath)
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
}

function readManifest(): ManifestFixture {
  return JSON.parse(readFileSync(path.join(sourceDir, 'samples.json'), 'utf8')) as ManifestFixture
}

function updateManifest(update: (manifest: ManifestFixture) => void): void {
  const manifest = readManifest()
  update(manifest)
  write('samples.json', JSON.stringify(manifest))
}

function generatedGuide(source: string): { frontmatter: Record<string, unknown>; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(source)
  if (!match) throw new Error('Generated guide is missing frontmatter')
  return {
    frontmatter: load(match[1]!) as Record<string, unknown>,
    body: match[2]!,
  }
}

function configureTypeScriptWorkshop(source?: { path: string; run: string }): void {
  updateManifest((manifest) => {
    const sample = manifest.samples.find((candidate) => candidate.id === 'typescript/01-learn/01-workshop')!
    sample.family = 'agent-fundamentals'
    sample.docs = [{ label: 'TypeScript SDK', url: 'https://strandsagents.com/docs/' }]
    manifest.families = {
      'agent-fundamentals': {
        kind: 'workshop',
        title: 'Agent Fundamentals',
        description: 'Build a small tool-using agent.',
        level: 'beginner',
        durationMinutes: 15,
        defaultImplementation: 'harness',
        implementationSources: {
          typescript: {
            harness: { path: 'src/agent-factory.ts', region: 'harness-assembly' },
            sdk: { path: 'src/agent-factory.ts', region: 'sdk-assembly' },
          },
        },
        lessons: [
          {
            id: 'first-agent',
            title: 'Create your first agent',
            description: 'Configure a minimal agent.',
            checkpoint: 'The agent responds.',
            implementation: 'assembly',
            sources: source ? { typescript: source } : {},
          },
        ],
        samples: { typescript: sample.id },
      },
    }
  })
  write(
    'typescript/01-learn/01-workshop/src/agent-factory.ts',
    [
      '// workshop-region harness-assembly:start',
      'return createHarness({ model });',
      '// workshop-region harness-assembly:end',
      '',
      '// workshop-region sdk-assembly:start',
      'return new Agent({ model });',
      '// workshop-region sdk-assembly:end',
      '',
    ].join('\n')
  )
}

beforeEach(() => {
  fixtureDir = mkdtempSync(path.join(tmpdir(), 'sample-guides-'))
  sourceDir = path.join(fixtureDir, 'samples')
  outputDir = path.join(fixtureDir, 'output')
  mkdirSync(sourceDir)

  write(
    'samples.json',
    JSON.stringify({
      version: 1,
      catalog: 'curated',
      categories: [
        { language: 'TypeScript', id: 'applications', label: 'Applications' },
        { language: 'Python', id: 'applications', label: 'Applications' },
        { language: 'TypeScript', id: 'learn', label: 'Learn' },
        { language: 'Python', id: 'learn', label: 'Learn' },
      ],
      collections: [
        {
          id: 'end-to-end',
          label: 'End-to-end applications',
          description: 'Complete applications with setup, validation, and deployment guidance.',
          samples: ['typescript/02-applications/01-readme'],
        },
        {
          id: 'amplifying-ai',
          label: 'Amplifying AI',
          samples: ['python/02-applications/02-notebook'],
        },
      ],
      samples: [
        {
          id: 'typescript/02-applications/01-readme',
          slug: 'typescript/readme',
          language: 'TypeScript',
          category: 'applications',
          title: 'README guide',
          description: readmeDescription,
          tags: ['Agent class'],
          path: 'typescript/02-applications/01-readme',
          docs: [{ label: 'Tools', url: 'https://strandsagents.com/docs/tools/' }],
        },
        {
          id: 'python/02-applications/02-notebook',
          slug: 'python/notebook',
          language: 'Python',
          category: 'applications',
          title: 'Notebook guide',
          description: notebookDescription,
          path: 'python/02-applications/02-notebook',
          notebook: 'guide.ipynb',
          docs: [{ label: 'Migration', url: 'https://strandsagents.com/docs/migrate/' }],
        },
        {
          id: 'typescript/01-learn/01-workshop',
          slug: 'typescript/workshop',
          language: 'TypeScript',
          category: 'learn',
          title: 'TypeScript workshop lesson',
          description: 'Protected TypeScript workshop curriculum is not published as an end-to-end example guide.',
          path: 'typescript/01-learn/01-workshop',
        },
        {
          id: 'python/01-learn/01-workshop',
          slug: 'python/workshop',
          language: 'Python',
          category: 'learn',
          title: 'Python workshop lesson',
          description: 'Protected Python workshop curriculum is not published as an end-to-end example guide.',
          path: 'python/01-learn/01-workshop',
        },
      ],
    } satisfies ManifestFixture)
  )
  write(
    'typescript/02-applications/01-readme/README.md',
    [
      '# README guide',
      '',
      '<div align="center">',
      '<img src="images/html.png" alt="HTML image" width="500">',
      '</div>',
      '',
      '<video src="https://example.com/demo.mp4" controls></video>',
      '',
      'Before<br>after',
      '',
      '![One](images/one.png)',
      '![Two](images/two.png)',
      '',
      '![Reference image][diagram]',
      '[Reference file][source]',
      '',
      '[diagram]: images/reference.png',
      '[source]: src/index.ts',
      '',
      '[File](src/index.ts) [Folder](src/)',
      '',
      '```JSON',
      '{"ok": true}',
      '```',
      '',
      '- [x] Keeps GFM task lists',
      '- ~~Keeps strikethrough~~',
      '',
      '# Secondary heading',
    ].join('\n')
  )
  write('typescript/02-applications/01-readme/src/index.ts', 'export const ok = true\n')
  write('typescript/02-applications/01-readme/images/one.png', 'one')
  write('typescript/02-applications/01-readme/images/two.png', 'two')
  write('typescript/02-applications/01-readme/images/html.png', 'html')
  write('typescript/02-applications/01-readme/images/reference.png', 'reference')
  write(
    'python/02-applications/02-notebook/guide.ipynb',
    JSON.stringify({
      metadata: { language_info: { name: 'Python' } },
      cells: [
        { cell_type: 'markdown', source: ['# Notebook guide\n', '\n', 'Notebook introduction.'] },
        {
          cell_type: 'code',
          source: ['print("shown")'],
          outputs: [{ text: ['hidden output'] }],
        },
        { cell_type: 'raw', source: ['hidden raw cell'] },
      ],
    })
  )
  write('typescript/01-learn/01-workshop/README.md', '# TypeScript workshop lesson\n\nProtected workshop curriculum.\n')
  write('python/01-learn/01-workshop/README.md', '# Python workshop lesson\n\nProtected workshop curriculum.\n')

  git('init', '--quiet')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  git('add', '.')
  git('commit', '--quiet', '-m', 'fixture')
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(fixtureDir, { recursive: true, force: true })
})

describe('buildSampleGuides', () => {
  it('turns curated README and notebook guides into editorially ordered, reproducible site Markdown', async () => {
    const commit = git('rev-parse', 'HEAD')
    await expect(buildSampleGuides({ sourceDir, outputDir })).resolves.toEqual({
      repository: 'strands-agents/samples',
      commit,
      sampleCount: 2,
    })

    const readme = readFileSync(path.join(outputDir, 'typescript/readme.md'), 'utf8').replaceAll(
      commit,
      '<source-commit>'
    )
    await expect(readme).toMatchFileSnapshot('./snapshots/sample-guide-importer/readme.md')

    const notebook = readFileSync(path.join(outputDir, 'python/notebook.md'), 'utf8').replaceAll(
      commit,
      '<source-commit>'
    )
    await expect(notebook).toMatchFileSnapshot('./snapshots/sample-guide-importer/notebook.md')
  })

  it('publishes only samples listed in top-level collections', async () => {
    const commit = git('rev-parse', 'HEAD')
    await expect(buildSampleGuides({ sourceDir, outputDir, requireSamples: true })).resolves.toEqual({
      repository: 'strands-agents/samples',
      commit,
      sampleCount: 2,
    })
    expect(
      (readdirSync(outputDir, { recursive: true }) as string[]).filter((file) => file.endsWith('.md')).sort()
    ).toEqual(['python/notebook.md', 'typescript/readme.md'])
    const readme = readFileSync(path.join(outputDir, 'typescript/readme.md'), 'utf8')
    expect(readme).toContain('catalogMode: "curated"')
    expect(readme).toContain('"id":"end-to-end"')
    expect(readme).not.toMatch(/^placement:/m)
  })

  it('publishes a cross-language workshop family alongside standalone collections', async () => {
    const sections = [
      {
        id: 'fundamentals',
        title: 'Agent fundamentals',
        description: 'Build the agent loop and add its first tool.',
        outcome: 'A tool-using support agent answers the known order request.',
        level: 'beginner' as const,
        durationMinutes: 20,
        status: 'available' as const,
      },
      {
        id: 'application',
        title: 'Build the application',
        description: 'Turn the response into an application contract.',
        outcome: 'The support result has a schema the application can render.',
        level: 'beginner' as const,
        durationMinutes: 20,
        status: 'available' as const,
      },
      {
        id: 'operate',
        title: 'Test and operate',
        description: 'Stream the response and verify deterministic behavior.',
        outcome: 'The workflow exposes progress and passes its offline checks.',
        level: 'intermediate' as const,
        durationMinutes: 20,
        status: 'available' as const,
      },
      {
        id: 'deployment',
        title: 'Deploy and observe',
        description: 'Move the application from local development into a production environment.',
        outcome: 'The application runs behind a production endpoint with operational signals.',
        level: 'intermediate' as const,
        durationMinutes: 30,
        status: 'planned' as const,
        topics: ['deployment', 'observability'],
      },
    ]
    const lessons: WorkshopLessonFixture[] = [
      {
        id: 'first-agent',
        sectionId: 'fundamentals',
        title: 'Create your first agent',
        description: 'Configure a minimal agent.',
        story: 'Riley has asked the support team where order ORD-123 is. Start with one agent response.',
        concepts: ['Create an agent with a focused system prompt.', 'Send one support request through the agent loop.'],
        walkthrough: 'The model provider handles the model request while the system prompt defines the support role.',
        tryIt: 'Run the lesson with the Riley support request and inspect the model response.',
        checkpoint: 'The agent responds to one support request.',
        challenge: 'Change the customer name while keeping the order request the same.',
        implementation: 'assembly',
        sources: {
          python: { path: '01_first_agent.py', run: 'python 01_first_agent.py' },
          typescript: { path: 'src/01_first_agent.ts', run: 'npm run lesson:1' },
          rust: {
            path: 'examples/first_agent.rs',
            run: 'cargo run --features bedrock --example first_agent',
          },
        },
      },
      {
        id: 'add-a-tool',
        sectionId: 'fundamentals',
        title: 'Add a tool',
        description: 'Give the agent one capability.',
        checkpoint: 'The agent uses the order-status tool.',
        implementation: 'assembly',
        sources: {
          python: { path: '02_add_a_tool.py', run: 'python 02_add_a_tool.py' },
          typescript: { path: 'src/02_add_a_tool.ts', run: 'npm run lesson:2' },
          rust: {
            path: 'examples/add_a_tool.rs',
            run: 'cargo run --features bedrock --example add_a_tool',
          },
        },
      },
      {
        id: 'structured-output',
        sectionId: 'application',
        title: 'Use structured output',
        description: 'Return typed results.',
        checkpoint: 'The result validates against the support schema.',
        implementation: 'assembly',
        sources: {
          python: { path: '03_structured_output.py', run: 'python 03_structured_output.py' },
          typescript: { path: 'src/03_structured_output.ts', run: 'npm run lesson:3' },
          rust: {
            path: 'examples/structured_output.rs',
            run: 'cargo run --features bedrock --example structured_output',
          },
        },
      },
      {
        id: 'stream-responses',
        sectionId: 'operate',
        title: 'Stream responses',
        description: 'Render output as it arrives.',
        checkpoint: 'Text arrives before the full response completes.',
        implementation: 'sdk-extension',
        sources: {
          python: { path: '04_stream_responses.py', run: 'python 04_stream_responses.py' },
          typescript: { path: 'src/04_stream_responses.ts', run: 'npm run lesson:4' },
          rust: {
            path: 'examples/stream_responses.rs',
            run: 'cargo run --features bedrock --example stream_responses',
          },
        },
      },
      {
        id: 'test-your-agent',
        sectionId: 'operate',
        title: 'Test your agent',
        description: 'Verify the workflow.',
        checkpoint: 'The deterministic offline checks pass.',
        implementation: 'application',
        sources: {
          python: { path: '05_test_your_agent.py', run: 'python 05_test_your_agent.py' },
          typescript: { path: 'src/05_test_your_agent.ts', run: 'npm run lesson:5' },
          rust: { path: 'examples/test_your_agent.rs', run: 'cargo run --example test_your_agent' },
        },
      },
      {
        id: 'deploy-agent',
        sectionId: 'deployment',
        title: 'Deploy the agent',
        description: 'Package and deploy the application.',
        checkpoint: 'The deployed endpoint responds to a health check.',
        implementation: 'application',
        sources: {
          python: { path: '06_deploy_agent.py', run: 'python 06_deploy_agent.py' },
          typescript: { path: 'src/06_deploy_agent.ts', run: 'npm run lesson:6' },
          rust: { path: 'examples/deploy_agent.rs', run: 'cargo run --example deploy_agent' },
        },
      },
    ]
    updateManifest((manifest) => {
      manifest.categories.push({ language: 'Rust', id: 'learn', label: 'Learn' })
      const typescript = manifest.samples.find((sample) => sample.id === 'typescript/01-learn/01-workshop')!
      const python = manifest.samples.find((sample) => sample.id === 'python/01-learn/01-workshop')!
      typescript.family = 'agent-fundamentals'
      typescript.docs = [{ label: 'TypeScript SDK', url: 'https://strandsagents.com/docs/' }]
      python.family = 'agent-fundamentals'
      python.docs = [{ label: 'Python SDK', url: 'https://strandsagents.com/docs/' }]
      manifest.samples.push({
        id: 'rust/01-learn/01-agent-fundamentals',
        slug: 'rust/agent-fundamentals',
        language: 'Rust',
        category: 'learn',
        title: 'Agent Fundamentals in Rust',
        description:
          'Build a tool-using support agent in Rust while learning structured output, streaming responses, and repeatable tests in one focused workshop.',
        path: 'rust/01-learn/01-agent-fundamentals',
        docs: [{ label: 'Rust SDK', url: 'https://strandsagents.com/docs/' }],
        family: 'agent-fundamentals',
      })
      manifest.families = {
        'agent-fundamentals': {
          kind: 'workshop',
          title: 'Agent Fundamentals',
          description: 'Build the same small tool-using agent in Python, TypeScript, or Rust.',
          level: 'beginner',
          durationMinutes: 60,
          defaultImplementation: 'harness',
          implementationSources: {
            python: {
              harness: { path: 'agent_factory.py', region: 'harness-assembly' },
              sdk: { path: 'agent_factory.py', region: 'sdk-assembly' },
            },
            typescript: {
              harness: { path: 'src/agent-factory.ts', region: 'harness-assembly' },
              sdk: { path: 'src/agent-factory.ts', region: 'sdk-assembly' },
            },
            rust: {
              harness: { path: 'src/assembly.rs', region: 'harness-assembly' },
              sdk: { path: 'src/assembly.rs', region: 'sdk-assembly' },
            },
          },
          sections,
          lessons: lessons.filter((lesson) => lesson.sectionId !== 'deployment'),
          samples: {
            python: 'python/01-learn/01-workshop',
            typescript: 'typescript/01-learn/01-workshop',
            rust: 'rust/01-learn/01-agent-fundamentals',
          },
        },
      }
    })
    write(
      'rust/01-learn/01-agent-fundamentals/README.md',
      '# Agent Fundamentals in Rust\n\nFollow the shared workshop in Rust.\n'
    )
    write(
      'python/01-learn/01-workshop/agent_factory.py',
      [
        '# workshop-region harness-assembly:start',
        'return create_harness(model=model)',
        '# workshop-region harness-assembly:end',
        '',
        '# workshop-region sdk-assembly:start',
        'return Agent(model=model)',
        '# workshop-region sdk-assembly:end',
        '',
      ].join('\n')
    )
    write(
      'typescript/01-learn/01-workshop/src/agent-factory.ts',
      [
        '// workshop-region harness-assembly:start',
        'return createHarness({ model });',
        '// workshop-region harness-assembly:end',
        '',
        '// workshop-region sdk-assembly:start',
        'return new Agent({ model });',
        '// workshop-region sdk-assembly:end',
        '',
      ].join('\n')
    )
    write(
      'rust/01-learn/01-agent-fundamentals/src/assembly.rs',
      [
        '// workshop-region harness-assembly:start',
        'create_harness(options).await',
        '// workshop-region harness-assembly:end',
        '',
        '// workshop-region sdk-assembly:start',
        'Agent::new(config)',
        '// workshop-region sdk-assembly:end',
        '',
      ].join('\n')
    )
    for (const lesson of lessons) {
      write(`python/01-learn/01-workshop/${lesson.sources.python!.path}`, `# ${lesson.id}\nprint("python lesson")\n`)
      write(
        `typescript/01-learn/01-workshop/${lesson.sources.typescript!.path}`,
        `// ${lesson.id}\nconsole.log("typescript lesson")\n`
      )
      write(
        `rust/01-learn/01-agent-fundamentals/${lesson.sources.rust!.path}`,
        `// ${lesson.id}\nfn main() { println!("rust lesson"); }\n`
      )
    }

    const commit = git('rev-parse', 'HEAD')
    await expect(buildSampleGuides({ sourceDir, outputDir, requireSamples: true })).resolves.toEqual({
      repository: 'strands-agents/samples',
      commit,
      sampleCount: 5,
    })

    const outputFiles = (readdirSync(outputDir, { recursive: true }) as string[])
      .filter((file) => file.endsWith('.md') || file.endsWith('.mdx'))
      .sort()
    const availableLessons = lessons.filter((lesson) => lesson.sectionId !== 'deployment')
    expect(outputFiles).toEqual(
      [
        'python/workshop.md',
        ...availableLessons.map(
          (lesson) => `python/workshop/${lesson.id}.${lesson.implementation === 'assembly' ? 'mdx' : 'md'}`
        ),
        'rust/agent-fundamentals.md',
        ...availableLessons.map(
          (lesson) => `rust/agent-fundamentals/${lesson.id}.${lesson.implementation === 'assembly' ? 'mdx' : 'md'}`
        ),
        'typescript/workshop.md',
        ...availableLessons.map(
          (lesson) => `typescript/workshop/${lesson.id}.${lesson.implementation === 'assembly' ? 'mdx' : 'md'}`
        ),
        'python/notebook.md',
        'typescript/readme.md',
      ].sort()
    )
    expect(outputFiles).not.toContain('rust/agent-fundamentals/deploy-agent.md')
    expect(outputFiles).not.toContain('rust/agent-fundamentals/deploy-agent.mdx')

    const manifest = readManifest()
    const family = manifest.families!['agent-fundamentals']!
    const rustSample = manifest.samples.find((sample) => sample.id === 'rust/01-learn/01-agent-fundamentals')!
    const rustOverview = generatedGuide(readFileSync(path.join(outputDir, 'rust/agent-fundamentals.md'), 'utf8'))
    expect(rustOverview.frontmatter).toEqual({
      catalogMode: 'curated',
      guideKind: 'workshop-overview',
      title: rustSample.title,
      description: rustSample.description,
      slug: rustSample.slug,
      language: 'rust',
      category: 'learn',
      categoryLabel: 'Learn',
      docs: rustSample.docs,
      family: 'agent-fundamentals',
      familyMetadata: {
        id: 'agent-fundamentals',
        order: 0,
        ...family,
      },
      sourceUrl: `https://github.com/strands-agents/samples/tree/${commit}/${rustSample.path}`,
      order: 12,
    })

    const firstLesson = availableLessons[0]!
    const rustLesson = generatedGuide(
      readFileSync(path.join(outputDir, 'rust/agent-fundamentals/first-agent.mdx'), 'utf8')
    )
    expect(rustLesson.frontmatter).toEqual({
      catalogMode: 'curated',
      guideKind: 'workshop-lesson',
      title: firstLesson.title,
      description: firstLesson.description,
      slug: 'rust/agent-fundamentals/first-agent',
      language: 'rust',
      category: 'learn',
      categoryLabel: 'Learn',
      docs: rustSample.docs,
      family: 'agent-fundamentals',
      workshopLesson: {
        id: 'first-agent',
        order: 0,
        run: firstLesson.sources.rust!.run,
        sourcePath: firstLesson.sources.rust!.path,
      },
      sourceUrl: `https://github.com/strands-agents/samples/blob/${commit}/${rustSample.path}/${firstLesson.sources.rust!.path}`,
      order: 13,
    })
    await expect(rustLesson.body.trimStart().replaceAll(commit, '<source-commit>')).toMatchFileSnapshot(
      './snapshots/sample-guide-importer/workshop-lesson.md'
    )
    expect(rustLesson.body).toContain('<AutoSyncTabs syncKey="workshop-agent-implementation">')
    expect(rustLesson.body).toContain('create_harness(options).await')
    expect(rustLesson.body).toContain('Agent::new(config)')

    const rustSdkExtension = generatedGuide(
      readFileSync(path.join(outputDir, 'rust/agent-fundamentals/stream-responses.md'), 'utf8')
    )
    expect(rustSdkExtension.body).toContain('The same extension code works')
    expect(rustSdkExtension.body).not.toContain('WorkshopImplementationCodeTabs')
    expect(rustSdkExtension.body).not.toContain('STRANDS_IMPLEMENTATION=sdk')
    expect(rustSdkExtension.body.split('cargo run --features bedrock --example stream_responses').length - 1).toBe(1)
  })

  it('rejects a workshop family that maps a language to the wrong sample', async () => {
    updateManifest((manifest) => {
      manifest.samples[0]!.family = 'agent-fundamentals'
      manifest.families = {
        'agent-fundamentals': {
          kind: 'workshop',
          title: 'Agent Fundamentals',
          description: 'Build the same agent in every supported language.',
          level: 'beginner',
          durationMinutes: 60,
          defaultImplementation: 'harness',
          implementationSources: {
            python: {
              harness: { path: 'agent_factory.py', region: 'harness-assembly' },
              sdk: { path: 'agent_factory.py', region: 'sdk-assembly' },
            },
          },
          lessons: [
            {
              id: 'first-agent',
              title: 'Create your first agent',
              description: 'Configure an agent.',
              checkpoint: 'The agent responds.',
              implementation: 'assembly',
              sources: {
                python: { path: '01_first_agent.py', run: 'python 01_first_agent.py' },
              },
            },
          ],
          samples: { python: 'typescript/02-applications/01-readme' },
        },
      }
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'maps python to typescript/02-applications/01-readme, which is a typescript sample'
    )
  })

  it('requires a lesson source for every language mapped by a workshop family', async () => {
    configureTypeScriptWorkshop()

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Sample family agent-fundamentals lesson first-agent has no typescript source'
    )
  })

  it('rejects compound assembly run commands that cannot safely select the SDK implementation', async () => {
    const source = {
      path: '01_first_agent.ts',
      run: 'npx tsx 01_first_agent.ts && echo complete',
    }
    configureTypeScriptWorkshop(source)
    write(`typescript/01-learn/01-workshop/${source.path}`, 'console.log("agent")\n')

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Workshop lesson first-agent uses a compound run command that cannot be safely prefixed with STRANDS_IMPLEMENTATION=sdk'
    )
  })

  it.each([
    ['description', 'Inspect {process.env.X} before continuing.', '"{"'],
    ['description', 'Inspect the closing } delimiter.', '"}"'],
    ['checkpoint', 'Render a <b> tag.', '"<"'],
  ] as const)('rejects unsafe MDX control characters in assembly lesson %s', async (field, value, character) => {
    const source = { path: '01_first_agent.ts', run: 'npx tsx 01_first_agent.ts' }
    configureTypeScriptWorkshop(source)
    updateManifest((manifest) => {
      const lesson = manifest.families!['agent-fundamentals']!.lessons[0]!
      lesson[field] = value
    })
    write(`typescript/01-learn/01-workshop/${source.path}`, 'console.log("agent")\n')

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      `Workshop lesson first-agent ${field} contains MDX control character ${character} outside a code span or fenced code block`
    )
  })

  it('allows MDX control characters inside inline and fenced code', async () => {
    const source = { path: '01_first_agent.ts', run: 'npx tsx 01_first_agent.ts' }
    configureTypeScriptWorkshop(source)
    updateManifest((manifest) => {
      const lesson = manifest.families!['agent-fundamentals']!.lessons[0]!
      lesson.description = 'Inspect `{status, eta}` before continuing.'
      lesson.checkpoint = ['The literal markup remains code:', '', '```html', '<b>{status}</b>', '```'].join('\n')
    })
    write(`typescript/01-learn/01-workshop/${source.path}`, 'console.log("agent")\n')

    await buildSampleGuides({ sourceDir, outputDir })

    const lesson = readFileSync(path.join(outputDir, 'typescript/workshop/first-agent.mdx'), 'utf8')
    expect(lesson).toContain('Inspect `{status, eta}` before continuing.')
    expect(lesson).toContain('<b>{status}</b>')
  })

  it('uses Docker syntax highlighting for a Dockerfile lesson source', async () => {
    configureTypeScriptWorkshop({ path: 'Dockerfile', run: 'docker build -t support-app .' })
    write(
      'typescript/01-learn/01-workshop/Dockerfile',
      ['FROM node:22-alpine', 'WORKDIR /app', 'COPY . .', 'CMD ["npm", "start"]', ''].join('\n')
    )

    await buildSampleGuides({ sourceDir, outputDir })

    const lesson = readFileSync(path.join(outputDir, 'typescript/workshop/first-agent.mdx'), 'utf8')
    expect(lesson).toContain('```dockerfile')
  })

  it('rejects a lesson section id without a matching section declaration', async () => {
    configureTypeScriptWorkshop({ path: 'src/01_first_agent.ts', run: 'npm run lesson:1' })
    updateManifest((manifest) => {
      manifest.families!['agent-fundamentals']!.lessons[0]!.sectionId = 'fundamentals'
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Sample family agent-fundamentals lesson first-agent references unknown section fundamentals'
    )
  })

  it('requires every available workshop section to contain a lesson', async () => {
    configureTypeScriptWorkshop({ path: 'src/01_first_agent.ts', run: 'npm run lesson:1' })
    updateManifest((manifest) => {
      const family = manifest.families!['agent-fundamentals']!
      family.sections = [
        {
          id: 'fundamentals',
          title: 'Fundamentals',
          description: 'Create the first agent.',
          outcome: 'The agent can answer one request.',
          level: 'beginner',
          durationMinutes: 15,
          status: 'available',
        },
        {
          id: 'application',
          title: 'Application',
          description: 'Build the application boundary.',
          outcome: 'The agent runs behind an application API.',
          level: 'beginner',
          durationMinutes: 20,
          status: 'available',
        },
      ]
      family.lessons[0]!.sectionId = 'fundamentals'
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Sample family agent-fundamentals available section application must define at least one lesson'
    )
  })

  it('does not allow a planned workshop section to publish lessons', async () => {
    configureTypeScriptWorkshop({ path: 'src/01_first_agent.ts', run: 'npm run lesson:1' })
    updateManifest((manifest) => {
      const family = manifest.families!['agent-fundamentals']!
      family.sections = [
        {
          id: 'deployment',
          title: 'Deployment',
          description: 'Package and deploy the application.',
          outcome: 'The application runs outside local development.',
          level: 'intermediate',
          durationMinutes: 30,
          status: 'planned',
        },
      ]
      family.lessons[0]!.sectionId = 'deployment'
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Sample family agent-fundamentals planned section deployment must not define lessons'
    )
  })

  it('requires lessons to follow the declared workshop section order', async () => {
    configureTypeScriptWorkshop({ path: 'src/01_first_agent.ts', run: 'npm run lesson:1' })
    updateManifest((manifest) => {
      const family = manifest.families!['agent-fundamentals']!
      family.sections = [
        {
          id: 'fundamentals',
          title: 'Fundamentals',
          description: 'Create the first agent.',
          outcome: 'The agent can answer one request.',
          level: 'beginner',
          durationMinutes: 15,
          status: 'available',
        },
        {
          id: 'application',
          title: 'Application',
          description: 'Build the application boundary.',
          outcome: 'The agent runs behind an application API.',
          level: 'beginner',
          durationMinutes: 20,
          status: 'available',
        },
      ]
      const firstLesson = family.lessons[0]!
      family.lessons = [
        { ...firstLesson, id: 'build-application', sectionId: 'application' },
        { ...firstLesson, sectionId: 'fundamentals' },
      ]
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Sample family agent-fundamentals lessons must follow the declared section order'
    )
  })

  it('rejects a workshop lesson source symlink that resolves outside its sample directory', async () => {
    configureTypeScriptWorkshop({ path: 'src/escaped.ts', run: 'npm run lesson:1' })
    const sourcePath = path.join(sourceDir, 'typescript/01-learn/01-workshop/src/escaped.ts')
    const outsidePath = path.join(fixtureDir, 'outside-lesson.ts')
    mkdirSync(path.dirname(sourcePath), { recursive: true })
    writeFileSync(outsidePath, 'console.log("outside")\n')
    symlinkSync(outsidePath, sourcePath, 'file')

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'typescript/01-learn/01-workshop workshop lesson first-agent source resolves outside its sample directory'
    )
  })

  it('preserves workshop exclusion when reading a legacy manifest without editorial metadata', async () => {
    updateManifest((manifest) => {
      delete manifest.catalog
      delete manifest.collections
      for (const sample of manifest.samples) {
        delete sample.docs
        delete sample.family
      }
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).resolves.toMatchObject({ sampleCount: 2 })
    expect(
      (readdirSync(outputDir, { recursive: true }) as string[]).filter((file) => file.endsWith('.md')).sort()
    ).toEqual(['python/notebook.md', 'typescript/readme.md'])
    const readme = readFileSync(path.join(outputDir, 'typescript/readme.md'), 'utf8')
    expect(readme).toContain('catalogMode: "legacy"')
    expect(readme).not.toMatch(/^collection:/m)
  })

  it('rejects collections without the curated catalog marker', async () => {
    updateManifest((manifest) => {
      delete manifest.catalog
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Samples manifest collections require catalog: "curated"'
    )
  })

  it('rejects the curated catalog marker without collections', async () => {
    updateManifest((manifest) => {
      delete manifest.collections
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Curated samples manifest must define collections'
    )
  })

  it('allows unpublished README changes in local previews', async () => {
    write('typescript/02-applications/01-readme/README.md', '# README guide\n\nUncommitted preview.\n')

    await buildSampleGuides({ sourceDir, outputDir })

    expect(readFileSync(path.join(outputDir, 'typescript/readme.md'), 'utf8')).toContain('Uncommitted preview.')
  })

  it('rejects an empty catalog when samples are required', async () => {
    updateManifest((manifest) => {
      manifest.collections = []
      manifest.samples = []
    })

    await expect(buildSampleGuides({ sourceDir, outputDir, requireSamples: true })).rejects.toThrow(
      'Samples source must contain at least one sample.'
    )
  })

  it('falls back to the configured notebook when README.md is missing', async () => {
    await buildSampleGuides({ sourceDir, outputDir })

    const notebook = readFileSync(path.join(outputDir, 'python/notebook.md'), 'utf8')
    expect(notebook).toContain('Notebook introduction.')
    expect(notebook).toContain('print("shown")')
    expect(notebook).not.toContain('hidden output')
    expect(notebook).not.toContain('hidden raw cell')
  })

  it('translates notebook shell commands and writefile cells for web guides', async () => {
    write(
      'python/02-applications/02-notebook/guide.ipynb',
      JSON.stringify({
        metadata: { language_info: { name: 'Python' } },
        cells: [
          {
            cell_type: 'code',
            source: ['# Install dependencies\n', '!pip install strands-agents \\\n', '  strands-agents-tools'],
          },
          {
            cell_type: 'code',
            source: ['%%writefile src/agent.py\n', 'from strands import Agent\n', '\n', 'agent = Agent()'],
          },
          {
            cell_type: 'code',
            source: ['%%writefile requirements.txt\n', 'strands-agents'],
          },
          {
            cell_type: 'code',
            source: ['print("Notebook state")\n', '!pip show strands-agents'],
          },
        ],
      })
    )

    await buildSampleGuides({ sourceDir, outputDir })

    const notebook = readFileSync(path.join(outputDir, 'python/notebook.md'), 'utf8')
    expect(notebook).toContain(
      ['```bash', '# Install dependencies', 'pip install strands-agents \\', '  strands-agents-tools', '```'].join('\n')
    )
    expect(notebook).toContain('**File:** `src/agent.py`')
    expect(notebook).toContain(['```python', 'from strands import Agent', '', 'agent = Agent()', '```'].join('\n'))
    expect(notebook).toContain('**File:** `requirements.txt`')
    expect(notebook).toContain(['```text', 'strands-agents', '```'].join('\n'))
    expect(notebook).not.toContain('%%writefile')
    expect(notebook).toContain('**Jupyter notebook cell:**')
    expect(notebook).toContain(['```text', 'print("Notebook state")', '!pip show strands-agents', '```'].join('\n'))
  })

  it('handles many isolated backticks without variadic argument exhaustion', async () => {
    const content = `value = "${'` '.repeat(120_000)}done"`
    write(
      'python/02-applications/02-notebook/guide.ipynb',
      JSON.stringify({
        metadata: { language_info: { name: 'Python' } },
        cells: [{ cell_type: 'code', source: [content] }],
      })
    )

    await expect(buildSampleGuides({ sourceDir, outputDir })).resolves.toMatchObject({ sampleCount: 2 })
    expect(readFileSync(path.join(outputDir, 'python/notebook.md'), 'utf8')).toContain('done')
  })

  it('rejects sample paths outside the checkout', async () => {
    updateManifest((manifest) => {
      manifest.samples[0]!.path = '../outside'
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow('must stay within the samples checkout')
  })

  it('rejects a sample symlink that resolves outside the checkout', async () => {
    const samplePath = path.join(sourceDir, 'typescript/02-applications/01-readme')
    const outsidePath = path.join(fixtureDir, 'outside-sample')
    rmSync(samplePath, { recursive: true, force: true })
    mkdirSync(outsidePath)
    writeFileSync(path.join(outsidePath, 'README.md'), '# Outside\n')
    symlinkSync(outsidePath, samplePath, 'dir')

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow('resolves outside the samples checkout')
  })

  it('rejects duplicate sample slugs', async () => {
    updateManifest((manifest) => {
      manifest.samples[0]!.slug = 'typescript/shared'
      manifest.samples[1]!.language = 'typescript'
      manifest.samples[1]!.slug = 'typescript/shared'
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Duplicate sample slug: typescript/shared'
    )
  })

  it('rejects samples that reference an unknown category', async () => {
    updateManifest((manifest) => {
      manifest.samples[0]!.category = 'missing'
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'references unknown category typescript/missing'
    )
  })

  it('requires an explicit canonical slug in curated manifests', async () => {
    updateManifest((manifest) => {
      delete manifest.samples[0]!.slug
    })
    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'typescript/02-applications/01-readme has no canonical catalog slug'
    )
  })

  it('rejects duplicate collection membership', async () => {
    updateManifest((manifest) => {
      manifest.collections![0]!.samples.push('typescript/02-applications/01-readme')
    })
    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Duplicate sample typescript/02-applications/01-readme in collection end-to-end'
    )
  })

  it('rejects samples assigned to more than one collection', async () => {
    updateManifest((manifest) => {
      manifest.collections![1]!.samples.push('typescript/02-applications/01-readme')
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Sample typescript/02-applications/01-readme belongs to multiple collections: end-to-end, amplifying-ai'
    )
  })

  it('rejects collections that publish unknown samples', async () => {
    updateManifest((manifest) => {
      manifest.collections![0]!.samples = ['missing/sample']
    })
    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Collection end-to-end references unknown sample missing/sample'
    )
  })

  it('rejects ambiguous published family languages', async () => {
    updateManifest((manifest) => {
      manifest.samples[0]!.family = 'shared'
      manifest.samples[1]!.language = 'typescript'
      manifest.samples[1]!.slug = 'typescript/notebook'
      manifest.samples[1]!.family = 'shared'
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Duplicate published sample family language: shared/typescript'
    )
  })

  it('rejects published family members assigned to different collections', async () => {
    updateManifest((manifest) => {
      manifest.samples[0]!.family = 'shared'
      manifest.samples[1]!.family = 'shared'
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Published sample family shared belongs to multiple collections: end-to-end, amplifying-ai'
    )
  })

  it('requires documentation links for published samples', async () => {
    updateManifest((manifest) => {
      delete manifest.samples[0]!.docs
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Published sample typescript/02-applications/01-readme has no documentation links'
    )
  })

  it('rejects unknown manifest fields', async () => {
    updateManifest((manifest) => {
      Object.assign(manifest, { repository: 'unexpected/repository' })
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow('Unrecognized key')
  })

  it('rejects unknown category fields', async () => {
    updateManifest((manifest) => {
      Object.assign(manifest.categories[0]!, { unexpected: true })
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow('Unrecognized key')
  })

  it('rejects unknown sample fields', async () => {
    updateManifest((manifest) => {
      Object.assign(manifest.samples[0]!, { unexpected: true })
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow('Unrecognized key')
  })

  it('rejects non-HTTPS documentation links', async () => {
    updateManifest((manifest) => {
      manifest.samples[0]!.docs = [{ label: 'Unsafe', url: 'javascript:alert(1)' }]
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow('must use https')
  })

  it('rejects unsupported sample languages', async () => {
    updateManifest((manifest) => {
      manifest.samples[0]!.language = 'ruby'
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(/python|typescript/)
  })

  it('rejects slugs outside the sample language route', async () => {
    updateManifest((manifest) => {
      manifest.samples[0]!.slug = 'python/readme'
    })

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      /must begin with the sample language.*typescript/
    )
  })

  it('rejects unsafe link protocols', async () => {
    write('typescript/02-applications/01-readme/README.md', '[Unsafe](javascript:alert(1))\n')

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Sample guide contains an unsafe javascript: URL'
    )
  })

  it('rejects protocol-relative URLs', async () => {
    write('typescript/02-applications/01-readme/README.md', '[Unsafe](//evil.example/path)\n')

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Sample guide contains a protocol-relative URL'
    )
  })

  it('rejects snippet directives in imported content', async () => {
    write(
      'typescript/02-applications/01-readme/README.md',
      ['```text', '---8<--- "../../../.git/config"', '```'].join('\n')
    )

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Sample guide contains a prohibited --8<-- snippet directive'
    )
  })

  it('rejects snippet directives decoded from embedded HTML', async () => {
    write(
      'typescript/02-applications/01-readme/README.md',
      '<pre><code>--8&lt;-- "../../../.git/config"</code></pre>\n'
    )

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'Sample guide contains a prohibited --8<-- snippet directive'
    )
  })

  it('rewrites repo-root links to commit-pinned GitHub URLs', async () => {
    write('shared/example.ts', 'export const shared = true\n')
    write('typescript/02-applications/01-readme/README.md', '[Shared](/shared/example.ts?plain=1#L1)\n')
    const commit = git('rev-parse', 'HEAD')

    await buildSampleGuides({ sourceDir, outputDir })

    expect(readFileSync(path.join(outputDir, 'typescript/readme.md'), 'utf8')).toContain(
      `https://github.com/strands-agents/samples/blob/${commit}/shared/example.ts?plain=1#L1`
    )
  })

  it('warns when a relative file link is missing', async () => {
    write('typescript/02-applications/01-readme/README.md', '[Missing file](missing.txt)\n')
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const commit = git('rev-parse', 'HEAD')

    await buildSampleGuides({ sourceDir, outputDir })

    expect(readFileSync(path.join(outputDir, 'typescript/readme.md'), 'utf8')).toContain(
      `https://github.com/strands-agents/samples/blob/${commit}/typescript/02-applications/01-readme/missing.txt`
    )
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('links to missing relative target missing.txt'))
  })

  it('rejects a missing relative image', async () => {
    write('typescript/02-applications/01-readme/README.md', '![Missing image](missing.png)\n')

    await expect(buildSampleGuides({ sourceDir, outputDir })).rejects.toThrow(
      'links to missing relative image missing.png'
    )
  })

  it('derives missing image alt text from a descriptive filename', async () => {
    write('typescript/02-applications/01-readme/images/architecture_2.png', 'architecture')
    write('typescript/02-applications/01-readme/README.md', '# README guide\n\n![](images/architecture_2.png)\n')

    await buildSampleGuides({ sourceDir, outputDir })

    expect(readFileSync(path.join(outputDir, 'typescript/readme.md'), 'utf8')).toContain(
      '![README guide: Architecture diagram 2]'
    )
  })

  it.each(['image.png', '1.png'])('uses fallback alt text for the generic filename %s', async (fileName) => {
    write(`typescript/02-applications/01-readme/images/${fileName}`, 'image')
    write('typescript/02-applications/01-readme/README.md', `# README guide\n\n![](images/${fileName})\n`)
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const commit = git('rev-parse', 'HEAD')

    await buildSampleGuides({ sourceDir, outputDir })

    expect(readFileSync(path.join(outputDir, 'typescript/readme.md'), 'utf8')).toContain(
      `![README guide illustration](https://raw.githubusercontent.com/strands-agents/samples/${commit}/typescript/02-applications/01-readme/images/${fileName})`
    )
    expect(warning).toHaveBeenCalledTimes(1)
    expect(warning).toHaveBeenCalledWith(
      'typescript/02-applications/01-readme/README.md contains an image without alt text or a descriptive filename; using fallback alt text "README guide illustration"'
    )
  })

  it('keeps a section heading when prose appears before the first H1', async () => {
    write(
      'typescript/02-applications/01-readme/README.md',
      ['Introductory prose without a source title.', '', '# Important section', '', 'Section content.'].join('\n')
    )

    await buildSampleGuides({ sourceDir, outputDir })

    const readme = readFileSync(path.join(outputDir, 'typescript/readme.md'), 'utf8')
    expect(readme).toContain('Introductory prose without a source title.')
    expect(readme).toContain('## Important section')
  })

  it('normalizes skipped heading levels beneath the page title', async () => {
    write(
      'typescript/02-applications/01-readme/README.md',
      [
        '# README guide',
        '',
        '#### First section',
        '',
        '#### Sibling section',
        '',
        '###### Nested section',
        '',
        '## Back',
        '',
        '##### Nested again',
      ].join('\n')
    )

    await buildSampleGuides({ sourceDir, outputDir })

    const readme = readFileSync(path.join(outputDir, 'typescript/readme.md'), 'utf8')
    expect(readme.match(/^#{2,6} .+$/gm)).toEqual([
      '## First section',
      '## Sibling section',
      '### Nested section',
      '## Back',
      '### Nested again',
    ])
  })

  it('preserves authored descriptions instead of deriving them from guide prose', async () => {
    updateManifest((manifest) => {
      manifest.samples[0]!.description = 'Short description.'
    })
    write(
      'typescript/02-applications/01-readme/README.md',
      [
        '# README guide',
        '',
        'This guide explains how the sample works and which components it uses.',
        '',
        '| Feature | Description |',
        '| --- | --- |',
        '| Deployment | Runs the complete application |',
        '',
        'It also covers how the pieces fit together, the commands needed to run the example locally, and how to verify the resulting agent behavior.',
      ].join('\n')
    )
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await buildSampleGuides({ sourceDir, outputDir })

    const readme = readFileSync(path.join(outputDir, 'typescript/readme.md'), 'utf8')
    const description = JSON.parse(readme.match(/^description: (.+)$/m)![1]!) as string
    expect(description).toBe('Short description.')
    expect(warning).toHaveBeenCalledTimes(1)
    expect(warning).toHaveBeenCalledWith(
      'Sample description lengths outside 140-160 characters: 1/2 (1 short, 0 long); preserving samples.json values; update metadata in strands-agents/samples'
    )
  })

  it('preserves authored coming-soon descriptions', async () => {
    updateManifest((manifest) => {
      manifest.samples[0]!.description = 'Stream responses (Coming Soon)'
    })
    write('typescript/02-applications/01-readme/README.md', '# Streaming in Strands Agents\n\nComing Soon\n')
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await buildSampleGuides({ sourceDir, outputDir })

    const readme = readFileSync(path.join(outputDir, 'typescript/readme.md'), 'utf8')
    const description = JSON.parse(readme.match(/^description: (.+)$/m)![1]!) as string
    expect(description).toBe('Stream responses (Coming Soon)')
    expect(warning).toHaveBeenCalledTimes(1)
    expect(warning).toHaveBeenCalledWith(
      'Sample description lengths outside 140-160 characters: 1/2 (1 short, 0 long); preserving samples.json values; update metadata in strands-agents/samples'
    )
  })

  it('preserves long authored descriptions', async () => {
    const authored =
      'This deliberately long but accurate description explains the sample behavior, its primary components, the expected workflow, and the verification steps that readers follow when running the complete application locally.'
    updateManifest((manifest) => {
      manifest.samples[0]!.description = authored
    })
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await buildSampleGuides({ sourceDir, outputDir })

    const readme = readFileSync(path.join(outputDir, 'typescript/readme.md'), 'utf8')
    const description = JSON.parse(readme.match(/^description: (.+)$/m)![1]!) as string
    expect(description).toBe(authored)
    expect(warning).toHaveBeenCalledTimes(1)
    expect(warning).toHaveBeenCalledWith(
      'Sample description lengths outside 140-160 characters: 1/2 (0 short, 1 long); preserving samples.json values; update metadata in strands-agents/samples'
    )
  })

  it('counts non-BMP characters as one code point when validating descriptions', async () => {
    const authored = `${'a'.repeat(159)}😀`
    updateManifest((manifest) => {
      manifest.samples[0]!.description = authored
    })
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await buildSampleGuides({ sourceDir, outputDir })

    const readme = readFileSync(path.join(outputDir, 'typescript/readme.md'), 'utf8')
    const description = JSON.parse(readme.match(/^description: (.+)$/m)![1]!) as string
    expect(description).toBe(authored)
    expect(warning).not.toHaveBeenCalled()
  })
})
