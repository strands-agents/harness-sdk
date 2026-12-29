/**
 * Bundles a small A2A app with esbuild and runs it, for the `@a2a-js/sdk` major that is installed.
 *
 * A server bundle (node, with Express) and a client bundle (node, then browser) import the three A2A
 * entry points. The browser build is a build check that runs under node, which has the same web APIs.
 * Run it after `npm run build`: `node test/packages/a2a-bundle/check.mjs`.
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = fileURLToPath(new URL('.', import.meta.url))
const out = mkdtempSync(join(tmpdir(), 'a2a-bundle-'))
const port = process.env.A2A_BUNDLE_PORT ?? '9601'
const url = `http://127.0.0.1:${port}`

async function bundle(entry, platform, name) {
  const result = await build({
    entryPoints: [join(here, entry)],
    bundle: true,
    platform,
    format: 'esm',
    outfile: join(out, name),
    logLevel: 'silent',
    // Node built-ins and a CJS `require` in dependencies need a real `require` in an ESM node bundle.
    ...(platform === 'node' && {
      banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    }),
  })
  // On 0.3 the 1.x code is bundled but never run, so esbuild warns about names 0.3 lacks.
  if (result.warnings.length > 0) console.log(`  ${name}: ${result.warnings.length} esbuild warnings, no errors`)
  return join(out, name)
}

const server = await bundle('server.mjs', 'node', 'server.mjs')
const clients = [
  ['node', await bundle('client.mjs', 'node', 'client-node.mjs')],
  ['browser', await bundle('client.mjs', 'browser', 'client-browser.mjs')],
]

const child = spawn(process.execPath, [server], {
  env: { ...process.env, A2A_BUNDLE_PORT: port },
  stdio: ['ignore', 'pipe', 'inherit'],
})
try {
  await new Promise((resolve, reject) => {
    child.once('exit', (code) => reject(new Error(`the server bundle exited with ${code}`)))
    child.stdout.on('data', (chunk) => String(chunk).includes('listening') && resolve())
  })
  for (const [platform, file] of clients) {
    const stdout = execFileSync(process.execPath, [file], {
      env: { ...process.env, A2A_BUNDLE_URL: url },
      encoding: 'utf8',
    })
    const seen = JSON.parse(stdout.trim().split('\n').pop())
    if (seen.card !== 'Bundle Check' || seen.answer !== 'pong') throw new Error(`${platform} client saw ${stdout}`)
    console.log(`ok ${platform} bundle: ${stdout.trim()}`)
  }
} finally {
  child.removeAllListeners('exit')
  child.kill()
  rmSync(out, { recursive: true, force: true })
}
