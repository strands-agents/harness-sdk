#!/usr/bin/env tsx

import { execFile } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { buildSampleGuides } from './importer'

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url))
const siteDirectory = path.resolve(scriptDirectory, '../..')
const outputDir = path.join(siteDirectory, '.build/samples/pages')
const execFileAsync = promisify(execFile)

// Temporary combined preview for harness-sdk#6648 and samples#356. Remove before merge.
const previewPullRequest = '6648'
const previewBranch = 'codex/cross-language-workshop-preview'
const previewSamplesRef = 'refs/pull/356/head'
const previewSamplesRevision = 'f445983122ebed83ed3d5d18e9a3e13f70007c33'

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return undefined
  const value = process.argv[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`--${name} requires a value`)
  return value
}

async function prepareSamplesPreview(sourceDir: string): Promise<void> {
  const isCombinedPreview =
    process.env.GITHUB_ACTIONS === 'true' &&
    process.env.PR_NUMBER === previewPullRequest &&
    process.env.GITHUB_HEAD_REF === previewBranch
  if (!isCombinedPreview) return

  const runGit = async (args: string[]): Promise<string> => {
    const { stdout } = await execFileAsync('git', args, { cwd: sourceDir, encoding: 'utf8' })
    return stdout.trim()
  }

  if ((await runGit(['rev-parse', 'HEAD'])) === previewSamplesRevision) return

  await runGit(['fetch', '--depth=1', 'origin', previewSamplesRef])
  await runGit(['checkout', '--detach', 'FETCH_HEAD'])
  const resolvedRevision = await runGit(['rev-parse', 'HEAD'])
  if (resolvedRevision !== previewSamplesRevision) {
    throw new Error(`Samples preview resolved ${resolvedRevision}, but ${previewSamplesRevision} was requested`)
  }
  console.log(`samples: using temporary preview revision ${resolvedRevision}`)
}

async function main(): Promise<void> {
  const source = argument('source') ?? process.env.SAMPLES_SOURCE_DIR
  if (!source) {
    if (process.env.SAMPLES_REQUIRE_SOURCE === '1') {
      throw new Error('Samples source is required. Pass --source or set SAMPLES_SOURCE_DIR.')
    }
    await rm(outputDir, { recursive: true, force: true })
    await mkdir(outputDir, { recursive: true })
    console.log(`samples: no source provided; cleared ${path.relative(siteDirectory, outputDir)}`)
    return
  }

  const sourceDir = path.resolve(source)
  await prepareSamplesPreview(sourceDir)
  const result = await buildSampleGuides({
    sourceDir,
    outputDir,
    requireSamples: process.env.SAMPLES_REQUIRE_SOURCE === '1',
  })
  console.log(`samples: wrote ${result.sampleCount} guides from ${result.repository}@${result.commit}`)
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
