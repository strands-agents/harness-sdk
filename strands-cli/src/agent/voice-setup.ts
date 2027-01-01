import { accessSync, constants, statSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { redactPreparationOutput } from '../project/preparation.js'
import { spawn, execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { unzipSync } from 'fflate'
import { userDirectory } from '../config/store.js'
import { errorMessage } from '../terminal/text.js'

const VERSION = '0.14.0'
const HOST = 'files.pythonhosted.org'
const NO_DATA_TIMEOUT_MS = 30_000

/** A release of uv on PyPI, which has the same binaries as the one on GitHub. */
interface Wheel {
  path: string
  size: number
  sha256: string
}

const WHEELS: Partial<Record<string, Wheel>> = {
  'darwin-arm64': {
    path: '4f/b6/53273f03693939d28b735d44d37dadd578187efefab8f91e1b3fdfb5dbfe/uv-0.14.0-py3-none-macosx_11_0_arm64.whl',
    size: 14_868_923,
    sha256: 'facb765f1064d5831935155ff350e181a691aeb57671edac3df03e4fc19c43ee',
  },
  'darwin-x64': {
    path: 'cc/44/25800c67dc2bfc113b878c51d46efb9de2db785315106197530caa393fdf/uv-0.14.0-py3-none-macosx_10_12_x86_64.whl',
    size: 17_877_333,
    sha256: '278b26679b8213678e50c675d44fe374086ae4451c10503021fba1745af1317f',
  },
  // The Linux ones are static, so they do not depend on the C library of the distribution.
  'linux-arm64': {
    path:
      'c3/9c/539451da25a0501c0512317f41678d73a97601e29693ea0737a4b3967c24/' +
      'uv-0.14.0-py3-none-manylinux2014_aarch64.manylinux_2_17_aarch64.musllinux_1_1_aarch64.whl',
    size: 18_352_234,
    sha256: '8e0f49f43a6b8dffa1101e53543e751f8ef2b89e2554b820dfd556bc4a4ae3c3',
  },
  'linux-x64': {
    path: '68/ba/1a01887e40acfd13ac021213936e7d120ff6c3bc938b61a1a6bec2159a3a/uv-0.14.0-py3-none-musllinux_1_1_x86_64.whl',
    size: 19_650_917,
    sha256: 'f8931a38a233d76dcd5ce36056d53d5e9cd3d68b0eecbd8a4efdf059abdd731c',
  },
  'win32-x64': {
    path: 'bf/58/06a44d31faa6c149eb8ff52b5f8788a1a7ab49a99600d648c49c96d0f53d/uv-0.14.0-py3-none-win_amd64.whl',
    size: 15_904_029,
    sha256: 'bf2aa77b0798ddc74520593c4a89f37deca603761eec08a792587a934f42ecb3',
  },
}

const wheel = WHEELS[`${process.platform}-${process.arch}`]

/** Runs in a Node process of its own, because Node reads its proxy and certificate settings only when it starts. */
const FETCH = `
const { pipeline } = await import('node:stream/promises')
const response = await fetch(process.argv[1], { redirect: 'error' })
if (!response.ok) throw new Error('HTTP ' + response.status)
await pipeline(response.body, process.stdout)
`

export const canDownloadUv = wheel !== undefined

/** The folder of the uv that only voice uses. It is not on PATH. */
export function downloadedUvFolder(): string {
  return userDirectory('cache', `uv-${VERSION}`)
}

/** Download uv for voice. It is written, and so can run, only when it is exactly the file that is known here. */
export async function downloadUv(
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
  onProgress: (percent: number) => void
): Promise<void> {
  if (!wheel) throw new Error('There is no uv for this system.')
  const archive = await fetchWheel(wheel, environment, signal, onProgress)
  if (createHash('sha256').update(archive).digest('hex') !== wheel.sha256) {
    throw new Error(`${HOST} did not send the expected file, so it was not used. A proxy or VPN may have changed it.`)
  }
  const executable = process.platform === 'win32' ? 'uv.exe' : 'uv'
  const packed = `uv-${VERSION}.data/scripts/${executable}`
  const binary = unzipSync(archive, { filter: ({ name }) => name === packed })[packed]!
  const folder = downloadedUvFolder()
  const temporary = join(folder, `.${process.pid}-${executable}`)
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 })
    await writeFile(temporary, binary, { mode: 0o755 })
    await rename(temporary, join(folder, executable))
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw new Error(`uv could not be saved. ${errorMessage(error)}`, { cause: error })
  }
}

function fetchWheel(
  { path, size }: Wheel,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
  onProgress: (percent: number) => void
): Promise<Buffer> {
  const child = spawn(process.execPath, ['--input-type=module', '-e', FETCH, `https://${HOST}/packages/${path}`], {
    env: { ...environment, NODE_USE_ENV_PROXY: '1', NODE_USE_SYSTEM_CA: '1' },
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    signal,
  })
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let received = 0
    let shown = 0
    onProgress(shown)
    const stalled = setTimeout(() => child.kill(), NO_DATA_TIMEOUT_MS)
    child.stdout.on('data', (chunk: Buffer) => {
      stalled.refresh()
      chunks.push(chunk)
      received += chunk.length
      if (received > size) child.kill()
      const percent = Math.floor((received / size) * 100)
      if (percent !== shown) onProgress((shown = percent))
    })
    child.once('error', reject)
    child.once('close', (code) => {
      clearTimeout(stalled)
      if (code === 0) resolve(Buffer.concat(chunks))
      else reject(new Error(`The download from ${HOST} failed. Check your internet connection, VPN, or proxy.`))
    })
  })
}

const DETAIL_LINE_LIMIT = 4
const DETAIL_LINE_LENGTH = 160
const DETAIL_LINE = /error|fatal|failed|denied|not found|no such|cause|hint/iu
/** Settings of the user's own Python projects that would redirect or break the packages voice installs for itself. */
const PROJECT_PYTHON_KEYS = [
  'PYTHONHOME',
  'PYTHONPATH',
  'UV_PROJECT',
  'UV_WORKING_DIR',
  'UV_WORKING_DIRECTORY',
  'UV_ENV_FILE',
]

export const UV_MISSING =
  'Voice needs uv, which installs and runs its Python packages, and uv was not found. Open /voice to set it up.'

const SETUP_FAILURES: readonly (readonly [pattern: RegExp, message: string])[] = [
  [
    /(?:cc|gcc|clang)['’]? failed: No such file|command ['‘](?:cc|gcc|clang)|directory: ['‘](?:cc|gcc|clang)/iu,
    'The voice packages are not ready-made for this system, so they need a C compiler. Install one, then try /voice ' +
      'on again.',
  ],
  [/no space left|os error 28\b/iu, 'The disk is full, so voice could not be set up. Free some space, then try again.'],
  [
    /No interpreter found|No download found|Python downloads/iu,
    'Voice needs Python 3.13. Run uv python install 3.13, then try /voice on again.',
  ],
  [
    /unexpected argument|unrecognized (?:option|subcommand)/iu,
    'This version of uv is too old for voice. Update uv, then try /voice on again.',
  ],
  [
    /permission denied|os error 13\b/iu,
    'uv could not write to its folders, so voice could not be set up. Check the permissions of the folder in the ' +
      'details below, then try /voice on again.',
  ],
  [
    /status code: 40[13]|\b40[13] (?:Unauthorized|Forbidden)|(?<!proxy )authentication/iu,
    'The Python package index refused the download. Sign in to it again, then try /voice on again.',
  ],
  [
    /certificate/iu,
    'A secure connection for the voice download failed. A proxy or VPN may be inspecting traffic. Try another ' +
      'network, then /voice on again.',
  ],
  [
    /failed to (?:fetch|download)|error sending request|dns error|connect error|network|timed out/iu,
    'Voice could not download what it needs. Check your internet connection, VPN, or proxy, then try /voice on ' +
      'again. Finished downloads are kept.',
  ],
  [
    /No solution found/iu,
    'The Python package index uv uses does not have the packages voice needs. Check your uv index settings, then ' +
      'try /voice on again.',
  ],
]

/** Explain why uv ended before voice started. */
export function setupFailure(output: string): string {
  return (
    SETUP_FAILURES.find(([pattern]) => pattern.test(output))?.[1] ?? 'Voice could not be set up. Try /voice on again.'
  )
}

/** How much of the downloads that uv has announced is done. It announces them in two steps: Python, then packages. */
export function setupProgress(output: string): string | undefined {
  const sizes = new Map<string, number>()
  for (const [, name, size, unit] of output.matchAll(/^Downloading (\S+).* \(([\d.]+)([KM])iB\)$/gmu)) {
    sizes.set(name!, Number(size) / (unit === 'K' ? 1024 : 1))
  }
  if (sizes.size === 0) return undefined
  const finished = [...output.matchAll(/^ Downloaded (\S+)/gmu)].map(([, name]) => sizes.get(name!) ?? 0)
  const sum = (values: Iterable<number>): number => Math.round([...values].reduce((total, value) => total + value, 0))
  return `${sum(finished)} of ${sum(sizes.values())} MB downloaded`
}

/** Keep the few lines of technical output that help a bug report, without credentials. */
export function technicalDetail(output: string): string {
  const lines = redactPreparationOutput(output)
    // A proxy setting can have a password without the https:// before it.
    .replace(/[^\s/:@]+:[^\s/@]+@/gu, '[redacted]@')
    .replaceAll('voice-sidecar', 'voice')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /[\p{L}\p{N}]/u.test(line))
  const relevant = lines.filter((line) => DETAIL_LINE.test(line))
  return (relevant.length ? relevant : lines)
    .slice(-DETAIL_LINE_LIMIT)
    .map((line) => (line.length > DETAIL_LINE_LENGTH ? `${line.slice(0, DETAIL_LINE_LENGTH - 3)}...` : line))
    .join('\n')
}

/**
 * Find uv on PATH, where its installers put it, which a terminal opened before the install does not have on PATH, or
 * where voice downloads it.
 */
export function findUv(environment: NodeJS.ProcessEnv = process.env, home = homedir()): string | undefined {
  return findOnPath('uv', environment, [
    join(home, '.local', 'bin'),
    join(home, '.cargo', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    downloadedUvFolder(),
  ])
}

export function findOnPath(
  name: string,
  environment: NodeJS.ProcessEnv,
  otherFolders: readonly string[] = []
): string | undefined {
  const file = process.platform === 'win32' ? `${name}.exe` : name
  // Windows calls it Path, which a copy of the environment keeps.
  const path = environment.PATH ?? environment.Path ?? ''
  return [...path.split(delimiter).filter(Boolean), ...otherFolders]
    .map((folder) => join(folder, file))
    .find(isExecutable)
}

export function voiceEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(environment).filter(([key]) => !PROJECT_PYTHON_KEYS.includes(key)))
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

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
  /** The uv that voice runs with, if there is one. */
  uv: string | undefined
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
    uv: findUv(environment),
    ...overrides,
  }
  const [sound, library] = await Promise.all([missingSound(machine), hasSoundLibrary(machine)])
  // Without sound hardware nothing that can be installed helps, so this comes first.
  if (sound) {
    const remote = ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY'].some((name) => environment[name])
    return { missing: sound, ...(remote ? { remote } : {}) }
  }
  if (!machine.uv) return { missing: 'uv' }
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
