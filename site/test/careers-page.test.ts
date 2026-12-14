import { readFileSync } from 'node:fs'

import { getCollection } from 'astro:content'
import { parse } from 'node-html-parser'
import { describe, expect, it } from 'vitest'

function builtPage(route: string) {
  return parse(readFileSync(new URL(`../dist/${route}index.html`, import.meta.url), 'utf8'))
}

describe('careers page', () => {
  it('links every curated job to its posting', async () => {
    const jobs = await getCollection('jobs')
    const page = builtPage('careers/')
    const links = page.querySelectorAll('.careers-job a').map((a) => a.getAttribute('href'))

    expect(links.sort()).toEqual(jobs.map((job) => job.data.href).sort())
    expect(page.querySelector('.careers-page__empty') !== null).toBe(jobs.length === 0)
  })

  it.each(['.strands-nav__links', '.strands-nav__mobile', 'footer.footer'])('is linked from %s', (selector) => {
    const links = builtPage('').querySelectorAll(`${selector} a`)
    expect(links.some((a) => a.getAttribute('href')?.endsWith('/careers/'))).toBe(true)
  })
})
