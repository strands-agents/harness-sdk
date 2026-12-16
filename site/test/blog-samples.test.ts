import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { blogSchema } from '../src/content.config'
import { readBlogSampleFile, resolveBlogSample } from '../src/util/blog-samples'

const sample = 'python/examples/sample'
const githubUrl = 'https://github.com/strands-agents/samples/tree/main/python/examples/sample'

describe('blog samples', () => {
  let checkout: string

  beforeEach(async () => {
    checkout = await mkdtemp(join(tmpdir(), 'blog-samples-'))
    vi.stubEnv('SAMPLES_SOURCE_DIR', checkout)
    vi.stubEnv('SAMPLES_REQUIRE_SOURCE', undefined)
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

  it('provides a GitHub fallback for local builds without the sample', async () => {
    await expect(resolveBlogSample(sample, { draft: false })).resolves.toEqual({ githubUrl })
  })

  it('provides a GitHub fallback for drafts even when source is required', async () => {
    vi.stubEnv('SAMPLES_REQUIRE_SOURCE', '1')
    await expect(resolveBlogSample(sample, { draft: true })).resolves.toEqual({ githubUrl })
  })

  it('fails when a published blog sample is missing and source is required', async () => {
    vi.stubEnv('SAMPLES_REQUIRE_SOURCE', '1')
    await expect(resolveBlogSample(sample, { draft: false })).rejects.toThrow(
      `Blog sample directory missing: ${sample}`
    )

    vi.stubEnv('SAMPLES_SOURCE_DIR', undefined)
    await expect(resolveBlogSample(sample, { draft: false })).rejects.toThrow(
      `Blog sample directory missing: ${sample}`
    )
  })

  it('resolves the selected nested files', async () => {
    vi.stubEnv('SAMPLES_REQUIRE_SOURCE', '1')
    const directory = join(checkout, sample)
    await mkdir(join(directory, 'code/nested'), { recursive: true })
    await writeFile(join(directory, 'code/nested/demo.py'), 'print("hello")\n')
    const resolved = await resolveBlogSample(sample, { draft: false })
    expect(resolved.directory).toMatch(/python[/\\]examples[/\\]sample$/)
    await expect(readBlogSampleFile(resolved.directory!, 'code/nested/demo.py')).resolves.toBe('print("hello")\n')
  })

  it('rejects a sample file symlink that points outside the sample directory', async () => {
    const directory = join(checkout, sample)
    await mkdir(join(directory, 'code/nested'), { recursive: true })
    await writeFile(join(checkout, 'elsewhere.txt'), 'outside the sample')
    await symlink(join(checkout, 'elsewhere.txt'), join(directory, 'code/nested/demo.py'))
    const resolved = await resolveBlogSample(sample, { draft: false })
    await expect(readBlogSampleFile(resolved.directory!, 'code/nested/demo.py')).rejects.toThrow(
      'Blog sample path must stay inside'
    )
  })
})
