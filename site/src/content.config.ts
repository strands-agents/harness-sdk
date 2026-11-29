import { fileURLToPath } from 'node:url'

import { defineCollection, type SchemaContext } from 'astro:content'
import { z, type RefinementCtx } from 'astro/zod'
import { docsSchema } from '@astrojs/starlight/schema'
import { glob, file } from 'astro/loaders'
import fastGlob from 'fast-glob'
import { pathToDocsSlug } from './util/links'
import { TagSchema } from './config/tags'
import { SDK_META, hasLanguageStreams, type Sdk } from './config/changelog'
import { DEFAULT_DOC_LANGUAGES, SDK_LANGUAGES, normalizeSdkLanguage, normalizeSdkLanguages } from './config/languages'

export const ALL_SDK_LANGUAGES = SDK_LANGUAGES

function optionalGlob(options: Parameters<typeof glob>[0]) {
  const loader = glob(options)
  return {
    ...loader,
    async load(context: Parameters<typeof loader.load>[0]) {
      const base = options.base ? new URL(options.base, context.config.root) : context.config.root
      const basePath = fileURLToPath(base)
      const files = await fastGlob(options.pattern, { cwd: basePath, onlyFiles: true })
      if (files.length > 0) return loader.load(context)

      context.store.clear()
      context.watcher?.add(basePath)
    },
  }
}

const docsLanguageSchema = z.string().superRefine((value, ctx) => {
  if (!normalizeSdkLanguage(value)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `unknown SDK language "${value}"`,
    })
  }
})

export const docsLanguagesSchema = z
  .union([docsLanguageSchema, z.array(docsLanguageSchema).min(1)])
  .optional()
  .superRefine((value, ctx) => {
    if (!Array.isArray(value)) return
    const normalized = value.map(normalizeSdkLanguage).filter(Boolean)
    if (new Set(normalized).size !== normalized.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'languages must not contain duplicates',
      })
    }
    if (
      normalized.length === DEFAULT_DOC_LANGUAGES.length &&
      DEFAULT_DOC_LANGUAGES.every((language) => normalized.includes(language))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'omit languages when the page documents every default SDK language',
      })
    }
  })

export const docsUnsupportedLanguagesSchema = z
  .union([docsLanguageSchema, z.array(docsLanguageSchema).min(1)])
  .optional()
  .superRefine((value, ctx) => {
    if (!Array.isArray(value)) return
    const normalized = value.map(normalizeSdkLanguage).filter(Boolean)
    if (new Set(normalized).size !== normalized.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'unsupportedLanguages must not contain duplicates',
      })
    }
  })

function validateDocsLanguageSupport(
  data: {
    languages?: string | string[] | undefined
    unsupportedLanguages?: string | string[] | undefined
  },
  ctx: z.RefinementCtx
) {
  const unsupported = normalizeSdkLanguages(data.unsupportedLanguages ?? [])
  const documented = normalizeSdkLanguages(
    data.languages ?? DEFAULT_DOC_LANGUAGES.filter((language) => !unsupported.includes(language))
  )
  if (unsupported.length === SDK_LANGUAGES.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['unsupportedLanguages'],
      message: 'a documentation page must support at least one SDK language',
    })
  }
  for (const language of unsupported) {
    if (documented.includes(language)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['unsupportedLanguages'],
        message: `${language} cannot be both documented and unsupported`,
      })
    }
  }
}

export const docsLanguageSupportSchema = z
  .object({
    languages: docsLanguagesSchema,
    unsupportedLanguages: docsUnsupportedLanguagesSchema,
  })
  .superRefine(validateDocsLanguageSupport)

const authorSchema = z.object({
  name: z.string(),
  role: z.string(),
  bio: z.string(),
  avatar: z.string().optional(),
})

export const sourceLinkSchema = z.object({
  // Repo-relative path to the implementation,
  // e.g. 'strands-py/src/strands/agent/agent.py'.
  path: z.string(),
  // SDK language this implementation is for. Optional — by default it is
  // inferred from the file extension (see resolveLanguage in util/source-links).
  // Set it explicitly only to override inference: a backing file whose
  // extension doesn't map to a language, or a future language. Free-form string
  // (not an enum) so a new language works without a schema change.
  language: z.string().optional(),
  // GitHub repo slug under the strands-agents org. Defaults to the monorepo;
  // override only for code that lives in a different org repo.
  repo: z.string().default('harness-sdk'),
})
export type SourceLink = z.infer<typeof sourceLinkSchema>

export const externalDocsSchema = z.object({
  product: z.string(),
  productId: z.string(),
  status: z.enum(['preview', 'stable']),
  repository: z.string().url().startsWith('https://github.com/'),
  ref: z.string(),
  revision: z.string().regex(/^[0-9a-f]{40}$/),
  source: z.string(),
})
export type ExternalDocsProvenance = z.infer<typeof externalDocsSchema>

export const changelogEntrySchema = z.object({
  type: z.enum(['feat', 'fix', 'breaking', 'chore', 'docs', 'perf', 'refactor', 'test', 'other']),
  breaking: z.boolean().default(false),
  scope: z.string().nullable().default(null),
  areas: z.array(z.string()).default([]),
  title: z.string(),
  pr: z.number().nullable().default(null),
  prUrl: z.string().url().nullable().default(null),
  commit: z.string().nullable().default(null),
  commitUrl: z.string().url().nullable().default(null),
  author: z.string().nullable().default(null),
})
export type ChangelogEntry = z.infer<typeof changelogEntrySchema>

export const changelogFrontmatterSchema = z
  .object({
    sdk: z.enum(Object.keys(SDK_META) as [Sdk, ...Sdk[]]),
    language: z.enum(SDK_LANGUAGES).optional(),
    version: z.string(),
    tag: z.string(),
    date: z.coerce.date(),
    releaseUrl: z.string().url(),
    packageUrl: z.string().url(),
    highlights: z.string().optional(),
    entries: z.array(changelogEntrySchema).default([]),
    newContributors: z.array(z.object({ login: z.string(), pr: z.number() })).default([]),
  })
  // Tie `language` to `sdk` so bad data can't create bogus streams/routes:
  // per-language products (sdk, harness) require it; single-stream products
  // (evals, cli, box, shell) omit the field entirely.
  .superRefine((d, ctx) => {
    if (hasLanguageStreams(d.sdk) && d.language === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['language'],
        message: `${d.sdk} releases require a language (${SDK_LANGUAGES.join(', ')})`,
      })
    }
    if (!hasLanguageStreams(d.sdk) && d.language !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['language'],
        message: `${d.sdk} releases must not set a language (${d.sdk} has a single release stream)`,
      })
    }
  })
export type ChangelogFrontmatter = z.infer<typeof changelogFrontmatterSchema>

// `package` is optional: an empty block (`python: {}`) marks a guide-only
// integration (documented by a vendor dev-guide, no Strands-specific
// installable package) as covering that language, so it still participates
// in the language facet. The registry link derives from the package name at
// build time (see toPublicModel in util/catalog.ts), so entries never declare
// registry URLs. `.strict()` makes a submitted `registry:` (or any other
// stray key) fail the build with a clear error instead of being silently
// ignored.
const catalogLanguageSchema = z
  .object({
    // Package name as published on the registry (PyPI, npm, or crates.io)
    package: z.string().optional(),
  })
  .strict()

export const catalogEntrySchema = z
  .object({
    name: z.string(),
    description: z.string(),
    // Keep in sync with the docs frontmatter integrationType below and the
    // display registry in src/components/catalog/types.ts (this schema can't
    // import from components without tangling content config into the UI).
    integrationType: z.enum([
      'model-provider',
      'decision-model',
      'tool',
      'session-manager',
      'memory-store',
      'storage',
      'integration',
      'plugin',
      'observability',
      'agent-extension',
      'intervention',
    ]),
    // Which SDK's ecosystem this belongs to. The catalog's SDK facet stays
    // hidden until at least one evals entry exists.
    sdk: z.enum(['agents', 'evals']).default('agents'),
    // Strict so a misspelled language key (`typeScript:`) fails the build
    // instead of silently dropping the language from the entry's facets.
    languages: z
      .object({
        python: catalogLanguageSchema.optional(),
        typescript: catalogLanguageSchema.optional(),
        rust: catalogLanguageSchema.optional(),
      })
      .strict(),
    // The single self-declared link: the maintainer shown on the card derives
    // from this URL's owner segment, and registry links derive from the
    // package names — submitters can't point them somewhere else.
    github: z.string().url().startsWith('https://github.com/', 'github must start with https://github.com/'),
    // Docs collection id of the detail page (e.g. 'docs/integrations/tools/strands-deepgram').
    // Optional: entries without one link out to their GitHub repo instead.
    docsPage: z.string().optional(),
    // External URL of the integration's own Strands setup/instructions page
    // (e.g. Temporal's docs for its Strands integration). When there is no
    // on-site docsPage, the card's primary link prefers this over the bare
    // GitHub repo so users land on usage instructions.
    docsUrl: z.string().url().startsWith('https://', 'docsUrl must be https').optional(),
    // Who stands behind the integration, shown and filtered on the catalog.
    // `strands` (SDK built-ins) and `aws` are granted by the Strands team;
    // `partner` requires a maintainer to verify the entry is vended by the
    // integrator's official org; submitters leave it unset (community).
    maintainedBy: z.enum(['strands', 'aws', 'partner', 'community']).default('community'),
    // Editorial fields — maintainer-granted only; submitters leave them unset.
    featured: z.boolean().default(false),
    badges: z.array(z.enum(['verified'])).default([]),
    // Drives the "New" badge on the catalog card.
    addedDate: z.coerce.date(),
  })
  // A stray key (e.g. a self-declared `maintainer:`) fails the build with a
  // clear error instead of being silently dropped.
  .strict()
  .superRefine((d, ctx) => {
    if (!d.languages.python && !d.languages.typescript && !d.languages.rust) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['languages'],
        message: 'at least one language block (python, typescript, or rust) is required',
      })
    }
  })
export type CatalogEntryData = z.infer<typeof catalogEntrySchema>

const blogSchema = z.object({
  title: z.string(),
  date: z.coerce.date(),
  description: z.string(),
  authors: z.array(z.string()),
  tags: z.array(z.string()).default([]),
  draft: z.boolean().default(false),
  coverImage: z.string().optional(),
  // For syndicated posts: set to the original URL so search engines credit the source
  canonicalUrl: z.string().url().optional(),
  // Injected by remark-reading-time plugin at build time
  readingTime: z.string().optional(),
})

// Regex rejects protocol-relative URLs like //evil.com and /\evil.com that startsWith('/') would accept.
const internalHref = z.string().regex(/^\/(?![/\\])/, 'course hrefs must be site-relative (start with a single /)')

export const courseSchema = z.object({
  title: z.string(),
  number: z.number().int().positive(),
  status: z.enum(['available', 'in-development', 'proposed']),
  description: z.string(),
  href: internalHref,
  syllabusHref: internalHref.optional(),
  // Array position is the source of truth for lesson order; titles resolved from docs at render time.
  lessons: z
    .array(
      z.object({
        href: internalHref,
      })
    )
    .optional(),
})
export type Course = z.infer<typeof courseSchema>

// Accepts unquoted YAML dates (Date) or quoted YYYY-MM-DD strings.
// Round-trip check rejects rolled-over dates: '2026-02-30' passes the regex but coerces to a different ISO date.
const eventDate = z
  .union([
    z.date(),
    z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'event dates must be YYYY-MM-DD')
      .superRefine((s, ctx) => {
        const coerced = new Date(s)
        if (isNaN(coerced.getTime()) || coerced.toISOString().slice(0, 10) !== s) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `invalid calendar date: ${s}` })
        }
      }),
  ])
  .pipe(z.coerce.date())

export const eventSchema = z
  .object({
    title: z.string(),
    startDate: eventDate,
    endDate: eventDate.optional(),
    location: z.string(),
    href: z.string().optional(),
    description: z.string().optional(),
    featured: z.boolean().default(false),
  })
  .refine((d) => d.endDate === undefined || d.endDate >= d.startDate, {
    message: 'endDate must not be before startDate',
    path: ['endDate'],
  })
export type LearnEvent = z.infer<typeof eventSchema>

export const announcementSchema = z
  .object({
    title: z.string(),
    // Required unless `links` is set.
    href: z.string().optional(),
    linkText: z.string().default('Learn more'),
    // Several links shown one at a time (e.g. two launches on one day). Shown instead of title and
    // linkText; title becomes the accessible label for the group.
    links: z
      .array(z.object({ title: z.string(), href: z.string() }))
      .min(2)
      .optional(),
    // Shown for ANNOUNCEMENT_DAYS from this date; bump it when the content is updated.
    date: eventDate,
    // Last day shown, overriding the ANNOUNCEMENT_DAYS window.
    expires: eventDate.optional(),
  })
  .refine((a) => a.expires === undefined || a.expires >= a.date, {
    message: 'expires must not be before date',
    path: ['expires'],
  })
  .refine((a) => a.href !== undefined || a.links !== undefined, {
    message: 'href is required unless links is set',
    path: ['href'],
  })
export type Announcement = z.infer<typeof announcementSchema>

const sampleWorkshopLessonSourceSchema = z
  .object({
    path: z.string().min(1),
    run: z.string().min(1),
  })
  .strict()

const sampleWorkshopLessonSourcesSchema = z
  .object({
    python: sampleWorkshopLessonSourceSchema.optional(),
    typescript: sampleWorkshopLessonSourceSchema.optional(),
    rust: sampleWorkshopLessonSourceSchema.optional(),
  })
  .strict()

const sampleWorkshopSectionSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    description: z.string(),
    outcome: z.string(),
    level: z.enum(['beginner', 'intermediate', 'advanced']),
    durationMinutes: z.number().int().positive(),
    status: z.enum(['available', 'planned']),
    topics: z.array(z.string()).optional(),
  })
  .strict()

interface WorkshopNarrative {
  story?: string | undefined
  concepts?: string[] | undefined
  walkthrough?: string | undefined
  tryIt?: string | undefined
  challenge?: string | undefined
}

const workshopNarrativeFields = ['story', 'concepts', 'walkthrough', 'tryIt', 'challenge'] as const

function validateWorkshopNarrative(lesson: WorkshopNarrative, context: RefinementCtx): void {
  if (!workshopNarrativeFields.some((field) => lesson[field] !== undefined)) return
  for (const field of workshopNarrativeFields) {
    if (lesson[field] === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field],
        message: 'is required when a lesson defines narrative metadata',
      })
    }
  }
}

const sampleFamilyWorkshopLessonSchema = z
  .object({
    id: z.string(),
    section: z.string().optional(),
    sectionId: z.string().optional(),
    title: z.string(),
    description: z.string(),
    story: z.string().optional(),
    concepts: z.array(z.string()).optional(),
    walkthrough: z.string().optional(),
    tryIt: z.string().optional(),
    checkpoint: z.string().min(1),
    challenge: z.string().optional(),
    sources: sampleWorkshopLessonSourcesSchema,
  })
  .strict()
  .superRefine(validateWorkshopNarrative)

const sampleFamilyMetadataSchema = z
  .object({
    id: z.string(),
    order: z.number().int().nonnegative(),
    kind: z.literal('workshop'),
    title: z.string(),
    description: z.string(),
    level: z.enum(['beginner', 'intermediate', 'advanced']),
    durationMinutes: z.number().int().positive(),
    sections: z.array(sampleWorkshopSectionSchema).optional(),
    lessons: z.array(sampleFamilyWorkshopLessonSchema),
    samples: z
      .object({
        python: z.string().optional(),
        typescript: z.string().optional(),
        rust: z.string().optional(),
      })
      .strict(),
  })
  .strict()

const sampleWorkshopLessonSchema = z
  .object({
    id: z.string(),
    section: z.string().optional(),
    sectionId: z.string().optional(),
    title: z.string(),
    description: z.string(),
    story: z.string().optional(),
    concepts: z.array(z.string()).optional(),
    walkthrough: z.string().optional(),
    tryIt: z.string().optional(),
    checkpoint: z.string().min(1),
    challenge: z.string().optional(),
    order: z.number().int().nonnegative(),
    run: z.string().min(1),
    sourcePath: z.string().min(1),
  })
  .strict()
  .superRefine(validateWorkshopNarrative)

const sampleGuideSchema = z
  .object({
    catalogMode: z.enum(['legacy', 'curated']),
    guideKind: z.enum(['sample', 'workshop-overview', 'workshop-lesson']),
    title: z.string(),
    description: z.string(),
    slug: z.string(),
    language: z.enum(DEFAULT_DOC_LANGUAGES),
    category: z.string(),
    categoryLabel: z.string(),
    collection: z
      .object({
        id: z.string(),
        label: z.string(),
        description: z.string().optional(),
        order: z.number().int().nonnegative(),
      })
      .optional(),
    docs: z.array(
      z.object({
        label: z.string(),
        url: z.string().url().startsWith('https://', 'documentation links must use https'),
      })
    ),
    family: z.string().optional(),
    familyMetadata: sampleFamilyMetadataSchema.optional(),
    workshopLesson: sampleWorkshopLessonSchema.optional(),
    sampleSourceUrl: z.string().url().optional(),
    sourceUrl: z.string().url(),
    order: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((guide, context) => {
    if (!guide.slug.startsWith(`${guide.language}/`)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['slug'],
        message: `slug must begin with the guide language "${guide.language}/"`,
      })
    }
    if (guide.familyMetadata && guide.family !== guide.familyMetadata.id) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['familyMetadata'],
        message: `family metadata id "${guide.familyMetadata.id}" must match family "${guide.family ?? 'unset'}"`,
      })
    }
    if (guide.guideKind === 'sample' && guide.familyMetadata) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['guideKind'],
        message: 'sample guides must not include workshop family metadata',
      })
    }
    if (guide.guideKind !== 'sample' && !guide.familyMetadata) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['familyMetadata'],
        message: `${guide.guideKind} guides require workshop family metadata`,
      })
    }
    if (guide.guideKind !== 'workshop-lesson' && guide.workshopLesson) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['workshopLesson'],
        message: 'only workshop-lesson guides may include workshop lesson metadata',
      })
    }
    if (guide.guideKind !== 'workshop-lesson' && guide.sampleSourceUrl) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['sampleSourceUrl'],
        message: 'only workshop-lesson guides may include a separate sample source URL',
      })
    }
    if (guide.guideKind === 'workshop-lesson') {
      if (!guide.workshopLesson) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['workshopLesson'],
          message: 'workshop-lesson guides require workshop lesson metadata',
        })
      }
      if (!guide.sampleSourceUrl) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['sampleSourceUrl'],
          message: 'workshop-lesson guides require the root sample source URL',
        })
      }

      const familyLesson = guide.familyMetadata?.lessons.find((lesson) => lesson.id === guide.workshopLesson?.id)
      const familySection = guide.familyMetadata?.sections?.find(
        (section) =>
          section.id === guide.workshopLesson?.sectionId ||
          (!guide.workshopLesson?.sectionId && section.title === guide.workshopLesson?.section)
      )
      if (guide.workshopLesson && !familyLesson) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['workshopLesson', 'id'],
          message: `workshop lesson "${guide.workshopLesson.id}" is not defined by the family`,
        })
      }
      if (
        guide.workshopLesson &&
        (guide.familyMetadata?.sections || guide.workshopLesson.sectionId) &&
        !familySection
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['workshopLesson', 'sectionId'],
          message: `workshop lesson "${guide.workshopLesson.id}" does not belong to a defined section`,
        })
      }
      if (familySection?.status === 'planned') {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['workshopLesson', 'sectionId'],
          message: 'planned workshop sections must not publish lesson guides',
        })
      }
      const languageSource = familyLesson?.sources[guide.language]
      if (
        guide.workshopLesson &&
        familyLesson &&
        (familyLesson.title !== guide.workshopLesson.title ||
          familyLesson.section !== guide.workshopLesson.section ||
          familyLesson.sectionId !== guide.workshopLesson.sectionId ||
          familyLesson.description !== guide.workshopLesson.description ||
          familyLesson.story !== guide.workshopLesson.story ||
          JSON.stringify(familyLesson.concepts) !== JSON.stringify(guide.workshopLesson.concepts) ||
          familyLesson.walkthrough !== guide.workshopLesson.walkthrough ||
          familyLesson.tryIt !== guide.workshopLesson.tryIt ||
          familyLesson.checkpoint !== guide.workshopLesson.checkpoint ||
          familyLesson.challenge !== guide.workshopLesson.challenge ||
          familyLesson.sources[guide.language]?.path !== guide.workshopLesson.sourcePath ||
          languageSource?.run !== guide.workshopLesson.run)
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['workshopLesson'],
          message: 'workshop lesson metadata must match the family definition for this language',
        })
      }
    }
  })

export const collections = {
  authors: defineCollection({
    loader: file('src/content/authors.yaml'),
    schema: authorSchema,
  }),
  blog: defineCollection({
    loader: glob({
      base: 'src/content/blog',
      pattern: '**/*.{md,mdx}',
    }),
    schema: blogSchema,
  }),
  catalog: defineCollection({
    loader: glob({
      base: 'src/content/catalog',
      pattern: '**/*.yaml',
    }),
    schema: catalogEntrySchema,
  }),
  changelog: defineCollection({
    loader: glob({
      base: 'src/content/changelog',
      pattern: '**/*.{md,mdx}',
    }),
    schema: changelogFrontmatterSchema,
  }),
  testimonials: defineCollection({
    loader: glob({
      base: 'src/content',
      pattern: 'testimonials/**/*.md',
    }),
    schema: ({ image }: SchemaContext) =>
      z.object({
        name: z.string(),
        title: z.string().optional(),
        logo: image().optional(),
        dark_logo: image().optional(),
        link: z.string().url().optional(),
        order: z.number().default(0),
      }),
  }),
  courses: defineCollection({
    loader: glob({
      base: 'src/content/courses',
      pattern: '**/*.{yml,yaml}',
    }),
    schema: courseSchema,
  }),
  events: defineCollection({
    loader: glob({
      base: 'src/content/events',
      pattern: '**/*.{yml,yaml}',
    }),
    schema: eventSchema,
  }),
  announcements: defineCollection({
    loader: optionalGlob({
      base: 'src/content/announcements',
      pattern: '**/*.{yml,yaml}',
    }),
    schema: announcementSchema,
  }),
  sampleGuides: defineCollection({
    loader: glob({
      base: '.build/samples/pages',
      pattern: '**/*.md',
    }),
    schema: sampleGuideSchema,
  }),
  docs: defineCollection({
    loader: glob({
      base: 'src/content',
      // We explicitly declare the folders we want to include, as otherwise it includes index.md files
      // in examples which are not intended to be rendered on the site.
      // Long-term we'll be moving examples into the sdk-python repository instead, solving this problem.
      pattern: [
        '404.mdx',

        'docs/user-guide/**/*.{md,mdx}',
        'docs/learning/**/*.mdx',
        'docs/integrations/**/*.mdx',
        'docs/contribute/**/*.mdx',
        'docs/examples/**/[!index]*.mdx',
        'docs/labs/**/*.{md,mdx}',
        'docs/api/python/**/*.mdx',
        'docs/api/typescript/**/*.(md|mdx)',
        'docs/api/rust/**/*.mdx',
      ],
      generateId: generateDocsId,
    }),
    schema: docsSchema({
      // We have certain flags/behavior based on the following properties; see CMS-README.md for more info
      extend: z
        .object({
          languages: docsLanguagesSchema,
          unsupportedLanguages: docsUnsupportedLanguagesSchema,
          community: z.boolean().default(false),
          experimental: z.boolean().default(false),
          // Drives the derived "New" sidebar badge for NEW_BADGE_DAYS after this
          // date (see route-middleware.ts). Never hand-write a literal New badge.
          addedDate: z.coerce.date().optional(),
          // Category for TypeScript API docs (classes, interfaces, type-aliases, functions)
          category: z.string().optional(),
          // Integration type for filtering (e.g., 'model-provider' for model providers)
          integrationType: z
            .enum([
              'model-provider',
              'decision-model',
              'tool',
              'session-manager',
              'memory-store',
              'storage',
              'integration',
              'plugin',
              'observability',
              'agent-extension',
              'intervention',
            ])
            .optional(),
          // Short description for catalog listings
          description: z.string().optional(),
          // Array of slugs that should redirect to this page (e.g., old URLs)
          redirectFrom: z.array(z.string()).optional(),
          // Tags from src/config/tags.yml — drive the build-time "Related pages" block
          tags: z.array(TagSchema).default([]),
          // Pointers to the SDK implementation behind this page. Rendered as an
          // "Implementation" section on headless surfaces only (index.md, llms-full.txt).
          sourceLinks: z.array(sourceLinkSchema).optional(),
          // Provenance for generated pages imported from another repository.
          externalDocs: externalDocsSchema.optional(),
        })
        .superRefine(validateDocsLanguageSupport),
    }),
  }),
}

/**
 * Custom generateId function for docs content collection.
 * This mimics Astro's default slug generation (see node_modules/astro/dist/content/loaders/glob.js)
 * via the shared pathToDocsSlug utility, which redirect.static.ts also uses —
 * both must agree on ids or redirect stubs point at 404s.
 */
function generateDocsId({ entry, data }: { entry: string; data: Record<string, unknown> }): string {
  return pathToDocsSlug(entry, data.slug)
}
