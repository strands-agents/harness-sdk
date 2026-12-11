import assert from 'node:assert/strict'
import process from 'node:process'

const build = new URL('.', import.meta.resolve('#ink'))
const { default: measure } = await import(new URL('measure-text.js', build))
const { default: wrap } = await import(new URL('wrap-text.js', build))
assert.equal(typeof globalThis.gc, 'function', 'Run with --expose-gc')

const retainedBytes = () => {
  globalThis.gc()
  globalThis.gc()
  const { heapUsed, external } = process.memoryUsage()
  return heapUsed + external
}

for (const mode of ['measure', 'wrap', 'truncate']) {
  const before = retainedBytes()
  for (let index = 0; index < 1_000; index++) {
    const excerpt = ('x'.repeat(100) + index + 'y'.repeat(100_000)).slice(90, 150)
    if (mode === 'measure') measure(excerpt)
    else wrap(excerpt, 100, mode)
  }
  const retained = retainedBytes() - before
  // Without copying the retained strings, 60,000 cached characters keep about 96 MiB of parent strings alive.
  assert.ok(retained < 16 * 1024 * 1024, `${mode} retained ${retained} bytes from source transcripts`)
}

process.stdout.write('cached excerpts release their source transcripts\n')
