import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'

const ink = fileURLToPath(new URL('../', import.meta.resolve('ink')))
const patches = fileURLToPath(new URL('../patches/ink/', import.meta.url))
const patch = join(patches, 'ink.patch')
assert.equal(JSON.parse(readFileSync(join(ink, 'package.json'), 'utf8')).version, '8.0.0')

if (spawnSync('git', ['apply', '--reverse', '--check', patch], { cwd: ink, stdio: 'ignore' }).status !== 0) {
  execFileSync('git', ['apply', patch], { cwd: ink, stdio: 'inherit' })
}
for (const name of ['text-cache.js', 'text-cache.d.ts']) {
  copyFileSync(join(patches, name), join(ink, 'build', name))
}
