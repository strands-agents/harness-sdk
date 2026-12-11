#!/usr/bin/env tsx
/**
 * Validate every release file in a changelog data dir against the same Zod
 * schema the site's content loader uses. Fails with a non-zero exit code if
 * any file has malformed frontmatter, so the sync workflow catches a broken
 * generator (or a hand-edited admin highlights block gone wrong) before it
 * lands on data/changelog and breaks every open PR's docs build.
 *
 *   tsx scripts/changelog/validate.ts --data-dir <dir>
 *
 * <dir> must contain a `changelog/` subfolder of `<sdk>/<release>.md` files,
 * same layout as the data/changelog branch.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { changelogFrontmatterSchema } from '../../src/schemas/changelog'
import { extractFrontmatter } from './frontmatter'
import { DATA_SUBDIR } from './paths'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

function walkMarkdown(root: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) files.push(...walkMarkdown(path))
    else if (entry.isFile() && entry.name.endsWith('.md')) files.push(path)
  }
  return files
}

export interface ValidationError {
  file: string
  path: string
  message: string
}

export interface ValidationResult {
  total: number
  errors: ValidationError[]
}

/**
 * Walk every `.md` file under `<dataDir>/changelog/` and validate its
 * frontmatter against `changelogFrontmatterSchema`. Pure: returns the result
 * instead of exiting, so tests can assert on the error list directly. The CLI
 * wrapper turns this into a `console.error` + non-zero exit.
 */
export function validateDir(dataDir: string): ValidationResult {
  const root = join(dataDir, DATA_SUBDIR)
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`validate: no ${DATA_SUBDIR}/ folder in ${dataDir}`)
  }
  const files = walkMarkdown(root)
  const errors: ValidationError[] = []
  for (const file of files) {
    const rel = relative(root, file)
    try {
      const data = extractFrontmatter(readFileSync(file, 'utf8'))
      const result = changelogFrontmatterSchema.safeParse(data)
      if (!result.success) {
        for (const issue of result.error.issues) {
          errors.push({
            file: rel,
            path: issue.path.length ? issue.path.join('.') : '(root)',
            message: issue.message,
          })
        }
      }
    } catch (err) {
      errors.push({ file: rel, path: '(root)', message: err instanceof Error ? err.message : String(err) })
    }
  }
  return { total: files.length, errors }
}

function main(): void {
  const dataDir = resolve(arg('data-dir') || process.env.CHANGELOG_DATA_DIR || '.build/changelog-data')
  let result: ValidationResult
  try {
    result = validateDir(dataDir)
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(2)
  }
  for (const e of result.errors) {
    console.error(`validate: ${e.file}: ${e.path}: ${e.message}`)
  }
  if (result.errors.length) {
    const failedFiles = new Set(result.errors.map((e) => e.file)).size
    console.error(`validate: ${failedFiles} of ${result.total} file(s) failed`)
    process.exit(1)
  }
  console.log(`validate: ${result.total} release file(s) pass schema`)
}

// CLI entry; importers (tests) skip this.
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main()
}
