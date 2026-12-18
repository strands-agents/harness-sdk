import { existsSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { CANONICAL_SAMPLES_REPOSITORY } from '../config/samples'
import { isPathInside } from './file-paths'

export interface BlogSample {
  githubUrl: string
  directory?: string
}

async function resolveWithin(directory: string, path: string): Promise<string> {
  const resolved = await realpath(join(directory, path))
  if (resolved === directory || !isPathInside(directory, resolved)) {
    throw new Error(`Blog sample path must stay inside ${directory}: ${path}`)
  }
  return resolved
}

export async function readBlogSampleFile(directory: string, path: string): Promise<string> {
  const file = await resolveWithin(directory, path)
  if (!(await stat(file)).isFile()) throw new Error(`Blog sample entry must be a file: ${path}`)
  return readFile(file, 'utf8')
}

export async function resolveBlogSample(samplePath: string, { draft }: { draft: boolean }): Promise<BlogSample> {
  const path = samplePath.split('/').map(encodeURIComponent).join('/')
  const githubUrl = `https://github.com/${CANONICAL_SAMPLES_REPOSITORY}/tree/main/${path}`
  const samplesDir = process.env.SAMPLES_SOURCE_DIR
  if (!samplesDir || !existsSync(join(samplesDir, samplePath))) {
    if (!draft && process.env.SAMPLES_REQUIRE_SOURCE === '1') {
      throw new Error(`Blog sample directory missing: ${samplePath}. Check the checkout in SAMPLES_SOURCE_DIR.`)
    }
    return { githubUrl }
  }

  const root = await realpath(samplesDir)
  const directory = await resolveWithin(root, samplePath)
  if (!(await stat(directory)).isDirectory()) throw new Error(`Expected a blog sample directory: ${samplePath}`)
  return { githubUrl, directory }
}
