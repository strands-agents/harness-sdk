#!/usr/bin/env tsx
// Fetch the generated changelog from the `data/changelog` branch and lay the
// curated highlights and notes from main over it. The `changelog` content
// collection reads the result from .build/changelog. Runs before every build
// and dev server (package.json prebuild/predev).
//
// Where the data comes from, first match wins:
//   CHANGELOG_DATA_SOURCE=<dir>        a local checkout of the data branch (no network)
//   .build/changelog-data with uncommitted changes
//                                      kept as is, so files a local `changelog:sync` wrote show up
//   CHANGELOG_DATA_REPOSITORY=<owner/name or git URL>
//                                      that repository's data branch, and nothing else
//   otherwise                          $GITHUB_REPOSITORY's data branch when it has one
//                                      (a fork testing its own sync), then strands-agents/harness-sdk
//
// The fetch is a shallow `git fetch` of one branch: it does not use the GitHub
// API, so it needs no token and does not count against API rate limits. If
// every fetch fails but an earlier .build/changelog exists, that copy is kept
// with a warning.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyCuration, parseCuratedFile } from './curate'
import {
  CONTENT_DIR,
  CURATED_DIR,
  DATA_BRANCH,
  DATA_CHECKOUT_DIR,
  DATA_SUBDIR,
  SOURCE_FILE,
  UPSTREAM_REPOSITORY,
} from './paths'

const siteRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

export interface Source {
  /** Directory that holds `changelog/<sdk>/<file>.md`. */
  root: string
  repository: string
  revision: string
}

export function repositoryUrl(repository: string): string {
  if (/^(https?|file):\/\//.test(repository) || repository.startsWith('git@')) return repository
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) {
    throw new Error(`changelog: "${repository}" is not an owner/name repository or a git URL`)
  }
  return `https://github.com/${repository}.git`
}

/** Repositories to try, in order, for the data branch. */
export function candidateRepositories(env: NodeJS.ProcessEnv): string[] {
  if (env.CHANGELOG_DATA_REPOSITORY) return [env.CHANGELOG_DATA_REPOSITORY]
  const own = env.GITHUB_REPOSITORY
  return own && own !== UPSTREAM_REPOSITORY ? [own, UPSTREAM_REPOSITORY] : [UPSTREAM_REPOSITORY]
}

function git(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

// Fetches into a temporary folder and swaps it in only on success, so a failed
// fetch never removes a working checkout (which `changelog:sync` writes to).
function fetchBranch(repository: string, checkout: string): Source {
  const url = repositoryUrl(repository)
  const next = `${checkout}.next`
  fs.rmSync(next, { recursive: true, force: true })
  try {
    fs.mkdirSync(next, { recursive: true })
    git(['init', '-q', next])
    git(['-C', next, 'fetch', '-q', '--depth=1', url, `refs/heads/${DATA_BRANCH}`])
    // Pin LF: main gets it from .gitattributes, which this checkout doesn't have.
    git(['-C', next, '-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'checkout', '-q', '--detach', 'FETCH_HEAD'])
  } catch (e) {
    fs.rmSync(next, { recursive: true, force: true })
    throw e
  }
  fs.rmSync(checkout, { recursive: true, force: true })
  fs.renameSync(next, checkout)
  return { root: checkout, repository, revision: git(['-C', checkout, 'rev-parse', 'HEAD']) }
}

function localSource(dir: string): Source {
  const root = path.resolve(siteRoot, dir)
  if (!fs.existsSync(path.join(root, DATA_SUBDIR))) {
    throw new Error(`changelog: CHANGELOG_DATA_SOURCE=${dir} has no ${DATA_SUBDIR}/ folder`)
  }
  let revision = 'local'
  try {
    revision = git(['-C', root, 'rev-parse', 'HEAD'])
  } catch {
    // Not a git checkout: a plain folder is fine for local work.
  }
  return { root, repository: root, revision }
}

/** True when a checkout exists and holds files `changelog:sync` wrote but nobody committed. */
export function hasLocalChanges(checkout: string): boolean {
  if (!fs.existsSync(path.join(checkout, '.git'))) return false
  return git(['-C', checkout, 'status', '--porcelain']) !== ''
}

export function resolveSource(env: NodeJS.ProcessEnv, checkout = path.join(siteRoot, DATA_CHECKOUT_DIR)): Source {
  if (env.CHANGELOG_DATA_SOURCE) return localSource(env.CHANGELOG_DATA_SOURCE)
  // A fresh fetch would replace files a local `changelog:sync` just generated.
  if (hasLocalChanges(checkout)) {
    console.log(`changelog: ${DATA_CHECKOUT_DIR} has local changes; using it instead of fetching`)
    return { ...localSource(checkout), repository: DATA_CHECKOUT_DIR }
  }
  const errors: string[] = []
  for (const repository of candidateRepositories(env)) {
    try {
      return fetchBranch(repository, checkout)
    } catch (e: any) {
      const lines = String(e.stderr || e.message || e)
        .trim()
        .split('\n')
      errors.push(`${repository}: ${lines.find((l) => l.startsWith('fatal:')) ?? lines.pop()}`)
    }
  }
  throw new Error(`changelog: could not fetch the ${DATA_BRANCH} branch\n  ${errors.join('\n  ')}`)
}

function markdownFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  return (fs.readdirSync(dir, { recursive: true }) as string[])
    .map((f) => f.split(path.sep).join('/'))
    .filter((f) => f.endsWith('.md'))
    .sort()
}

/**
 * Write the release files from `dataRoot/changelog` to `outDir`, with each
 * curated file from `curatedDir` applied. Returns what it did, for logging.
 */
export function buildContent(
  dataRoot: string,
  curatedDir: string,
  outDir: string
): { releases: number; curated: number; warnings: string[] } {
  const dataDir = path.join(dataRoot, DATA_SUBDIR)
  const releases = markdownFiles(dataDir)
  const curated = new Set(markdownFiles(curatedDir))
  const warnings: string[] = []
  let applied = 0

  // Check every curated file before touching the output, so a bad one fails
  // the PR that adds it, not the build that first meets its release.
  const curatedText = new Map<string, string>()
  for (const rel of curated) {
    const text = fs.readFileSync(path.join(curatedDir, rel), 'utf8')
    parseCuratedFile(text, `${CURATED_DIR}/${rel}`)
    curatedText.set(rel, text)
  }

  fs.rmSync(outDir, { recursive: true, force: true })
  for (const rel of releases) {
    const generated = fs.readFileSync(path.join(dataDir, rel), 'utf8')
    const curation = curated.delete(rel) ? curatedText.get(rel)! : null
    if (curation !== null) applied++
    const contents = applyCuration(generated, curation, rel)
    const out = path.join(outDir, rel)
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(out, contents)
  }
  // Curation written ahead of the release, or for a mistyped file name.
  for (const rel of curated) warnings.push(`${CURATED_DIR}/${rel} has no release file on ${DATA_BRANCH}; skipped`)
  return { releases: releases.length, curated: applied, warnings }
}

function main(): void {
  const outDir = path.join(siteRoot, CONTENT_DIR)
  let source: Source
  try {
    source = resolveSource(process.env)
  } catch (e) {
    if (!process.env.CHANGELOG_DATA_SOURCE && fs.existsSync(path.join(outDir, SOURCE_FILE))) {
      console.warn(`${e instanceof Error ? e.message : e}\nchangelog: keeping the previous ${CONTENT_DIR}`)
      return
    }
    throw e
  }
  const result = buildContent(source.root, path.join(siteRoot, CURATED_DIR), outDir)
  if (result.releases === 0) {
    throw new Error(`changelog: ${source.repository}@${source.revision} has no release files under ${DATA_SUBDIR}/`)
  }
  fs.writeFileSync(
    path.join(outDir, SOURCE_FILE),
    JSON.stringify({ repository: source.repository, revision: source.revision }, null, 2) + '\n'
  )
  for (const w of result.warnings) console.warn(`warning: changelog: ${w}`)
  console.log(
    `changelog: ${result.releases} release files (${result.curated} curated) from ${source.repository}@${source.revision.slice(0, 12)}`
  )
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : ''
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (e) {
    console.error(e instanceof Error ? e.message : e)
    process.exit(1)
  }
}
