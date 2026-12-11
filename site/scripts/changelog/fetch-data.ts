/**
 * Materialize the `data/changelog` branch into `.build/changelog-data/` so the
 * Astro content loader can read release files at build and dev time. The
 * changelog-sync workflow pushes every synced release straight to that branch
 * (see .github/workflows/CHANGELOG-SYNC.md), so the branch is the single source
 * of truth. Nothing under site/src/content/changelog/ is committed anymore.
 *
 * Fetches a branch tarball from codeload.github.com. The repo is public, so no
 * auth is needed; override the repo with STRANDS_CHANGELOG_REPO if you forked.
 *
 * Offline / air-gapped dev: set STRANDS_CHANGELOG_SOURCE to a local directory
 * that contains a `changelog/` subfolder, and the script copies from there
 * instead of hitting the network. Set STRANDS_CHANGELOG_SKIP_FETCH=1 to no-op
 * entirely when a previous fetch is already on disk and you don't need the
 * latest releases.
 */

import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const SITE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const OUT_DIR = resolve(SITE_ROOT, '.build/changelog-data')
const BRANCH = 'data/changelog'
const REPO = process.env.STRANDS_CHANGELOG_REPO || 'strands-agents/harness-sdk'

function run(cmd: string, args: string[], cwd: string): void {
  const result = spawnSync(cmd, args, { cwd, stdio: 'inherit' })
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} exited with ${result.status}`)
  }
}

function fetchFromTarball(): void {
  rmSync(OUT_DIR, { recursive: true, force: true })
  mkdirSync(OUT_DIR, { recursive: true })
  const url = `https://codeload.github.com/${REPO}/tar.gz/refs/heads/${BRANCH}`
  // `curl | tar` keeps the tarball out of /tmp and strips the generated
  // top-level `<repo>-<branch>` directory so changelog/ ends up at OUT_DIR root.
  run('sh', ['-c', `curl -fsSL "${url}" | tar -xz --strip-components=1`], OUT_DIR)
}

function copyFromLocal(source: string): void {
  const from = resolve(source, 'changelog')
  if (!existsSync(from)) {
    throw new Error(`STRANDS_CHANGELOG_SOURCE=${source} has no changelog/ subfolder`)
  }
  rmSync(OUT_DIR, { recursive: true, force: true })
  mkdirSync(OUT_DIR, { recursive: true })
  cpSync(from, resolve(OUT_DIR, 'changelog'), { recursive: true })
}

function main(): void {
  if (process.env.STRANDS_CHANGELOG_SKIP_FETCH === '1' && existsSync(resolve(OUT_DIR, 'changelog'))) {
    console.log(`changelog: keeping existing ${OUT_DIR}/changelog (STRANDS_CHANGELOG_SKIP_FETCH=1)`)
    return
  }
  const localSource = process.env.STRANDS_CHANGELOG_SOURCE
  if (localSource) {
    console.log(`changelog: copying from ${localSource}`)
    copyFromLocal(localSource)
    return
  }
  console.log(`changelog: fetching ${REPO}#${BRANCH} into ${OUT_DIR}`)
  fetchFromTarball()
}

main()
