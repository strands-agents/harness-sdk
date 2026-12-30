import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'

const stock = fileURLToPath(new URL('../', import.meta.resolve('ink')))
const target = fileURLToPath(new URL('../dist/ink', import.meta.url))
const patches = fileURLToPath(new URL('../patches/ink/', import.meta.url))
const patch = join(patches, 'ink.patch')
const manifest = JSON.parse(readFileSync(join(stock, 'package.json'), 'utf8'))
assert.equal(manifest.version, '8.0.0')
const { dependencies } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
for (const [name, range] of Object.entries(manifest.dependencies)) assert.equal(dependencies[name], range, name)

cpSync(join(stock, 'build'), join(target, 'build'), { recursive: true, filter: (path) => !path.endsWith('.map') })
for (const file of ['package.json', 'license']) copyFileSync(join(stock, file), join(target, file))
execFileSync('git', ['apply', patch], {
  cwd: target,
  env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(target) },
  stdio: 'inherit',
})
for (const [, file] of readFileSync(patch, 'utf8').matchAll(/^\+\+\+ b\/(.+)$/gm)) {
  assert.ok(!readFileSync(join(target, file)).equals(readFileSync(join(stock, file))), `Unpatched Ink file: ${file}`)
}
for (const file of ['ansi256.js', 'text-cache.js', 'text-cache.d.ts', 'element-text.js', 'element-text.d.ts'])
  copyFileSync(join(patches, file), join(target, 'build', file))
