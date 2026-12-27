import { execFile } from 'node:child_process'
import { mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { z } from 'astro/zod'
import type { Root, RootContent } from 'mdast'
import { toString } from 'mdast-util-to-string'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import remarkStringify from 'remark-stringify'
import TurndownService from 'turndown'
import { unified } from 'unified'
import { visit } from 'unist-util-visit'
import {
  CANONICAL_SAMPLES_REPOSITORY,
  SAMPLE_LANGUAGES,
  sampleFamilyIdSchema as familyIdSchema,
  sampleNonEmptyStringSchema as nonEmptyString,
  sampleWorkshopFamilyDefinitionSchema,
  type SampleLanguage,
  type SampleWorkshopLessonReference,
} from '../../src/config/samples'

const execFileAsync = promisify(execFile)

const MAX_MANIFEST_BYTES = 2 * 1024 * 1024
const MAX_GUIDE_BYTES = 2 * 1024 * 1024
const MIN_DESCRIPTION_LENGTH = 140
const MAX_DESCRIPTION_LENGTH = 160
const SNIPPET_DIRECTIVE_PATTERN = /^-+8<-+\s*"[^"]+"$/
// Legacy manifests treat the ordered 01-learn curricula as workshop content, not standalone guides.
const WORKSHOP_SAMPLE_PREFIXES = ['python/01-learn/', 'typescript/01-learn/', 'rust/01-learn/']

const htmlConverter = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
})
htmlConverter.remove(['script', 'style', 'iframe', 'object', 'embed', 'form'])
htmlConverter.addRule('sampleBreak', {
  filter: 'br',
  replacement: () => ' ',
})
htmlConverter.addRule('sampleVideo', {
  filter: 'video',
  replacement: (_content, node) => {
    const element = node as Element
    const src = element.getAttribute('src') ?? element.querySelector('source')?.getAttribute('src')
    return src?.trim() ? `\n\n[Watch the sample video](${src.trim()})\n\n` : ''
  },
})

const languageSchema = nonEmptyString.transform((value) => value.toLowerCase()).pipe(z.enum(SAMPLE_LANGUAGES))

const relativePathSchema = nonEmptyString
  .refine((value) => !value.includes('\\'), 'must use forward slashes')
  .transform((value) => path.posix.normalize(value.replace(/^\.\/+/, '')))
  .refine(
    (value) =>
      value !== '' && value !== '.' && value !== '..' && !value.startsWith('../') && !path.posix.isAbsolute(value),
    'must stay within the samples checkout'
  )

const slugSchema = nonEmptyString
  .transform((value) => value.replace(/^\/+|\/+$/g, ''))
  .pipe(relativePathSchema)
  .refine(
    (value) => /^[a-z0-9][a-z0-9/-]*$/.test(value),
    'may contain only lowercase letters, numbers, hyphens, and slashes'
  )

const categorySchema = z
  .object({
    language: languageSchema,
    id: nonEmptyString,
    label: nonEmptyString,
  })
  .strict()

const collectionSchema = z
  .object({
    id: nonEmptyString,
    label: nonEmptyString,
    description: nonEmptyString.optional(),
    samples: z.array(nonEmptyString),
  })
  .strict()

const familyMetadataSchema = sampleWorkshopFamilyDefinitionSchema.transform((family, context) => {
  const lessons = family.lessons.map((lesson, lessonIndex) => {
    const sources = { ...lesson.sources }
    for (const language of SAMPLE_LANGUAGES) {
      const source = sources[language]
      if (!source) continue
      const parsedPath = relativePathSchema.safeParse(source.path)
      if (!parsedPath.success) {
        for (const issue of parsedPath.error.issues) {
          context.addIssue({
            ...issue,
            path: ['lessons', lessonIndex, 'sources', language, 'path', ...issue.path],
          })
        }
        continue
      }
      sources[language] = { ...source, path: parsedPath.data }
    }
    return { ...lesson, sources }
  })
  const implementationSources = family.implementationSources ? { ...family.implementationSources } : undefined
  for (const language of SAMPLE_LANGUAGES) {
    const languageSources = implementationSources?.[language]
    if (!languageSources) continue
    const normalizedSources = { ...languageSources }
    for (const implementation of ['harness', 'sdk'] as const) {
      const source = languageSources[implementation]
      const parsedPath = relativePathSchema.safeParse(source.path)
      if (!parsedPath.success) {
        for (const issue of parsedPath.error.issues) {
          context.addIssue({
            ...issue,
            path: ['implementationSources', language, implementation, 'path', ...issue.path],
          })
        }
        continue
      }
      normalizedSources[implementation] = { ...source, path: parsedPath.data }
    }
    implementationSources![language] = normalizedSources
  }
  return { ...family, lessons, ...(implementationSources ? { implementationSources } : {}) }
})

const documentationSchema = z
  .object({
    label: nonEmptyString,
    url: z.string().url().startsWith('https://', 'must use https'),
  })
  .strict()

const sampleSchema = z
  .object({
    id: nonEmptyString.optional(),
    slug: nonEmptyString.optional(),
    language: languageSchema,
    category: nonEmptyString,
    categoryLabel: nonEmptyString.optional(),
    title: nonEmptyString,
    description: nonEmptyString,
    tags: z.array(nonEmptyString).optional(),
    path: relativePathSchema,
    notebook: relativePathSchema.optional(),
    url: nonEmptyString.optional(),
    docs: z.array(documentationSchema).optional(),
    family: familyIdSchema.optional(),
  })
  .strict()
  .transform((sample, context) => {
    const segments = sample.path.split('/')
    const derivedSlug = [segments[0], ...segments.slice(2).map((segment) => segment.replace(/^\d+-/, ''))].join('/')
    const slug = slugSchema.safeParse(sample.slug ?? derivedSlug)
    if (!slug.success) {
      context.addIssue({
        code: 'custom',
        path: ['slug'],
        message: slug.error.issues.map((issue) => issue.message).join(', '),
      })
      return z.NEVER
    }
    if (slug.data.split('/')[0] !== sample.language) {
      context.addIssue({
        code: 'custom',
        path: ['slug'],
        message: `must begin with the sample language "${sample.language}/"`,
      })
      return z.NEVER
    }
    return {
      id: sample.id ?? sample.path,
      hasCanonicalSlug: sample.slug !== undefined,
      language: sample.language,
      category: sample.category,
      title: sample.title,
      description: sample.description,
      path: sample.path,
      notebook: sample.notebook,
      slug: slug.data,
      docs: sample.docs ?? [],
      family: sample.family,
    }
  })

const manifestSchema = z
  .object({
    version: z.literal(1),
    catalog: z.literal('curated').optional(),
    categories: z.array(categorySchema),
    collections: z.array(collectionSchema).optional(),
    families: z.record(familyIdSchema, familyMetadataSchema).optional(),
    samples: z.array(sampleSchema),
  })
  .strict()
type ParsedManifest = z.infer<typeof manifestSchema>
type WorkshopFamilyDefinition = z.infer<typeof familyMetadataSchema>
type WorkshopLessonDefinition = WorkshopFamilyDefinition['lessons'][number]
type WorkshopSectionDefinition = NonNullable<WorkshopFamilyDefinition['sections']>[number]

function workshopSectionForLesson(
  family: WorkshopFamilyDefinition,
  lesson: WorkshopLessonDefinition
): WorkshopSectionDefinition | undefined {
  if (!family.sections) return undefined
  if (lesson.sectionId) return family.sections.find((section) => section.id === lesson.sectionId)
  if (lesson.section) return family.sections.find((section) => section.title === lesson.section)
  return undefined
}

function parseManifest(value: unknown) {
  const manifest: ParsedManifest = manifestSchema.parse(value)
  const catalogMode = manifest.catalog === 'curated' ? 'curated' : 'legacy'
  const curated = catalogMode === 'curated'
  if (curated && manifest.collections === undefined) {
    throw new Error('Curated samples manifest must define collections')
  }
  if (!curated && manifest.collections !== undefined) {
    throw new Error('Samples manifest collections require catalog: "curated"')
  }
  if (!curated && manifest.families !== undefined) {
    throw new Error('Samples manifest families require catalog: "curated"')
  }

  const categoryLabels = new Map<string, string>()
  for (const category of manifest.categories) {
    const key = `${category.language}/${category.id}`
    if (categoryLabels.has(key)) throw new Error(`Duplicate sample category: ${key}`)
    categoryLabels.set(key, category.label)
  }

  const collections = new Map<string, { id: string; label: string; description?: string; order: number }>()
  const collectionMembership = new Map<string, string>()
  for (const [order, collection] of (manifest.collections ?? []).entries()) {
    if (collections.has(collection.id)) throw new Error(`Duplicate sample collection: ${collection.id}`)
    collections.set(collection.id, {
      id: collection.id,
      label: collection.label,
      description: collection.description,
      order,
    })
    const members = new Set<string>()
    for (const sampleId of collection.samples) {
      if (members.has(sampleId)) {
        throw new Error(`Duplicate sample ${sampleId} in collection ${collection.id}`)
      }
      members.add(sampleId)
      const existingCollection = collectionMembership.get(sampleId)
      if (existingCollection) {
        throw new Error(`Sample ${sampleId} belongs to multiple collections: ${existingCollection}, ${collection.id}`)
      }
      collectionMembership.set(sampleId, collection.id)
    }
  }

  const familyDefinitions = new Map<string, z.infer<typeof familyMetadataSchema> & { id: string; order: number }>()
  const familySampleMembership = new Map<string, string>()
  for (const [order, [familyId, metadata]] of Object.entries(manifest.families ?? {}).entries()) {
    const sectionIds = new Set<string>()
    const sectionTitles = new Set<string>()
    for (const section of metadata.sections ?? []) {
      if (sectionIds.has(section.id)) {
        throw new Error(`Duplicate section ${section.id} in sample family ${familyId}`)
      }
      if (sectionTitles.has(section.title)) {
        throw new Error(`Duplicate section title ${section.title} in sample family ${familyId}`)
      }
      sectionIds.add(section.id)
      sectionTitles.add(section.title)
    }

    const lessonIds = new Set<string>()
    const sectionOrder = new Map((metadata.sections ?? []).map((section, index) => [section.id, index]))
    const lessonCountBySection = new Map<string, number>()
    let previousSectionOrder = -1
    for (const lesson of metadata.lessons) {
      if (lessonIds.has(lesson.id)) {
        throw new Error(`Duplicate lesson ${lesson.id} in sample family ${familyId}`)
      }
      lessonIds.add(lesson.id)
      if (metadata.sections || lesson.sectionId) {
        const section = workshopSectionForLesson(metadata, lesson)
        if (!section) {
          throw new Error(
            `Sample family ${familyId} lesson ${lesson.id} references unknown section ${
              lesson.sectionId ?? lesson.section ?? 'unset'
            }`
          )
        }
        if (lesson.section && lesson.section !== section.title) {
          throw new Error(
            `Sample family ${familyId} lesson ${lesson.id} section title does not match section ${section.id}`
          )
        }
        if (section.status === 'planned') {
          throw new Error(`Sample family ${familyId} planned section ${section.id} must not define lessons`)
        }
        const currentSectionOrder = sectionOrder.get(section.id)!
        if (currentSectionOrder < previousSectionOrder) {
          throw new Error(`Sample family ${familyId} lessons must follow the declared section order`)
        }
        previousSectionOrder = currentSectionOrder
        lessonCountBySection.set(section.id, (lessonCountBySection.get(section.id) ?? 0) + 1)
      }
      for (const language of SAMPLE_LANGUAGES) {
        const hasSample = metadata.samples[language] !== undefined
        const hasSource = lesson.sources[language] !== undefined
        if (hasSample && !hasSource) {
          throw new Error(`Sample family ${familyId} lesson ${lesson.id} has no ${language} source`)
        }
        if (!hasSample && hasSource) {
          throw new Error(
            `Sample family ${familyId} lesson ${lesson.id} has a source for unmapped language ${language}`
          )
        }
      }
    }
    const hasAssemblyLessons = metadata.lessons.some((lesson) => lesson.implementation === 'assembly')
    for (const language of SAMPLE_LANGUAGES) {
      const hasSample = metadata.samples[language] !== undefined
      const hasImplementationSources = metadata.implementationSources?.[language] !== undefined
      if (hasAssemblyLessons && hasSample && !hasImplementationSources) {
        throw new Error(`Sample family ${familyId} has no ${language} implementation sources`)
      }
      if (!hasSample && hasImplementationSources) {
        throw new Error(`Sample family ${familyId} has implementation sources for unmapped language ${language}`)
      }
    }
    for (const section of metadata.sections ?? []) {
      if (section.status === 'available' && !lessonCountBySection.has(section.id)) {
        throw new Error(`Sample family ${familyId} available section ${section.id} must define at least one lesson`)
      }
    }

    const familySampleIds = new Set<string>()
    for (const sampleId of Object.values(metadata.samples)) {
      if (sampleId === undefined) continue
      if (familySampleIds.has(sampleId)) {
        throw new Error(`Duplicate sample ${sampleId} in sample family ${familyId}`)
      }
      familySampleIds.add(sampleId)
      const existingFamily = familySampleMembership.get(sampleId)
      if (existingFamily) {
        throw new Error(`Sample ${sampleId} belongs to multiple families: ${existingFamily}, ${familyId}`)
      }
      familySampleMembership.set(sampleId, familyId)
    }

    familyDefinitions.set(familyId, { id: familyId, order, ...metadata })
  }

  const ids = new Set<string>()
  const paths = new Set<string>()
  const slugs = new Set<string>()
  const samples = manifest.samples.map((sample) => {
    if (ids.has(sample.id)) throw new Error(`Duplicate sample id: ${sample.id}`)
    ids.add(sample.id)
    if (paths.has(sample.path)) throw new Error(`Duplicate sample path: ${sample.path}`)
    paths.add(sample.path)
    if (slugs.has(sample.slug)) throw new Error(`Duplicate sample slug: ${sample.slug}`)
    slugs.add(sample.slug)
    if (curated && !sample.hasCanonicalSlug) {
      throw new Error(`${sample.id} has no canonical catalog slug`)
    }

    const category = `${sample.language}/${sample.category}`
    const categoryLabel = categoryLabels.get(category)
    if (categoryLabel === undefined) throw new Error(`${sample.path} references unknown category ${category}`)

    const collectionId = collectionMembership.get(sample.id)
    const collection = collectionId ? collections.get(collectionId) : undefined
    const familyMetadata = sample.family ? familyDefinitions.get(sample.family) : undefined

    return {
      ...sample,
      catalogMode,
      categoryLabel,
      docs: curated ? sample.docs : [],
      family: curated ? sample.family : undefined,
      familyMetadata: curated ? familyMetadata : undefined,
      collection: curated ? collection : undefined,
    }
  })
  const samplesById = new Map(samples.map((sample) => [sample.id, sample]))
  const routeSlugs = new Set(slugs)
  for (const sample of samples) {
    for (const lesson of sample.familyMetadata?.lessons ?? []) {
      const lessonSlug = `${sample.slug}/${lesson.id}`
      if (routeSlugs.has(lessonSlug)) throw new Error(`Duplicate sample guide slug: ${lessonSlug}`)
      routeSlugs.add(lessonSlug)
    }
  }

  for (const [sampleId, collectionId] of collectionMembership) {
    if (!ids.has(sampleId)) {
      throw new Error(`Collection ${collectionId} references unknown sample ${sampleId}`)
    }
  }

  for (const [familyId, metadata] of familyDefinitions) {
    for (const [language, sampleId] of Object.entries(metadata.samples) as Array<
      [SampleLanguage, string | undefined]
    >) {
      if (sampleId === undefined) continue
      const sample = samplesById.get(sampleId)
      if (!sample) throw new Error(`Sample family ${familyId} references unknown sample ${sampleId}`)
      if (sample.language !== language) {
        throw new Error(
          `Sample family ${familyId} maps ${language} to ${sampleId}, which is a ${sample.language} sample`
        )
      }
      if (sample.family !== familyId) {
        throw new Error(`Sample family ${familyId} references ${sampleId}, whose family is ${sample.family ?? 'unset'}`)
      }
    }
  }

  for (const sample of samples) {
    if (!sample.familyMetadata) continue
    const mappedSample = sample.familyMetadata.samples[sample.language]
    if (mappedSample !== sample.id) {
      throw new Error(
        `Sample ${sample.id} declares family ${sample.family}, but that family maps ${sample.language} to ${
          mappedSample ?? 'no sample'
        }`
      )
    }
  }

  const publishedSamples = curated
    ? samples.filter((sample) => familySampleMembership.has(sample.id) || sample.collection !== undefined)
    : samples.filter((sample) => !WORKSHOP_SAMPLE_PREFIXES.some((prefix) => sample.path.startsWith(prefix)))
  const familyLanguages = new Set<string>()
  const familyCollections = new Map<string, string>()
  for (const sample of publishedSamples) {
    if (!curated) continue
    if (sample.docs.length === 0) {
      throw new Error(`Published sample ${sample.id} has no documentation links`)
    }
    if (!sample.family) continue
    const familyLanguage = `${sample.family}/${sample.language}`
    if (familyLanguages.has(familyLanguage)) {
      throw new Error(`Duplicate published sample family language: ${familyLanguage}`)
    }
    familyLanguages.add(familyLanguage)
    const collectionId = sample.collection?.id
    if (!collectionId) continue
    const familyCollection = familyCollections.get(sample.family)
    if (familyCollection && familyCollection !== collectionId) {
      throw new Error(
        `Published sample family ${sample.family} belongs to multiple collections: ${familyCollection}, ${collectionId}`
      )
    }
    familyCollections.set(sample.family, collectionId)
  }
  const orderedIds = [
    ...[...familyDefinitions.values()].flatMap((family) =>
      SAMPLE_LANGUAGES.flatMap((language) => family.samples[language] ?? [])
    ),
    ...(manifest.collections ?? []).flatMap((collection) => collection.samples),
  ]
  const catalogOrder = new Map<string, number>()
  for (const sampleId of orderedIds) {
    if (!catalogOrder.has(sampleId)) catalogOrder.set(sampleId, catalogOrder.size)
  }

  return { samples: publishedSamples, catalogOrder, catalogMode }
}

type SampleManifest = ReturnType<typeof parseManifest>
type ManifestSample = SampleManifest['samples'][number]
type ManifestFamilyMetadata = NonNullable<ManifestSample['familyMetadata']>
type ManifestWorkshopLesson = ManifestFamilyMetadata['lessons'][number]

interface BuildSampleGuidesOptions {
  sourceDir: string
  outputDir: string
  requireSamples?: boolean
}

interface SampleGuideBuild {
  repository: string
  commit: string
  sampleCount: number
}

interface GuideContext {
  sourceDir: string
  repository: string
  commit: string
  guidePath: string
  title: string
}

interface GuideSource {
  filePath: string
  repositoryPath: string
  kind: 'readme' | 'notebook'
}

interface WorkshopLessonSource {
  filePath: string
  repositoryPath: string
  sourcePath: string
  run: string
}

interface WorkshopImplementationVariant {
  code: string
  language: string
  sourcePath: string
  sourceUrl: string
}

interface WorkshopImplementationComparison {
  harness: WorkshopImplementationVariant
  sdk: WorkshopImplementationVariant
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

async function readTextFile(filePath: string, maximumBytes: number): Promise<string> {
  const fileStat = await stat(filePath)
  if (!fileStat.isFile()) throw new Error(`${filePath} must be a regular file`)
  if (fileStat.size > maximumBytes) throw new Error(`${filePath} exceeds ${maximumBytes} bytes`)
  const buffer = await readFile(filePath)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer).replace(/\r\n?/g, '\n')
  } catch {
    throw new Error(`${filePath} is not valid UTF-8`)
  }
}

async function readManifest(sourceDir: string): Promise<SampleManifest> {
  const manifestPath = await realpath(path.join(sourceDir, 'samples.json'))
  if (!isInside(sourceDir, manifestPath)) throw new Error('samples.json resolves outside the samples checkout')
  return parseManifest(JSON.parse(await readTextFile(manifestPath, MAX_MANIFEST_BYTES)) as unknown)
}

async function gitOutput(sourceDir: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd: sourceDir, encoding: 'utf8' })
    return stdout.trim()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Could not inspect samples checkout: ${message}`)
  }
}

async function resolveGuidePath(sourceDir: string, sample: ManifestSample): Promise<GuideSource> {
  const sampleRoot = await realpath(path.join(sourceDir, sample.path))
  if (!isInside(sourceDir, sampleRoot)) throw new Error(`${sample.path} resolves outside the samples checkout`)

  try {
    const readme = await realpath(path.join(sampleRoot, 'README.md'))
    if (!isInside(sampleRoot, readme)) throw new Error(`${sample.path} README resolves outside its sample directory`)
    return {
      filePath: readme,
      repositoryPath: path.posix.join(sample.path, 'README.md'),
      kind: 'readme',
    }
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) throw error
  }

  if (!sample.notebook) throw new Error(`${sample.path} has no root README.md or configured notebook`)
  const notebook = await realpath(path.join(sampleRoot, sample.notebook))
  if (!isInside(sampleRoot, notebook)) throw new Error(`${sample.path} notebook resolves outside its sample directory`)
  return {
    filePath: notebook,
    repositoryPath: path.posix.join(sample.path, sample.notebook),
    kind: 'notebook',
  }
}

async function resolveWorkshopLessonSource(
  sourceDir: string,
  sample: ManifestSample,
  lesson: ManifestWorkshopLesson
): Promise<WorkshopLessonSource> {
  const source = lesson.sources[sample.language]
  if (!source) {
    throw new Error(`Sample family ${sample.family} lesson ${lesson.id} has no ${sample.language} source`)
  }

  const sampleRoot = await realpath(path.join(sourceDir, sample.path))
  if (!isInside(sourceDir, sampleRoot)) throw new Error(`${sample.path} resolves outside the samples checkout`)

  let filePath: string
  try {
    filePath = await realpath(path.join(sampleRoot, source.path))
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) throw error
    throw new Error(`${sample.path} workshop lesson ${lesson.id} source does not exist: ${source.path}`)
  }
  if (!isInside(sampleRoot, filePath)) {
    throw new Error(`${sample.path} workshop lesson ${lesson.id} source resolves outside its sample directory`)
  }

  return {
    filePath,
    repositoryPath: path.posix.join(sample.path, source.path),
    sourcePath: source.path,
    run: source.run,
  }
}

function dedentCode(lines: string[]): string {
  while (lines[0]?.trim() === '') lines.shift()
  while (lines.at(-1)?.trim() === '') lines.pop()
  const indentation = lines.filter((line) => line.trim() !== '').map((line) => line.match(/^\s*/)?.[0].length ?? 0)
  const minimumIndentation = indentation.length > 0 ? Math.min(...indentation) : 0
  return lines.map((line) => line.slice(minimumIndentation)).join('\n')
}

function extractWorkshopRegion(
  sourceCode: string,
  region: string,
  sourcePath: string
): { code: string; startLine: number; endLine: number } {
  const startMarker = `workshop-region ${region}:start`
  const endMarker = `workshop-region ${region}:end`
  const lines = sourceCode.split('\n')
  const startLines = lines.flatMap((line, index) => (line.includes(startMarker) ? [index] : []))
  const endLines = lines.flatMap((line, index) => (line.includes(endMarker) ? [index] : []))

  if (startLines.length !== 1 || endLines.length !== 1) {
    throw new Error(`${sourcePath} must contain exactly one ${startMarker} marker and one ${endMarker} marker`)
  }
  const startIndex = startLines[0]!
  const endIndex = endLines[0]!
  if (endIndex <= startIndex + 1) {
    throw new Error(`${sourcePath} workshop region ${region} must contain code between its markers`)
  }

  return {
    code: dedentCode(lines.slice(startIndex + 1, endIndex)),
    startLine: startIndex + 2,
    endLine: endIndex,
  }
}

async function resolveWorkshopImplementationComparison(
  sourceDir: string,
  sample: ManifestSample,
  commit: string
): Promise<WorkshopImplementationComparison> {
  const sources = sample.familyMetadata?.implementationSources?.[sample.language]
  if (!sources) {
    throw new Error(`Sample family ${sample.family} has no ${sample.language} implementation sources`)
  }

  const sampleRoot = await realpath(path.join(sourceDir, sample.path))
  if (!isInside(sourceDir, sampleRoot)) throw new Error(`${sample.path} resolves outside the samples checkout`)
  const sourceCache = new Map<string, string>()

  const resolveVariant = async (implementation: 'harness' | 'sdk'): Promise<WorkshopImplementationVariant> => {
    const source = sources[implementation]
    let filePath: string
    try {
      filePath = await realpath(path.join(sampleRoot, source.path))
    } catch (error) {
      if (!hasErrorCode(error, 'ENOENT')) throw error
      throw new Error(`${sample.path} ${implementation} implementation source does not exist: ${source.path}`)
    }
    if (!isInside(sampleRoot, filePath)) {
      throw new Error(`${sample.path} ${implementation} implementation source resolves outside its sample directory`)
    }

    let sourceCode = sourceCache.get(filePath)
    if (sourceCode === undefined) {
      sourceCode = await readTextFile(filePath, MAX_GUIDE_BYTES)
      sourceCache.set(filePath, sourceCode)
    }
    const region = extractWorkshopRegion(sourceCode, source.region, source.path)
    const repositoryPath = path.posix.join(sample.path, source.path)
    return {
      code: region.code,
      language: fileLanguage(source.path, sample.language),
      sourcePath: source.path,
      sourceUrl: `${lessonSourceUrl(commit, repositoryPath)}#L${region.startLine}-L${region.endLine}`,
    }
  }

  return {
    harness: await resolveVariant('harness'),
    sdk: await resolveVariant('sdk'),
  }
}

function notebookSource(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every((line) => typeof line === 'string')) return value.join('')
  return ''
}

function codeFence(content: string): string {
  let longest = 2
  let current = 0
  for (const character of content) {
    if (character === '`') {
      current += 1
      longest = Math.max(longest, current)
    } else {
      current = 0
    }
  }
  return '`'.repeat(longest + 1)
}

function codeLanguage(value: string, fallback: string = 'text'): string {
  const normalized = value.trim().toLowerCase()
  return /^[a-z0-9][a-z0-9_+#.-]*$/.test(normalized) ? normalized : fallback
}

function fileLanguage(filePath: string, fallbackLanguage: string): string {
  if (path.posix.basename(filePath).toLowerCase() === 'dockerfile') return 'dockerfile'

  const languages: Record<string, string> = {
    '.bash': 'bash',
    '.css': 'css',
    '.html': 'html',
    '.js': 'javascript',
    '.json': 'json',
    '.md': 'markdown',
    '.py': 'python',
    '.rs': 'rust',
    '.sh': 'bash',
    '.sql': 'sql',
    '.toml': 'toml',
    '.ts': 'typescript',
    '.tsx': 'tsx',
    '.txt': 'text',
    '.yaml': 'yaml',
    '.yml': 'yaml',
  }
  return languages[path.posix.extname(filePath).toLowerCase()] ?? codeLanguage(fallbackLanguage)
}

function codeBlock(content: string, language: string): string {
  const fence = codeFence(content)
  return `${fence}${codeLanguage(language)}\n${content}\n${fence}`
}

function codeSpan(content: string): string {
  const delimiter = codeFence(content)
  const padding = content.startsWith('`') || content.endsWith('`') ? ' ' : ''
  return `${delimiter}${padding}${content}${padding}${delimiter}`
}

function writeFileCell(source: string, fallbackLanguage: string): string | undefined {
  const [directive, ...contentLines] = source.split('\n')
  const match = directive?.match(/^%%writefile\s+(?:(-a)\s+)?(.+?)\s*$/)
  if (!match) return undefined

  const filePath = match[2]!
  const action = match[1] ? 'Append to' : 'File'
  const content = contentLines.join('\n').trimEnd()
  return `**${action}:** ${codeSpan(filePath)}\n\n${codeBlock(content, fileLanguage(filePath, fallbackLanguage))}`
}

function shellCell(source: string): string | undefined {
  const lines = source.split('\n')
  const output: string[] = []
  let continuation = false
  let commandFound = false

  for (const line of lines) {
    if (!line.trim() || /^\s*#/.test(line)) {
      output.push(line)
      continue
    }
    if (continuation) {
      output.push(line)
      continuation = /\\\s*$/.test(line)
      continue
    }

    const shellCommand = line.match(/^(\s*)!(.*)$/)
    const packageMagic = line.match(/^(\s*)%(pip|conda)(\s.*)?$/)
    if (!shellCommand && !packageMagic) return undefined

    const transformed = shellCommand
      ? `${shellCommand[1]}${shellCommand[2]}`
      : `${packageMagic![1]}${packageMagic![2]}${packageMagic![3] ?? ''}`
    output.push(transformed)
    commandFound = true
    continuation = /\\\s*$/.test(transformed)
  }

  return commandFound ? output.join('\n') : undefined
}

function renderNotebookCode(source: string, language: string): string {
  const writeFile = writeFileCell(source, language)
  if (writeFile) return writeFile

  const cellMagic = source.match(/^%%(?:bash|sh)(?:\s+[^\n]*)?\n([\s\S]*)$/)
  if (cellMagic) return codeBlock(cellMagic[1]!.trimEnd(), 'bash')

  const shell = shellCell(source)
  if (shell) return codeBlock(shell, 'bash')

  if (/^\s*[!%]/m.test(source)) {
    return `**Jupyter notebook cell:**\n\n${codeBlock(source, 'text')}`
  }
  return codeBlock(source, language)
}

function renderNotebook(value: unknown, fallbackLanguage: string): string {
  if (!isRecord(value) || !Array.isArray(value.cells)) throw new Error('Notebook must contain a cells array')
  const metadata = isRecord(value.metadata) ? value.metadata : {}
  const languageInfo = isRecord(metadata.language_info) ? metadata.language_info : {}
  const language = codeLanguage(
    typeof languageInfo.name === 'string' && languageInfo.name.trim() ? languageInfo.name : fallbackLanguage
  )
  const sections: string[] = []

  for (const cell of value.cells) {
    if (!isRecord(cell)) continue
    const source = notebookSource(cell.source).trim()
    if (!source) continue
    if (cell.cell_type === 'markdown') {
      sections.push(source)
    } else if (cell.cell_type === 'code') {
      sections.push(renderNotebookCode(source, language))
    }
  }
  return sections.join('\n\n')
}

function splitUrl(value: string): { pathname: string; suffix: string } {
  const index = value.search(/[?#]/)
  return index === -1
    ? { pathname: value, suffix: '' }
    : { pathname: value.slice(0, index), suffix: value.slice(index) }
}

function externalUrl(value: string, image: boolean): string | undefined {
  if (/^[\\/]{2}/.test(value)) throw new Error('Sample guide contains a protocol-relative URL')
  const match = value.match(/^([a-z][a-z0-9+.-]*):/i)
  if (!match) return undefined
  const scheme = match[1]!.toLowerCase()
  const allowed = image ? scheme === 'http' || scheme === 'https' : ['http', 'https', 'mailto'].includes(scheme)
  if (!allowed) throw new Error(`Sample guide contains an unsafe ${scheme}: URL`)
  return value
}

function encodeRepositoryPath(value: string): string {
  return value
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

function repositoryRootUrl(context: GuideContext): string {
  return `https://github.com/${context.repository}/tree/${context.commit}`
}

async function repositoryUrl(context: GuideContext, value: string, image: boolean): Promise<string> {
  if (!value || value.startsWith('#')) return value
  const external = externalUrl(value, image)
  if (external) return external

  const { pathname, suffix } = splitUrl(value)
  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(pathname)
  } catch {
    return repositoryRootUrl(context)
  }
  if (decodedPath.includes('\\')) throw new Error('Sample guide contains an unsafe backslash URL')

  const target = path.posix.normalize(
    decodedPath.startsWith('/')
      ? decodedPath.replace(/^\/+/, '')
      : path.posix.join(path.posix.dirname(context.guidePath), decodedPath)
  )
  if (target === '' || target === '.') return `${repositoryRootUrl(context)}${suffix}`
  if (target === '..' || target.startsWith('../') || path.posix.isAbsolute(target)) {
    return repositoryRootUrl(context)
  }

  const encoded = encodeRepositoryPath(target)
  let targetStat
  try {
    targetStat = await stat(path.join(context.sourceDir, target))
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) throw error
    if (image) throw new Error(`${context.guidePath} links to missing relative image ${value}`)
    console.warn(`${context.guidePath} links to missing relative target ${value}; keeping a pinned GitHub link`)
    return `https://github.com/${context.repository}/blob/${context.commit}/${encoded}${suffix}`
  }
  if (image) {
    if (!targetStat.isFile()) throw new Error(`${context.guidePath} uses a directory as an image: ${value}`)
    return `https://raw.githubusercontent.com/${context.repository}/${context.commit}/${encoded}${suffix}`
  }
  const kind = targetStat.isDirectory() ? 'tree' : 'blob'
  return `https://github.com/${context.repository}/${kind}/${context.commit}/${encoded}${suffix}`
}

function convertEmbeddedHtml(tree: Root): void {
  visit(tree, 'html', (node) => {
    node.value = /^<br\s*\/?>$/i.test(node.value.trim()) ? ' ' : htmlConverter.turndown(node.value)
  })
}

function removeRemainingHtml(tree: Root): void {
  visit(tree, 'html', (_node, index, parent) => {
    if (index === undefined || parent === undefined) return
    parent.children.splice(index, 1)
    return index
  })
}

function normalizedHeading(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function containsOnlyImages(node: RootContent): boolean {
  if (node.type === 'image' || node.type === 'imageReference') return true
  if (node.type !== 'paragraph' && node.type !== 'link' && node.type !== 'linkReference') return false
  return node.children.length > 0 && node.children.every((child) => containsOnlyImages(child as RootContent))
}

function isDecorativeLead(node: RootContent): boolean {
  return node.type === 'html' || node.type === 'thematicBreak' || containsOnlyImages(node)
}

function normalizeHeadingHierarchy(tree: Root): void {
  const hierarchy: Array<{ source: number; normalized: number }> = []
  visit(tree, 'heading', (node) => {
    const sourceDepth = Math.max(2, node.depth)
    while (hierarchy.at(-1)?.source !== undefined && hierarchy.at(-1)!.source >= sourceDepth) hierarchy.pop()
    const normalizedDepth = (hierarchy.at(-1)?.normalized ?? 1) + 1
    node.depth = normalizedDepth as typeof node.depth
    hierarchy.push({ source: sourceDepth, normalized: normalizedDepth })
  })
}

function imageAltFromUrl(value: string, title: string): string | undefined {
  const { pathname } = splitUrl(value)
  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(pathname)
  } catch {
    decodedPath = pathname
  }
  const fileName = path.posix.basename(decodedPath)
  const extension = path.posix.extname(fileName)
  const stem = fileName.slice(0, extension ? -extension.length : undefined)
  const words = stem.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!words) return undefined
  if (
    /^(?:\d+|(?:asset|diagram|fig(?:ure)?|graphic|image|img|photo|picture|screen ?shot|untitled)(?: \d+)?)$/i.test(
      words
    )
  ) {
    return undefined
  }

  const description = /\barchitecture\b/i.test(words)
    ? words.replace(/\barchitecture\b/i, 'architecture diagram')
    : words
  const label = description.charAt(0).toUpperCase() + description.slice(1)
  return normalizedHeading(label).includes(normalizedHeading(title)) ? label : `${title}: ${label}`
}

function fillMissingImageAltText(tree: Root, context: GuideContext): void {
  const definitions = new Map<string, string>()
  visit(tree, 'definition', (node) => {
    definitions.set(node.identifier.toLowerCase(), node.url)
  })

  const fill = (node: { alt?: string | null; url?: string; identifier?: string }): void => {
    if (node.alt?.trim()) return
    const source = node.url ?? definitions.get(node.identifier?.toLowerCase() ?? '')
    const alt = source ? imageAltFromUrl(source, context.title) : undefined
    if (!alt) {
      const fallback = `${context.title} illustration`
      console.warn(
        `${context.guidePath} contains an image without alt text or a descriptive filename; using fallback alt text "${fallback}"`
      )
      node.alt = fallback
      return
    }
    node.alt = alt
  }

  visit(tree, 'image', fill)
  visit(tree, 'imageReference', fill)
}

function assertNoSnippetDirective(value: string): void {
  if (value.split(/\r?\n/).some((line) => SNIPPET_DIRECTIVE_PATTERN.test(line.trim()))) {
    throw new Error('Sample guide contains a prohibited --8<-- snippet directive')
  }
}

async function prepareMarkdown(context: GuideContext, markdown: string, title: string): Promise<string> {
  assertNoSnippetDirective(markdown)
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkStringify, {
    bullet: '-',
    fences: true,
    listItemIndent: 'one',
  })
  let tree = processor.parse(markdown) as Root
  convertEmbeddedHtml(tree)
  tree = processor.parse(processor.stringify(tree)) as Root
  const firstHeading = tree.children.findIndex((node) => node.type === 'heading' && node.depth === 1)
  if (firstHeading !== -1) {
    const heading = tree.children[firstHeading]!
    const isSourceTitle =
      tree.children.slice(0, firstHeading).every(isDecorativeLead) ||
      normalizedHeading(toString(heading)) === normalizedHeading(title)
    if (isSourceTitle) tree.children.splice(firstHeading, 1)
  }
  normalizeHeadingHierarchy(tree)
  removeRemainingHtml(tree)
  fillMissingImageAltText(tree, context)

  const links: Array<{ node: { url: string }; image: boolean }> = []
  const imageDefinitions = new Set<string>()
  visit(tree, 'imageReference', (node) => {
    imageDefinitions.add(node.identifier.toLowerCase())
  })
  visit(tree, 'link', (node) => {
    links.push({ node, image: false })
  })
  visit(tree, 'image', (node) => {
    links.push({ node, image: true })
  })
  visit(tree, 'definition', (node) => {
    links.push({ node, image: imageDefinitions.has(node.identifier.toLowerCase()) })
  })
  visit(tree, 'code', (node) => {
    assertNoSnippetDirective(node.value)
    if (node.lang) node.lang = node.lang.toLowerCase()
  })
  for (const link of links) {
    link.node.url = await repositoryUrl(context, link.node.url, link.image)
  }
  return processor.stringify(tree).trim()
}

function descriptionLength(value: string): number {
  return Array.from(value).length
}

function sampleSourceUrl(commit: string, samplePath: string): string {
  return `https://github.com/${CANONICAL_SAMPLES_REPOSITORY}/tree/${commit}/${encodeRepositoryPath(samplePath)}`
}

function lessonSourceUrl(commit: string, repositoryPath: string): string {
  return `https://github.com/${CANONICAL_SAMPLES_REPOSITORY}/blob/${commit}/${encodeRepositoryPath(repositoryPath)}`
}

type SampleGuideKind = 'sample' | 'workshop-overview' | 'workshop-lesson'

interface GuideFrontmatter {
  guideKind: SampleGuideKind
  title: string
  description: string
  slug: string
  sourceUrl: string
  workshopLesson?: SampleWorkshopLessonReference
  order: number
}

function frontmatter(sample: ManifestSample, guide: GuideFrontmatter): string {
  return [
    '---',
    `catalogMode: ${JSON.stringify(sample.catalogMode)}`,
    `guideKind: ${JSON.stringify(guide.guideKind)}`,
    `title: ${JSON.stringify(guide.title)}`,
    `description: ${JSON.stringify(guide.description)}`,
    `slug: ${JSON.stringify(guide.slug)}`,
    `language: ${JSON.stringify(sample.language)}`,
    `category: ${JSON.stringify(sample.category)}`,
    `categoryLabel: ${JSON.stringify(sample.categoryLabel)}`,
    ...(sample.collection ? [`collection: ${JSON.stringify(sample.collection)}`] : []),
    `docs: ${JSON.stringify(sample.docs)}`,
    ...(sample.family ? [`family: ${JSON.stringify(sample.family)}`] : []),
    ...(guide.guideKind === 'workshop-overview' && sample.familyMetadata
      ? [`familyMetadata: ${JSON.stringify(sample.familyMetadata)}`]
      : []),
    ...(guide.workshopLesson ? [`workshopLesson: ${JSON.stringify(guide.workshopLesson)}`] : []),
    `sourceUrl: ${JSON.stringify(guide.sourceUrl)}`,
    `order: ${guide.order}`,
    '---',
    '',
  ].join('\n')
}

const WORKSHOP_IMPLEMENTATION_IMPORTS = [
  "import AutoSyncTabs from '@components/AutoSyncTabs.astro'",
  "import { TabItem } from '@astrojs/starlight/components'",
]

function mdxTab(label: string, content: string[]): string[] {
  return [
    `  <TabItem label=${JSON.stringify(label)}>`,
    ...content.map((line) => (line === '' ? '' : `    ${line}`)),
    '  </TabItem>',
  ]
}

function workshopImplementationCodeTabsMarkdown(comparison: WorkshopImplementationComparison): string[] {
  return [
    '<AutoSyncTabs syncKey="workshop-agent-implementation">',
    ...mdxTab('Harness (recommended)', [
      `[View ${comparison.harness.sourcePath} on GitHub](${comparison.harness.sourceUrl})`,
      '',
      ...codeBlock(comparison.harness.code, comparison.harness.language).split('\n'),
    ]),
    ...mdxTab('Harness SDK (direct)', [
      `[View ${comparison.sdk.sourcePath} on GitHub](${comparison.sdk.sourceUrl})`,
      '',
      ...codeBlock(comparison.sdk.code, comparison.sdk.language).split('\n'),
    ]),
    '</AutoSyncTabs>',
  ]
}

function workshopImplementationMarkdown(
  lesson: ManifestWorkshopLesson,
  comparison: WorkshopImplementationComparison | undefined
): string[] {
  if (lesson.implementation === 'assembly') {
    if (!comparison) throw new Error(`Workshop lesson ${lesson.id} has no implementation comparison`)
    return [
      '## Choose your agent assembly',
      '',
      'Harness is the recommended default. The lesson inputs stay the same; switch tabs to compare only the assembly layer.',
      '',
      ...workshopImplementationCodeTabsMarkdown(comparison),
    ]
  }
  if (lesson.implementation === 'sdk-extension') {
    return [
      '## Strands Harness SDK capability',
      '',
      'This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.',
    ]
  }
  return [
    '## Application code',
    '',
    'This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.',
  ]
}

function workshopRunMarkdown(lesson: ManifestWorkshopLesson, run: string): string[] {
  if (lesson.implementation !== 'assembly') return [codeBlock(run, 'bash')]
  if (/[\r\n;&|]/.test(run)) {
    throw new Error(
      `Workshop lesson ${lesson.id} uses a compound run command that cannot be safely prefixed with STRANDS_IMPLEMENTATION=sdk`
    )
  }
  return [
    '<AutoSyncTabs syncKey="workshop-agent-implementation">',
    ...mdxTab('Harness (recommended)', codeBlock(run, 'bash').split('\n')),
    ...mdxTab('Harness SDK (direct)', codeBlock(`STRANDS_IMPLEMENTATION=sdk ${run}`, 'bash').split('\n')),
    '</AutoSyncTabs>',
  ]
}

function assertMdxSafeProse(value: string, context: string): void {
  const tree = unified().use(remarkParse).use(remarkGfm).parse(value)
  const codeRanges: Array<{ start: number; end: number }> = []
  for (const type of ['code', 'inlineCode'] as const) {
    visit(tree, type, (node) => {
      const start = node.position?.start.offset
      const end = node.position?.end.offset
      if (start !== undefined && end !== undefined) codeRanges.push({ start, end })
    })
  }

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!
    if (!['{', '}', '<'].includes(character)) continue
    if (codeRanges.some((range) => index >= range.start && index < range.end)) continue
    throw new Error(
      `${context} contains MDX control character ${JSON.stringify(character)} outside a code span or fenced code block; wrap it in backticks or rewrite it`
    )
  }
}

function assertWorkshopLessonMdxSafe(lesson: ManifestWorkshopLesson): void {
  if (lesson.implementation !== 'assembly') return
  const prose: Array<[string, string | undefined]> = [
    ['description', lesson.description],
    ['story', lesson.story],
    ['walkthrough', lesson.walkthrough],
    ['tryIt', lesson.tryIt],
    ['checkpoint', lesson.checkpoint],
    ['challenge', lesson.challenge],
    ...(lesson.concepts ?? []).map((concept, index): [string, string] => [`concepts[${index}]`, concept]),
  ]
  for (const [field, value] of prose) {
    if (value !== undefined) assertMdxSafeProse(value, `Workshop lesson ${lesson.id} ${field}`)
  }
}

function workshopLessonMarkdown(
  lesson: ManifestWorkshopLesson,
  source: WorkshopLessonSource,
  sourceCode: string,
  language: SampleLanguage,
  comparison?: WorkshopImplementationComparison
): string {
  assertWorkshopLessonMdxSafe(lesson)
  assertNoSnippetDirective(lesson.description)
  if (lesson.story) assertNoSnippetDirective(lesson.story)
  for (const concept of lesson.concepts ?? []) assertNoSnippetDirective(concept)
  if (lesson.walkthrough) assertNoSnippetDirective(lesson.walkthrough)
  if (lesson.tryIt) assertNoSnippetDirective(lesson.tryIt)
  assertNoSnippetDirective(lesson.checkpoint)
  if (lesson.challenge) assertNoSnippetDirective(lesson.challenge)
  assertNoSnippetDirective(source.run)
  assertNoSnippetDirective(sourceCode)
  if (comparison) {
    assertNoSnippetDirective(comparison.harness.code)
    assertNoSnippetDirective(comparison.sdk.code)
  }

  const imports = lesson.implementation === 'assembly' ? [...WORKSHOP_IMPLEMENTATION_IMPORTS, ''] : []
  const sharedCodeLabel = lesson.implementation === 'assembly' ? ['**Shared lesson code**', ''] : []

  if (lesson.story && lesson.concepts && lesson.walkthrough && lesson.tryIt && lesson.challenge) {
    return [
      ...imports,
      lesson.story,
      '',
      '**In this lesson**',
      '',
      ...lesson.concepts.map((concept) => `- ${concept}`),
      '',
      ...workshopImplementationMarkdown(lesson, comparison),
      '',
      '## Build it',
      '',
      lesson.walkthrough,
      '',
      ...sharedCodeLabel,
      codeBlock(sourceCode.trimEnd(), fileLanguage(source.sourcePath, language)),
      '',
      '## Run and verify',
      '',
      ...workshopRunMarkdown(lesson, source.run),
      '',
      lesson.tryIt,
      '',
      `**Checkpoint:** ${lesson.checkpoint}`,
      '',
      `**Take it further:** ${lesson.challenge}`,
    ].join('\n')
  }

  return [
    ...imports,
    lesson.description,
    '',
    ...workshopImplementationMarkdown(lesson, comparison),
    '',
    '## Build it',
    '',
    ...sharedCodeLabel,
    codeBlock(sourceCode.trimEnd(), fileLanguage(source.sourcePath, language)),
    '',
    '## Run',
    '',
    ...workshopRunMarkdown(lesson, source.run),
    '',
    '## Checkpoint',
    '',
    lesson.checkpoint,
  ].join('\n')
}

export async function buildSampleGuides(options: BuildSampleGuidesOptions): Promise<SampleGuideBuild> {
  const sourceDir = await realpath(options.sourceDir)
  // Published builds use fresh checkouts; local previews may include unpublished content at this HEAD.
  const commit = await gitOutput(sourceDir, ['rev-parse', 'HEAD'])
  const manifest = await readManifest(sourceDir)
  if (options.requireSamples && manifest.samples.length === 0) {
    throw new Error('Samples source must contain at least one sample.')
  }

  await rm(options.outputDir, { recursive: true, force: true })
  const samples = [...manifest.samples].sort((left, right) => {
    if (manifest.catalogMode === 'legacy') return left.path.localeCompare(right.path)
    const leftOrder = manifest.catalogOrder.get(left.id) ?? Number.MAX_SAFE_INTEGER
    const rightOrder = manifest.catalogOrder.get(right.id) ?? Number.MAX_SAFE_INTEGER
    return leftOrder - rightOrder || left.path.localeCompare(right.path)
  })
  let shortDescriptions = 0
  let longDescriptions = 0
  let pageOrder = 0
  for (const sample of samples) {
    const guide = await resolveGuidePath(sourceDir, sample)
    const input =
      guide.kind === 'notebook'
        ? renderNotebook(JSON.parse(await readTextFile(guide.filePath, MAX_GUIDE_BYTES)) as unknown, sample.language)
        : await readTextFile(guide.filePath, MAX_GUIDE_BYTES)
    const context = {
      sourceDir,
      repository: CANONICAL_SAMPLES_REPOSITORY,
      commit,
      guidePath: guide.repositoryPath,
      title: sample.title,
    }
    const body = await prepareMarkdown(context, input, sample.title)
    const description = sample.description
    const length = descriptionLength(description)
    if (length < MIN_DESCRIPTION_LENGTH) shortDescriptions += 1
    if (length > MAX_DESCRIPTION_LENGTH) longDescriptions += 1
    const outputPath = path.join(options.outputDir, `${sample.slug}.md`)
    await mkdir(path.dirname(outputPath), { recursive: true })
    const rootSourceUrl = sampleSourceUrl(commit, sample.path)
    await writeFile(
      outputPath,
      `${frontmatter(sample, {
        guideKind: sample.familyMetadata ? 'workshop-overview' : 'sample',
        title: sample.title,
        description,
        slug: sample.slug,
        sourceUrl: rootSourceUrl,
        order: pageOrder,
      })}${body}\n`
    )
    pageOrder += 1

    const lessons = sample.familyMetadata?.lessons ?? []
    const implementationComparison = lessons.some((lesson) => lesson.implementation === 'assembly')
      ? await resolveWorkshopImplementationComparison(sourceDir, sample, commit)
      : undefined
    for (const [lessonOrder, lesson] of lessons.entries()) {
      const lessonSource = await resolveWorkshopLessonSource(sourceDir, sample, lesson)
      const sourceCode = await readTextFile(lessonSource.filePath, MAX_GUIDE_BYTES)
      const workshopLesson: SampleWorkshopLessonReference = {
        id: lesson.id,
        order: lessonOrder,
        run: lessonSource.run,
        sourcePath: lessonSource.sourcePath,
      }
      const lessonSlug = `${sample.slug}/${lesson.id}`
      const lessonExtension = lesson.implementation === 'assembly' ? 'mdx' : 'md'
      const lessonOutputPath = path.join(options.outputDir, `${lessonSlug}.${lessonExtension}`)
      await mkdir(path.dirname(lessonOutputPath), { recursive: true })
      await writeFile(
        lessonOutputPath,
        `${frontmatter(sample, {
          guideKind: 'workshop-lesson',
          title: lesson.title,
          description: lesson.description,
          slug: lessonSlug,
          workshopLesson,
          sourceUrl: lessonSourceUrl(commit, lessonSource.repositoryPath),
          order: pageOrder,
        })}${workshopLessonMarkdown(lesson, lessonSource, sourceCode, sample.language, implementationComparison)}\n`
      )
      pageOrder += 1
    }
  }

  const invalidDescriptions = shortDescriptions + longDescriptions
  if (invalidDescriptions > 0) {
    console.warn(
      `Sample description lengths outside ${MIN_DESCRIPTION_LENGTH}-${MAX_DESCRIPTION_LENGTH} characters: ${invalidDescriptions}/${samples.length} (${shortDescriptions} short, ${longDescriptions} long); preserving samples.json values; update metadata in strands-agents/samples`
    )
  }

  return { repository: CANONICAL_SAMPLES_REPOSITORY, commit, sampleCount: manifest.samples.length }
}
