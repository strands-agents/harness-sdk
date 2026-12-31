import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

import { checkVoiceReadiness, type VoiceMachine } from '../../src/agent/voice-readiness.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

vi.mock('../../src/agent/voice-setup.js', async (original) => ({
  ...(await original<typeof import('../../src/agent/voice-setup.js')>()),
  findUv: () => '/bin/uv',
}))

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
  expect(await checkVoiceReadiness({}, { platform, root, run, environment: {} })).toEqual({})
})
