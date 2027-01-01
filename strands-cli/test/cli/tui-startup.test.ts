import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { stringify } from 'smol-toml'
import { describe, expect, it } from 'vitest'

describe('TUI startup', () => {
  it.each([undefined, 'development', 'production'])(
    'avoids React timing retention while preserving NODE_ENV=%s',
    async (environment) => {
      const directory = await mkdtemp(join(tmpdir(), 'strands-cli-production-'))
      const fixture = fileURLToPath(new URL('../fixtures/strands-cli-production-probe.mjs', import.meta.url))
      await mkdir(join(directory, '.strands'), { recursive: true })
      await writeFile(join(directory, '.strands', 'cli.toml'), stringify({ settings: { animations: false } }))
      const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx/esm'), fixture], {
        cwd: directory,
        env: {
          PATH: process.env.PATH,
          HOME: directory,
          DO_NOT_TRACK: '1',
          NODE_ENV: environment,
          FORCE_COLOR: '1',
          TSX_TSCONFIG_PATH: fileURLToPath(new URL('../../tsconfig.json', import.meta.url)),
        },
        timeout: 30_000,
      })
      let stderr = ''
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
      })
      try {
        const [code] = await once(child, 'close')
        expect(code, stderr).toBe(0)
        expect(stderr).toContain('Startup assertions passed')
      } finally {
        child.kill()
        await rm(directory, { recursive: true, force: true })
      }
    },
    35_000
  )
})
