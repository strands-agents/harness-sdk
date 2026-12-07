import { readFileSync } from 'node:fs'

import fg from 'fast-glob'
import { describe, expect, it } from 'vitest'

describe('inline syntax switches', () => {
  it('stay inside the sentence that introduces them', () => {
    const brokenPages = fg
      .sync('dist/docs/**/*.html')
      .filter((path) => /<\/p>\s*<syntax-switch\b/.test(readFileSync(path, 'utf8')))

    expect(brokenPages).toEqual([])
  })
})
