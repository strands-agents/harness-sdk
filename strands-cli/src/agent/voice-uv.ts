import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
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
