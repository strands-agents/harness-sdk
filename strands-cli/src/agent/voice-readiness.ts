import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'

import { findOnPath, findUv, voiceEnvironment } from './voice-setup.js'

const CHECK_TIMEOUT_MS = 3_000

/** Whether voice can start on this machine. It can when nothing is missing. */
export interface VoiceReadiness {
  missing?: 'sound' | 'microphone' | 'uv' | 'PortAudio'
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
  const [sound, portAudio] = await Promise.all([missingSound(machine), hasPortAudio(machine)])
  // Without sound hardware nothing that can be installed helps, so this comes first.
  if (sound) {
    const remote = ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY'].some((name) => environment[name])
    return { missing: sound, ...(remote ? { remote } : {}) }
  }
  if (!findUv(environment)) return missing('uv', installUv(machine))
  return portAudio ? {} : missing('PortAudio', installPortAudio(machine))
}

function missing(name: 'uv' | 'PortAudio', command: readonly string[] | undefined): VoiceReadiness {
  return { missing: name, ...(command ? { command } : {}) }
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

/** Look where the voice packages do. On macOS and Windows they bring their own PortAudio. */
async function hasPortAudio({ environment, platform, run }: VoiceMachine): Promise<boolean> {
  if (platform !== 'linux') return true
  const folders = (environment.LD_LIBRARY_PATH ?? '').split(delimiter).filter(Boolean)
  if (folders.some((folder) => existsSync(join(folder, 'libportaudio.so')))) return true
  const output = await run('/sbin/ldconfig', ['-p'])
  return !output.includes('libc.so.') || /^\s*libportaudio\.so/mu.test(output)
}

function installUv({ environment, platform, administrator, root }: VoiceMachine): readonly string[] | undefined {
  if (platform === 'win32') return undefined
  const system = platform === 'linux' ? linuxFamily(root) : undefined
  const sudo = administrator ? [] : ['sudo']
  if (system === 'arch') return [...sudo, 'pacman', '-S', 'uv']
  if (system === 'fedora') return [...sudo, 'dnf', 'install', 'uv']
  if (findOnPath('brew', environment)) return ['brew', 'install', 'uv']
  return findOnPath('pipx', environment) ? ['pipx', 'install', 'uv'] : undefined
}

function installPortAudio({ administrator, root }: VoiceMachine): readonly string[] | undefined {
  const system = linuxFamily(root)
  const command =
    system &&
    {
      debian: ['apt-get', 'install', 'libportaudio2'],
      fedora: ['dnf', 'install', 'portaudio'],
      arch: ['pacman', '-S', 'portaudio'],
      opensuse: ['zypper', 'install', 'libportaudio2'],
    }[system]
  return command && [...(administrator ? [] : ['sudo']), ...command]
}

/** The distribution whose packages are known to fit. Relatives of Fedora, such as Amazon Linux, lack some of them. */
function linuxFamily(root: string): 'debian' | 'fedora' | 'arch' | 'opensuse' | undefined {
  const release = attempt(() => readFileSync(join(root, 'etc', 'os-release'), 'utf8')) ?? ''
  const field = (name: string): string[] =>
    (new RegExp(`^${name}="?([^"\\n]*)`, 'mu').exec(release)?.[1] ?? '').split(' ')
  const names = [...field('ID'), ...field('ID_LIKE')]
  if (field('ID')[0] === 'fedora') return 'fedora'
  return (['debian', 'arch', 'opensuse'] as const).find((name) => names.includes(name))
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
