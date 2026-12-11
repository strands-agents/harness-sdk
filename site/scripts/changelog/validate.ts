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
import yaml from 'js-yaml'
import { changelogFrontmatterSchema } from '../../src/schemas/changelog'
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

// Minimal frontmatter extractor: release files always open with a `---` fence
// followed by YAML, then another `---`. Mirrors the Astro loader's behavior
// without pulling gray-matter into the generator.
function extractFrontmatter(content: string, path: string): unknown {
  if (!content.startsWith('---\n')) throw new Error(`${path}: no frontmatter fence`)
  const end = content.indexOf('\n---', 4)
  if (end < 0) throw new Error(`${path}: unterminated frontmatter`)
  return yaml.load(content.slice(4, end))
}

function main(): void {
  const dataDir = resolve(arg('data-dir') || process.env.CHANGELOG_DATA_DIR || '.build/changelog-data')
  const root = join(dataDir, DATA_SUBDIR)
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    console.error(`validate: no ${DATA_SUBDIR}/ folder in ${dataDir}`)
    process.exit(2)
  }

  const files = walkMarkdown(root)
  let failed = 0
  for (const file of files) {
    const rel = relative(root, file)
    try {
      const data = extractFrontmatter(readFileSync(file, 'utf8'), rel)
      const result = changelogFrontmatterSchema.safeParse(data)
      if (!result.success) {
        failed++
        for (const issue of result.error.issues) {
          const path = issue.path.length ? issue.path.join('.') : '(root)'
          console.error(`validate: ${rel}: ${path}: ${issue.message}`)
        }
      }
    } catch (err) {
      failed++
      console.error(`validate: ${rel}: ${err instanceof Error ? err.message : err}`)
    }
  }

  if (failed) {
    console.error(`validate: ${failed} of ${files.length} file(s) failed`)
    process.exit(1)
  }
  console.log(`validate: ${files.length} release file(s) pass schema`)
}

main()
