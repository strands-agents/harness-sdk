// Changelog release-file schemas. Lifted out of content.config.ts so
// non-Astro code (scripts/changelog/validate.ts, called from the sync
// workflow) can import the same validator the content loader uses -- one
// source of truth for what a release file must look like. Astro's loader
// re-exports these from content.config.ts without modification.

import { z } from 'astro/zod'
import { SDK_META, hasLanguageStreams, type Sdk } from '../config/changelog'
import { SDK_LANGUAGES } from '../config/languages'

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
