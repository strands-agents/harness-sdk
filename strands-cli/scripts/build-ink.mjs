import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { gunzipSync } from 'node:zlib'

const vendor = fileURLToPath(new URL('../vendor/ink/', import.meta.url))
const upstreamIntegrity =
  'sha512-M2aFwZOqmkFxCwedy6xrP4E+DGoK57iahAFnfTqNyOyJ54O7DZzu027z/NI8EGy44Sw9O9BcbTF4QEUS2GHAtg=='
const npm = process.env.npm_execpath
assert.ok(npm, 'Run npm run build:ink.')
const temporary = mkdtempSync(join(tmpdir(), 'strands-build-ink-'))
try {
  execFileSync(process.execPath, [npm, 'pack', 'ink@8.0.0', '--ignore-scripts', '--silent'], { cwd: temporary })
  const tarball = join(temporary, 'ink-8.0.0.tgz')
  assert.equal(`sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}`, upstreamIntegrity)
  execFileSync('tar', ['-xzf', tarball], { cwd: temporary })
  const source = join(temporary, 'package')
  execFileSync('git', ['apply', join(vendor, 'ink.patch')], { cwd: source })
  for (const name of ['text-cache.js', 'text-cache.d.ts']) {
    copyFileSync(join(vendor, name), join(source, 'build', name))
  }
  copyFileSync(join(vendor, 'README.md'), join(source, 'STRANDS.md'))
  const manifestPath = join(source, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.version = '8.0.0-strands.2'
  manifest.files.push('STRANDS.md')
  delete manifest.dependencies['quick-lru']
  delete manifest.scripts
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  execFileSync(process.execPath, [npm, 'pack', '--ignore-scripts', '--pack-destination', temporary], {
    cwd: source,
    stdio: 'inherit',
  })
  const packed = join(temporary, `ink-${manifest.version}.tgz`)
  const destination = join(vendor, `ink-${manifest.version}.tgz`)
  // Node versions can produce different gzip bytes for identical tar contents.
  if (!existsSync(destination) || !gunzipSync(readFileSync(destination)).equals(gunzipSync(readFileSync(packed)))) {
    copyFileSync(packed, destination)
  }
} finally {
  rmSync(temporary, { recursive: true, force: true })
}
