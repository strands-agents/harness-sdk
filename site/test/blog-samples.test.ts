import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { blogSchema } from '../src/content.config'
import { readBlogSampleFile, resolveBlogSample } from '../src/util/blog-samples'

const sample = 'python/examples/sample'

describe('blog samples', () => {
  let checkout: string

  beforeEach(async () => {
    checkout = await mkdtemp(join(tmpdir(), 'blog-samples-'))
    vi.stubEnv('SAMPLES_SOURCE_DIR', checkout)
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(checkout, { recursive: true, force: true })
  })

  it('only accepts paths that stay relative to the checkout', () => {
    const post = {
      title: 'Example',
      date: '2026-12-16',
      description: 'Example',
      authors: ['strands-team'],
      product: ['harness'],
    }
    expect(blogSchema.safeParse({ ...post, sample }).success).toBe(true)
    expect(blogSchema.safeParse({ ...post, sample: '/example' }).success).toBe(false)
    expect(blogSchema.safeParse({ ...post, sample: 'code/../../secret' }).success).toBe(false)
  })

  it('provides a GitHub fallback when the checkout is missing the sample', async () => {
    expect(await resolveBlogSample(sample)).toEqual({
      githubUrl: 'https://github.com/strands-agents/samples/tree/main/python/examples/sample',
    })
  })

  it('resolves the selected nested files', async () => {
    const directory = join(checkout, sample)
    await mkdir(join(directory, 'code/nested'), { recursive: true })
    await writeFile(join(directory, 'code/nested/demo.py'), 'print("hello")\n')
    const resolved = await resolveBlogSample(sample)
    expect(resolved.directory).toMatch(/python[/\\]examples[/\\]sample$/)
    await expect(readBlogSampleFile(resolved.directory!, 'code/nested/demo.py')).resolves.toBe('print("hello")\n')
  })

  it('rejects a sample file symlink that points outside the sample directory', async () => {
    const directory = join(checkout, sample)
    await mkdir(join(directory, 'code/nested'), { recursive: true })
    await writeFile(join(checkout, 'elsewhere.txt'), 'outside the sample')
    await symlink(join(checkout, 'elsewhere.txt'), join(directory, 'code/nested/demo.py'))
    const resolved = await resolveBlogSample(sample)
    await expect(readBlogSampleFile(resolved.directory!, 'code/nested/demo.py')).rejects.toThrow(
      'Blog sample path must stay inside'
    )
  })
})
