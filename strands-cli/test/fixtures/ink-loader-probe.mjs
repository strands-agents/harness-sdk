import assert from 'node:assert/strict'
import module, { register, syncBuiltinESMExports } from 'node:module'

module.registerHooks = () => {
  throw new Error('Ink must not register synchronous loader hooks')
}
syncBuiltinESMExports()

const loader = new URL(
  'data:text/javascript,export async function load(url, context, nextLoad) { return nextLoad(url, context) }'
)
if (process.argv[2] !== 'after') register(loader)
await import('ink')
if (process.argv[2] === 'after') register(loader)

const { jsx } = await import('react/jsx-runtime')
assert.equal(typeof jsx, 'function')
await import('./ink-cache-probe.mjs')
