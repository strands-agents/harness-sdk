import { mkdir, writeFile } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'

import {
  checkVoiceReadiness,
  type VoiceMachine,
  canDownloadUv,
  downloadedUvFolder,
  downloadUv,
} from '../../src/agent/voice-setup.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'
import { existsSync } from 'node:fs'
import { platform } from 'node:process'
import type * as ChildProcess from 'node:child_process'
import { strToU8, zipSync } from 'fflate'

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof ChildProcess>()
  const script = 'process.stdout.write(Buffer.from(process.argv[1], "base64"))'
  return {
    ...actual,
    spawn: (_command: string, _args: string[], options: ChildProcess.SpawnOptions) =>
      actual.spawn(process.execPath, ['-e', script, served.file], options),
  }
})

const LIBRARIES = '\tlibc.so.6 (libc6,x86-64) => /lib/libc.so.6\n'
const PULSE = '\tlibpulse.so.0 (libc6,x86-64) => /lib/libpulse.so.0\n'
const ALSA = '\tlibasound.so.2 (libc6,x86-64) => /lib/libasound.so.2\n'
const MONITOR = '1\tauto_null.monitor\tPipeWire\ts16le 2ch 48000Hz\tIDLE\n'
const HEADSET = '2\tbluez_input.headset\tPipeWire\n'

// Voice does not start on a machine that is said to lack something.
it.each<[string, VoiceMachine['platform'], string, Record<string, string>]>([
  ['Linux with a microphone and only ALSA', 'linux', 'pcmC0D0c', { ldconfig: LIBRARIES + ALSA }],
  ['Linux with only a Bluetooth headset', 'linux', 'timer', { ldconfig: LIBRARIES + PULSE, pactl: MONITOR + HEADSET }],
  ['a Mac', 'darwin', 'none', { ldconfig: LIBRARIES }],
])('misses nothing on %s', async (_name, platform, device, output) => {
  const root = await temporaryDirectory('strands-voice-readiness-')
  await mkdir(join(root, 'dev', 'snd'), { recursive: true })
  await writeFile(join(root, 'dev', 'snd', device), '')
  const run = async (command: string): Promise<string> => output[command.split('/').at(-1)!] ?? ''
  expect(await checkVoiceReadiness({}, { platform, root, run, environment: {}, uv: '/bin/uv' })).toEqual({})
})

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
