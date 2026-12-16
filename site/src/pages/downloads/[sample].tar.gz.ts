import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import type { APIRoute, GetStaticPaths } from 'astro'
import { getEntry } from 'astro:content'

const sample = 'ergo-pr-reviewer'
const filename = `${sample}.tar.gz`
const sampleFiles = [
  'Cargo.lock',
  'Cargo.toml',
  'README.md',
  'review-prompt.md',
  'src/main.rs',
  'src/repository.rs',
  'src/verification.rs',
]
const licenseFiles = ['LICENSE.APACHE', 'NOTICE']
const run = promisify(execFile)

export const getStaticPaths: GetStaticPaths = async () => {
  const post = await getEntry('blog', 'reviewing-agent-code-amazon-ergo-rust')
  return post && (!import.meta.env.PROD || !post.data.draft) ? [{ params: { sample } }] : []
}

export const GET: APIRoute = async () => {
  const staging = await mkdtemp(join(tmpdir(), `${sample}-`))
  try {
    await mkdir(join(staging, sample, 'src'), { recursive: true })
    const sources = [
      ...sampleFiles.map((file) => [join('examples', sample, file), file] as const),
      ...licenseFiles.map((file) => [join('..', file), file] as const),
    ]
    await Promise.all(
      sources.map(async ([source, file]) => {
        const target = join(staging, sample, file)
        await copyFile(source, target)
        await utimes(target, 0, 0)
      })
    )

    const entries = sources.map(([, file]) => `${sample}/${file}`)
    const { stdout } = await run(
      'tar',
      ['-cf', '-', '--format=ustar', '--owner=0', '--group=0', '--numeric-owner', '-C', staging, ...entries],
      { encoding: 'buffer', env: { ...process.env, COPYFILE_DISABLE: '1', TAR_OPTIONS: '' } }
    )
    return new Response(new Uint8Array(gzipSync(stdout)), {
      headers: {
        'Content-Type': 'application/gzip',
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    })
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}
