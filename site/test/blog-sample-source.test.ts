import { experimental_AstroContainer } from 'astro/container'
import { parse } from 'node-html-parser'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import BlogSampleSource from '../src/components/BlogSampleSource.astro'
import { readBlogSampleFile } from '../src/util/blog-samples'

vi.mock('../src/util/blog-samples', () => ({ readBlogSampleFile: vi.fn() }))

const githubUrl = 'https://github.com/strands-agents/samples/tree/main/python/example'
const sample = { githubUrl, directory: '/example' }
const excerpt = { path: 'main.py', lang: 'python', section: 'entry' }
const files = [{ path: 'main.py', lang: 'python' }]
const readFile = vi.mocked(readBlogSampleFile)

async function renderSource(props: {
  sample: { githubUrl: string; directory?: string }
  files: typeof files
  excerpt: typeof excerpt
}) {
  const container = await experimental_AstroContainer.create()
  return parse(await container.renderToString(BlogSampleSource, { props }))
}

describe('BlogSampleSource', () => {
  beforeEach(() => readFile.mockReset())

  it('links to GitHub when the checkout is missing', async () => {
    const doc = await renderSource({ sample: { githubUrl }, files, excerpt })
    expect(doc.querySelector('a')?.getAttribute('href')).toBe(githubUrl)
    expect(doc.querySelector('details')).toBeNull()
    expect(readFile).not.toHaveBeenCalled()
  })

  it('reports a missing excerpt section', async () => {
    readFile.mockResolvedValue('print("example")')
    await expect(renderSource({ sample, files, excerpt })).rejects.toThrow('Missing section entry in main.py')
  })

  it('reads one copy when an excerpt and a tab share a file', async () => {
    readFile.mockResolvedValue('# --8<-- [start:entry]\nprint("example")\n# --8<-- [end:entry]')
    const doc = await renderSource({ sample, files, excerpt })
    expect(readFile).toHaveBeenCalledExactlyOnceWith('/example', 'main.py')
    expect(doc.querySelector('details [role="tab"]')?.textContent.trim()).toBe('main.py')
    expect(doc.querySelectorAll('pre')).toHaveLength(2)
  })
})
