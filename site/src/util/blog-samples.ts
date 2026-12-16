import { existsSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { CANONICAL_SAMPLES_REPOSITORY } from '../config/samples'

export interface BlogSample {
  githubUrl: string
  directory?: string
}

async function resolveWithin(directory: string, path: string): Promise<string> {
  const resolved = await realpath(join(directory, path))
  const resolvedPath = relative(directory, resolved)
  if (!resolvedPath || isAbsolute(resolvedPath) || resolvedPath === '..' || resolvedPath.startsWith(`..${sep}`)) {
    throw new Error(`Blog sample path must stay inside ${directory}: ${path}`)
  }
  return resolved
}

export async function readBlogSampleFile(directory: string, path: string): Promise<string> {
  const file = await resolveWithin(directory, path)
  if (!(await stat(file)).isFile()) throw new Error(`Blog sample entry must be a file: ${path}`)
  return readFile(file, 'utf8')
}

export async function resolveBlogSample(samplePath: string): Promise<BlogSample> {
  const path = samplePath.split('/').map(encodeURIComponent).join('/')
  const githubUrl = `https://github.com/${CANONICAL_SAMPLES_REPOSITORY}/tree/main/${path}`
  const samplesDir = process.env.SAMPLES_SOURCE_DIR
  if (!samplesDir || !existsSync(join(samplesDir, samplePath))) return { githubUrl }

  const root = await realpath(samplesDir)
  const directory = await resolveWithin(root, samplePath)
  if (!(await stat(directory)).isDirectory()) throw new Error(`Expected a blog sample directory: ${samplePath}`)
  return { githubUrl, directory }
}
