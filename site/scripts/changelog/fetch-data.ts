/**
 * Materialize the `data/changelog` branch into `.build/changelog-data/` so the
 * Astro content loader can read release files at build and dev time. The
 * changelog-sync workflow pushes every synced release straight to that branch
 * (see .github/workflows/CHANGELOG-SYNC.md), so the branch is the single source
 * of truth. Nothing under site/src/content/changelog/ is committed anymore.
 *
 * Fetches a branch tarball from codeload.github.com. The repo is public, so no
 * auth is needed; override the repo with STRANDS_CHANGELOG_REPO (validated as
 * `owner/repo`) if you forked.
 *
 * Offline / air-gapped dev: set STRANDS_CHANGELOG_SOURCE to a local directory
 * that contains a `changelog/` subfolder, and the script copies from there
 * instead of hitting the network. Set STRANDS_CHANGELOG_SKIP_FETCH=1 to no-op
 * entirely when a previous fetch is already on disk.
 *
 * Atomic: writes into a sibling temp directory and only swaps it in after the
 * extract succeeds, so a mid-fetch network failure never wipes the prior
 * cache. On `predev`, a fetch failure falls back to the existing cache with a
 * warning; CI (`prebuild`) hard-fails.
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'

const SITE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const OUT_DIR = resolve(SITE_ROOT, '.build/changelog-data')
const BUILD_DIR = resolve(SITE_ROOT, '.build')
const BRANCH = 'data/changelog'
// predev lets contributors keep building during a codeload outage with a
// stale cache; prebuild (and CI) must hard-fail so a broken deploy can't
// silently ship stale data.
const CAN_FALLBACK_TO_CACHE = process.env.npm_lifecycle_event === 'predev'

export function parseRepo(value: string | undefined): string | null {
  if (!value) return null
  // `owner/repo` with GitHub's character rules: alphanumerics, dashes, dots,
  // underscores. Anything else is a config error -- fail loudly instead of
  // letting it interpolate into a URL.
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(value)) {
    throw new Error(`STRANDS_CHANGELOG_REPO=${JSON.stringify(value)} is not a valid owner/repo slug`)
  }
  return value
}

async function fetchAndExtract(tmpDir: string, repo: string): Promise<void> {
  const url = `https://codeload.github.com/${repo}/tar.gz/refs/heads/${BRANCH}`
  const response = await fetch(url)
  if (!response.ok || !response.body) {
    throw new Error(`fetch ${url} failed: HTTP ${response.status}`)
  }
  // tar without a shell. `--strip-components=1` drops the generated
  // `<repo>-<branch>` top-level directory so `changelog/` ends up at the
  // tmpDir root.
  const tar = spawn('tar', ['-x', '--strip-components=1', '-C', tmpDir], {
    stdio: ['pipe', 'inherit', 'inherit'],
  })
  const tarExited = new Promise<void>((res, rej) => {
    tar.on('error', rej)
    tar.on('close', (code) => (code === 0 ? res() : rej(new Error(`tar exited ${code}`))))
  })
  // Await both legs. If pipeline() rejects first (network reset, gunzip
  // error), tar's close event still fires; without the Promise.all it would
  // become an unhandled rejection, and we might report the wrong error.
  const piped = pipeline(Readable.fromWeb(response.body as any), createGunzip(), tar.stdin!)
  await Promise.all([piped, tarExited])
}

function swapIn(tmpDir: string): void {
  // Final rename is the only step that touches OUT_DIR; a crash before this
  // leaves the previous cache intact.
  if (existsSync(OUT_DIR)) {
    const trash = `${OUT_DIR}.old-${process.pid}`
    renameSync(OUT_DIR, trash)
    rmSync(trash, { recursive: true, force: true })
  }
  renameSync(tmpDir, OUT_DIR)
}

function copyFromLocal(source: string): void {
  const from = resolve(source, 'changelog')
  if (!existsSync(from)) {
    throw new Error(`STRANDS_CHANGELOG_SOURCE=${source} has no changelog/ subfolder`)
  }
  // On a clean checkout .build/ doesn't exist yet; mkdtempSync requires its
  // parent to exist (ENOENT otherwise). The tarball path happens to work
  // only because sdk:generate creates .build/ before prebuild runs us.
  mkdirSync(BUILD_DIR, { recursive: true })
  const tmpDir = mkdtempSync(resolve(BUILD_DIR, 'changelog-data.'))
  try {
    cpSync(from, resolve(tmpDir, 'changelog'), { recursive: true })
    swapIn(tmpDir)
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true })
    throw err
  }
}

async function fetchFromTarball(repo: string): Promise<void> {
  mkdirSync(BUILD_DIR, { recursive: true })
  const tmpDir = mkdtempSync(resolve(BUILD_DIR, 'changelog-data.'))
  try {
    await fetchAndExtract(tmpDir, repo)
    // Minimal smoke-test: a successful extract always produces a `changelog/`
    // directory with product subfolders. A tarball of the wrong shape should
    // not be swapped in.
    const entries = readdirSync(resolve(tmpDir, 'changelog'))
    if (entries.length === 0) throw new Error('fetched tarball has empty changelog/')
    swapIn(tmpDir)
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true })
    throw err
  }
}

/**
 * Decide and execute the fetch action: skip (cache present), copy from a
 * local STRANDS_CHANGELOG_SOURCE, or fetch the tarball. Exported so tests can
 * drive the decision without invoking the CLI.
 */
export async function run(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (env.STRANDS_CHANGELOG_SKIP_FETCH === '1' && existsSync(resolve(OUT_DIR, 'changelog'))) {
    console.log(`changelog: keeping existing ${OUT_DIR}/changelog (STRANDS_CHANGELOG_SKIP_FETCH=1)`)
    return
  }
  const localSource = env.STRANDS_CHANGELOG_SOURCE
  if (localSource) {
    console.log(`changelog: copying from ${localSource}`)
    copyFromLocal(localSource)
    return
  }
  const repo = parseRepo(env.STRANDS_CHANGELOG_REPO) || 'strands-agents/harness-sdk'
  console.log(`changelog: fetching ${repo}#${BRANCH} into ${OUT_DIR}`)
  try {
    await fetchFromTarball(repo)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (CAN_FALLBACK_TO_CACHE && existsSync(resolve(OUT_DIR, 'changelog'))) {
      console.warn(`changelog: fetch failed (${message}); keeping existing cache for dev`)
      return
    }
    throw err
  }
}

// Guard the top-level run so tests (and other importers) don't hit the
// network at import time. Matches when the script is the Node entrypoint.
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  await run()
}
