import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

import { redactPreparationOutput } from '../project/preparation.js'
import { downloadedUvFolder } from './voice-uv.js'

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
