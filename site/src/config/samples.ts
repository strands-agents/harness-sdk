import { z, type RefinementCtx } from 'astro/zod'

// Generated links intentionally target the canonical repository, including builds from local forks.
export const CANONICAL_SAMPLES_REPOSITORY = 'strands-agents/samples'

export const SAMPLE_LANGUAGES = ['python', 'typescript', 'rust'] as const
export type SampleLanguage = (typeof SAMPLE_LANGUAGES)[number]

export const sampleNonEmptyStringSchema = z.string().trim().min(1, 'must be a non-empty string')
export const sampleFamilyIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]*$/)

export const sampleWorkshopLessonSourceSchema = z
  .object({
    path: sampleNonEmptyStringSchema,
    run: sampleNonEmptyStringSchema,
  })
  .strict()

export const sampleWorkshopLessonSourcesSchema = z
  .object({
    python: sampleWorkshopLessonSourceSchema.optional(),
    typescript: sampleWorkshopLessonSourceSchema.optional(),
    rust: sampleWorkshopLessonSourceSchema.optional(),
  })
  .strict()

export const sampleWorkshopImplementationVariantSourceSchema = z
  .object({
    path: sampleNonEmptyStringSchema,
    region: sampleFamilyIdSchema,
  })
  .strict()

export const sampleWorkshopImplementationLanguageSourcesSchema = z
  .object({
    harness: sampleWorkshopImplementationVariantSourceSchema,
    sdk: sampleWorkshopImplementationVariantSourceSchema,
  })
  .strict()

export const sampleWorkshopImplementationSourcesSchema = z
  .object({
    python: sampleWorkshopImplementationLanguageSourcesSchema.optional(),
    typescript: sampleWorkshopImplementationLanguageSourcesSchema.optional(),
    rust: sampleWorkshopImplementationLanguageSourcesSchema.optional(),
  })
  .strict()

export const sampleWorkshopSectionSchema = z
  .object({
    id: sampleFamilyIdSchema,
    title: sampleNonEmptyStringSchema,
    description: sampleNonEmptyStringSchema,
    outcome: sampleNonEmptyStringSchema,
    level: z.enum(['beginner', 'intermediate', 'advanced']),
    durationMinutes: z.number().int().positive(),
    status: z.enum(['available', 'planned']),
    topics: z.array(sampleNonEmptyStringSchema).min(1).optional(),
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

export function validateWorkshopNarrative(lesson: WorkshopNarrative, context: RefinementCtx): void {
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

export const sampleWorkshopLessonDefinitionSchema = z
  .object({
    id: sampleFamilyIdSchema,
    section: sampleNonEmptyStringSchema.optional(),
    sectionId: sampleFamilyIdSchema.optional(),
    title: sampleNonEmptyStringSchema,
    description: sampleNonEmptyStringSchema,
    story: sampleNonEmptyStringSchema.optional(),
    concepts: z.array(sampleNonEmptyStringSchema).min(1).optional(),
    walkthrough: sampleNonEmptyStringSchema.optional(),
    tryIt: sampleNonEmptyStringSchema.optional(),
    checkpoint: sampleNonEmptyStringSchema,
    challenge: sampleNonEmptyStringSchema.optional(),
    implementation: z.enum(['assembly', 'sdk-extension', 'application']),
    sources: sampleWorkshopLessonSourcesSchema,
  })
  .strict()
  .superRefine(validateWorkshopNarrative)

export const sampleWorkshopSamplesSchema = z
  .object({
    python: sampleNonEmptyStringSchema.optional(),
    typescript: sampleNonEmptyStringSchema.optional(),
    rust: sampleNonEmptyStringSchema.optional(),
  })
  .strict()
  .refine((samples) => Object.values(samples).some((sampleId) => sampleId !== undefined), {
    message: 'must reference at least one sample',
  })

export const sampleWorkshopFamilyDefinitionSchema = z
  .object({
    kind: z.literal('workshop'),
    title: sampleNonEmptyStringSchema,
    description: sampleNonEmptyStringSchema,
    level: z.enum(['beginner', 'intermediate', 'advanced']),
    durationMinutes: z.number().int().positive(),
    defaultImplementation: z.literal('harness'),
    implementationSources: sampleWorkshopImplementationSourcesSchema.optional(),
    sections: z.array(sampleWorkshopSectionSchema).min(1).optional(),
    lessons: z.array(sampleWorkshopLessonDefinitionSchema).min(1),
    samples: sampleWorkshopSamplesSchema,
  })
  .strict()

export const sampleWorkshopFamilyMetadataSchema = sampleWorkshopFamilyDefinitionSchema.extend({
  id: sampleFamilyIdSchema,
  order: z.number().int().nonnegative(),
})

export const sampleWorkshopLessonReferenceSchema = z
  .object({
    id: sampleFamilyIdSchema,
    order: z.number().int().nonnegative(),
    run: sampleNonEmptyStringSchema,
    sourcePath: sampleNonEmptyStringSchema,
  })
  .strict()

export type SampleWorkshopFamilyDefinition = z.infer<typeof sampleWorkshopFamilyDefinitionSchema>
export type SampleWorkshopFamilyMetadata = z.infer<typeof sampleWorkshopFamilyMetadataSchema>
export type SampleWorkshopLessonDefinition = z.infer<typeof sampleWorkshopLessonDefinitionSchema>
export type SampleWorkshopLessonReference = z.infer<typeof sampleWorkshopLessonReferenceSchema>
