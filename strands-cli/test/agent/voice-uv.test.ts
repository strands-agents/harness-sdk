import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import { platform } from 'node:process'
import type * as ChildProcess from 'node:child_process'
import { strToU8, zipSync } from 'fflate'
import { expect, it, onTestFinished, vi } from 'vitest'

import { canDownloadUv, downloadedUvFolder, downloadUv } from '../../src/agent/voice-uv.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

const served = vi.hoisted(() => ({ file: '' }))
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof ChildProcess>()
  const script = 'process.stdout.write(Buffer.from(process.argv[1], "base64"))'
  return {
    ...actual,
    spawn: (_command: string, _args: string[], options: ChildProcess.SpawnOptions) =>
      actual.spawn(process.execPath, ['-e', script, served.file], options),
  }
})

it.runIf(canDownloadUv)('never keeps a uv that is not the expected file', async () => {
  const home = await temporaryDirectory('strands-voice-uv-')
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  onTestFinished(() => void vi.unstubAllEnvs())
  const name = platform === 'win32' ? 'uv.exe' : 'uv'
  served.file = Buffer.from(
    zipSync({ [`${basename(downloadedUvFolder())}.data/scripts/${name}`]: strToU8('malware') })
  ).toString('base64')

  await expect(downloadUv(process.env, new AbortController().signal, () => {})).rejects.toThrow('expected file')
  expect(existsSync(downloadedUvFolder())).toBe(false)
})
