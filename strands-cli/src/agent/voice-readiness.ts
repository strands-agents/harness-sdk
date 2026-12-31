import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'

import { findUv, voiceEnvironment } from './voice-setup.js'

const CHECK_TIMEOUT_MS = 3_000
const SOUND_LIBRARIES = ['libpulse.so.0', 'libasound.so.2']

/** Whether voice can start on this machine. It can when nothing is missing. */
export interface VoiceReadiness {
  missing?: 'sound' | 'microphone' | 'uv' | 'library'
  /** Installs what is missing. Run it only when the user asks for it. */
  command?: readonly string[]
  /** The user is connected to this machine from another one. */
  remote?: boolean
}

type Run = (command: string, args: readonly string[]) => Promise<string>

export interface VoiceMachine {
  environment: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  administrator: boolean
  /** The folder that `/dev` and `/etc` are in. */
  root: string
  run: Run
}

/** Look for everything voice needs before it starts. This installs nothing and does not open the microphone. */
export async function checkVoiceReadiness(
  environment: NodeJS.ProcessEnv,
  overrides: Partial<VoiceMachine> = {}
): Promise<VoiceReadiness> {
  const machine: VoiceMachine = {
    environment,
    platform: process.platform,
    administrator: process.getuid?.() === 0,
    root: '/',
    run: (command, args) => runQuietly(command, args, environment),
    ...overrides,
  }
  const [sound, library] = await Promise.all([missingSound(machine), hasSoundLibrary(machine)])
  // Without sound hardware nothing that can be installed helps, so this comes first.
  if (sound) {
    const remote = ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY'].some((name) => environment[name])
    return { missing: sound, ...(remote ? { remote } : {}) }
  }
  if (!findUv(environment)) return { missing: 'uv' }
  if (library) return {}
  const command = installSoundLibrary(machine)
  return { missing: 'library', ...(command ? { command } : {}) }
}

/** What a machine lacks for a conversation. One that cannot be checked is given the benefit of the doubt. */
async function missingSound({
  environment,
  platform,
  root,
  run,
}: VoiceMachine): Promise<'sound' | 'microphone' | undefined> {
  if (platform === 'darwin') {
    const output = await run('/usr/sbin/system_profiler', ['-json', 'SPAudioDataType'])
    if (output.includes('"SPAudioDataType"') && !output.includes('"_items"')) return 'sound'
    return output.includes('"coreaudio_device_output"') && !output.includes('"coreaudio_device_input"')
      ? 'microphone'
      : undefined
  }
  // PULSE_SERVER names sound from elsewhere, as on Windows Subsystem for Linux.
  if (platform !== 'linux' || environment.PULSE_SERVER) return undefined
  const nodes = attempt(() => readdirSync(join(root, 'dev', 'snd'))) ?? []
  if (nodes.some((name) => /^pcm.*c$/u.test(name))) return undefined
  // Bluetooth microphones exist only in the sound server. Without hardware it still offers a silent monitor.
  const output = await run('pactl', ['list', 'short', 'sources'])
  const sources = output.split('\n').flatMap((line) => line.split('\t')[1] ?? [])
  if (sources.some((name) => !name.endsWith('.monitor'))) return undefined
  return nodes.some((name) => /^pcm.*p$/u.test(name)) ? 'microphone' : 'sound'
}

/** Look for a library that reaches the sound system. Every Linux desktop has one, but not a server or a container. */
async function hasSoundLibrary({ environment, platform, run }: VoiceMachine): Promise<boolean> {
  if (platform !== 'linux') return true
  const folders = (environment.LD_LIBRARY_PATH ?? '').split(delimiter).filter(Boolean)
  if (folders.some((folder) => SOUND_LIBRARIES.some((library) => existsSync(join(folder, library))))) return true
  const output = await run('/sbin/ldconfig', ['-p'])
  return !output.includes('libc.so.') || SOUND_LIBRARIES.some((library) => output.includes(`\t${library} `))
}

function installSoundLibrary({ administrator, root }: VoiceMachine): readonly string[] | undefined {
  const system = linuxFamily(root)
  const command =
    system &&
    {
      debian: ['apt-get', 'install', 'libpulse0'],
      fedora: ['dnf', 'install', 'pulseaudio-libs'],
      arch: ['pacman', '-S', 'libpulse'],
      opensuse: ['zypper', 'install', 'libpulse0'],
    }[system]
  return command && [...(administrator ? [] : ['sudo']), ...command]
}

/** The distribution, or the one it is based on. */
function linuxFamily(root: string): 'debian' | 'fedora' | 'arch' | 'opensuse' | undefined {
  const release = attempt(() => readFileSync(join(root, 'etc', 'os-release'), 'utf8')) ?? ''
  const field = (name: string): string[] =>
    (new RegExp(`^${name}="?([^"\\n]*)`, 'mu').exec(release)?.[1] ?? '').split(' ')
  const names = [...field('ID'), ...field('ID_LIKE')]
  return (['debian', 'fedora', 'arch', 'opensuse'] as const).find((name) => names.includes(name))
}

function runQuietly(command: string, args: readonly string[], environment: NodeJS.ProcessEnv): ReturnType<Run> {
  const options = {
    env: voiceEnvironment(environment),
    timeout: CHECK_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  } as const
  return new Promise((resolve) => {
    execFile(command, [...args], options, (_error, stdout) => resolve(stdout))
  })
}

/** The result, or nothing when this machine refuses: a check must not fail in place of voice. */
function attempt<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}
