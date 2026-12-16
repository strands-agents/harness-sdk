import { describe, it, expect, vi } from 'vitest'
import { KeywordSearchStrategy, matchingSections, searchOrScan, stem, tokenize, tokenOverlapScore } from '../keyword.js'
import { InMemoryStorage } from '../../in-memory-storage.js'
import { logger } from '../../../logging/logger.js'
import type { Storage } from '../../storage.js'
import type { SearchStrategy } from '../types.js'

describe('KeywordSearchStrategy', () => {
  it('returns matching entries scored by token overlap', async () => {
    const storage = new InMemoryStorage()
    await storage.write('notes/dark-mode.md', new TextEncoder().encode('enable dark mode in settings'))
    await storage.write('notes/deploy.md', new TextEncoder().encode('deploy to production'))

    const results = await KeywordSearchStrategy.search(storage, 'dark mode')

    expect(results).toHaveLength(1)
    expect(results[0]!.key).toBe('notes/dark-mode.md')
    expect(results[0]!.score).toBeGreaterThan(0)
  })

  it('returns the stored bytes with each result', async () => {
    const storage = new InMemoryStorage()
    const data = new TextEncoder().encode('enable dark mode in settings')
    await storage.write('notes/dark-mode.md', data)

    const results = await KeywordSearchStrategy.search(storage, 'dark mode')

    expect(results).toStrictEqual([{ key: 'notes/dark-mode.md', score: 2, data }])
  })

  it('skips entries whose read throws', async () => {
    const storage = new InMemoryStorage()
    await storage.write('good.md', new TextEncoder().encode('dark mode'))
    await storage.write('locked.md', new TextEncoder().encode('dark mode'))
    const originalRead = storage.read.bind(storage)
    vi.spyOn(storage, 'read').mockImplementation(async (key: string) => {
      if (key === 'locked.md') throw new Error("Failed to read 'locked.md' from local storage")
      return originalRead(key)
    })

    const results = await KeywordSearchStrategy.search(storage, 'dark mode')

    expect(results.map((result) => result.key)).toStrictEqual(['good.md'])
  })

  it('returns empty array for empty query', async () => {
    const storage = new InMemoryStorage()
    await storage.write('key', new TextEncoder().encode('content'))

    const results = await KeywordSearchStrategy.search(storage, '')
    expect(results).toEqual([])
  })

  it('returns empty array for whitespace-only query', async () => {
    const storage = new InMemoryStorage()
    await storage.write('key', new TextEncoder().encode('content'))

    const results = await KeywordSearchStrategy.search(storage, '   ')
    expect(results).toEqual([])
  })

  it('matches case-insensitively', async () => {
    const storage = new InMemoryStorage()
    await storage.write('note.md', new TextEncoder().encode('Dark Mode Toggle'))

    const results = await KeywordSearchStrategy.search(storage, 'dark mode')

    expect(results).toHaveLength(1)
  })

  it('includes the key in the scoring text', async () => {
    const storage = new InMemoryStorage()
    await storage.write('dark-mode.md', new TextEncoder().encode('some unrelated body'))

    const results = await KeywordSearchStrategy.search(storage, 'dark mode')

    expect(results).toHaveLength(1)
    expect(results[0]!.key).toBe('dark-mode.md')
  })

  it('ranks results by score descending', async () => {
    const storage = new InMemoryStorage()
    await storage.write('a.md', new TextEncoder().encode('dark'))
    await storage.write('b.md', new TextEncoder().encode('dark mode toggle feature'))

    const results = await KeywordSearchStrategy.search(storage, 'dark mode')

    expect(results.length).toBe(2)
    expect(results[0]!.score).toBeGreaterThanOrEqual(results[1]!.score)
  })

  it('returns empty array when no content matches', async () => {
    const storage = new InMemoryStorage()
    await storage.write('note.md', new TextEncoder().encode('completely unrelated content'))

    const results = await KeywordSearchStrategy.search(storage, 'kubernetes deployment')
    expect(results).toEqual([])
  })

  it('ignores stop words in the query', async () => {
    const storage = new InMemoryStorage()
    await storage.write('deploy.md', new TextEncoder().encode('the deploy process runs nightly'))
    await storage.write('weather.md', new TextEncoder().encode('what is the weather like'))

    const results = await KeywordSearchStrategy.search(storage, 'what is the deploy process')

    expect(results.map((result) => result.key)).toStrictEqual(['deploy.md'])
  })

  it('returns empty array for a query made only of stop words', async () => {
    const storage = new InMemoryStorage()
    await storage.write('note.md', new TextEncoder().encode('what is the plan'))

    const results = await KeywordSearchStrategy.search(storage, 'what is the')
    expect(results).toEqual([])
  })

  it('does not score the file extension of the key', async () => {
    const storage = new InMemoryStorage()
    await storage.write('release-notes.md', new TextEncoder().encode('ship on fridays'))

    expect(await KeywordSearchStrategy.search(storage, 'update AGENTS.md')).toEqual([])
    expect((await KeywordSearchStrategy.search(storage, 'release')).map((result) => result.key)).toStrictEqual([
      'release-notes.md',
    ])
  })

  it('reads entries in concurrent batches of at most 8', async () => {
    const storage = new InMemoryStorage()
    for (let index = 0; index < 20; index++) {
      await storage.write(`note-${index}.md`, new TextEncoder().encode('dark mode'))
    }
    const originalRead = storage.read.bind(storage)
    let inFlight = 0
    let maxInFlight = 0
    vi.spyOn(storage, 'read').mockImplementation(async (key: string) => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 1))
      inFlight--
      return originalRead(key)
    })

    const results = await KeywordSearchStrategy.search(storage, 'dark mode')

    expect(results).toHaveLength(20)
    expect(maxInFlight).toBe(8)
  })

  it('matches inflected word forms in queries and entries', async () => {
    const storage = new InMemoryStorage()
    await storage.write('prefs.md', new TextEncoder().encode('User prefers Amazon Nova models.'))

    const results = await KeywordSearchStrategy.search(storage, 'What model family do I prefer?')

    expect(results.map(({ key, score }) => [key, score])).toStrictEqual([['prefs.md', 2]])
    for (const query of ['model family prefer', 'preferred models', 'preferring model']) {
      expect((await KeywordSearchStrategy.search(storage, query)).map(({ key }) => key)).toStrictEqual(['prefs.md'])
    }
  })
})

describe('searchOrScan', () => {
  const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)

  /** A custom backend implementing only the required members, so it has no `search` of its own. */
  const withoutSearch = (inner: InMemoryStorage): Storage => ({
    write: (key, data) => inner.write(key, data),
    read: (key) => inner.read(key),
    delete: (key) => inner.delete(key),
    list: (query) => inner.list(query),
  })

  it('uses the storage own search when it has one', async () => {
    const strategy: SearchStrategy<InMemoryStorage> = { search: async () => [{ key: 'ranked.md', score: 1 }] }
    const storage = new InMemoryStorage({ searchStrategy: strategy })
    await storage.write('scanned.md', bytes('enable dark mode in settings'))

    expect(await searchOrScan(storage, 'dark mode')).toStrictEqual([{ key: 'ranked.md', score: 1 }])
  })

  it('scans by keyword when the storage has no search', async () => {
    const inner = new InMemoryStorage()
    await inner.write('notes.md', bytes('enable dark mode in settings'))

    const results = await searchOrScan(withoutSearch(inner), 'dark mode')

    expect(results.map(({ key }) => key)).toStrictEqual(['notes.md'])
  })

  it('scans by keyword when the storage search throws', async () => {
    using warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const failing: SearchStrategy<InMemoryStorage> = {
      search: async () => {
        throw new Error('index unavailable')
      },
    }
    const storage = new InMemoryStorage({ searchStrategy: failing })
    await storage.write('notes.md', bytes('enable dark mode in settings'))

    const results = await searchOrScan(storage, 'dark mode')

    expect(results.map(({ key }) => key)).toStrictEqual(['notes.md'])
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('falling back to a keyword scan'))
  })
})

describe('stem', () => {
  it.each([
    ['models', 'model'],
    ['prefers', 'prefer'],
    ['preferred', 'prefer'],
    ['preferring', 'prefer'],
    ['cities', 'city'],
    ['tried', 'try'],
    ['processes', 'process'],
    ['watches', 'watch'],
    ['running', 'run'],
    ['deployed', 'deploy'],
  ])('stems %s to %s', (token, expected) => {
    expect(stem(token)).toBe(expected)
  })

  it.each(['class', 'status', 'this', 'speed', 'string', 'world_1', 'café'])('leaves %s unchanged', (token) => {
    expect(stem(token)).toBe(token)
  })

  it('counts singular and plural forms in content once', () => {
    expect(tokenOverlapScore(tokenize('model'), 'model models')).toBe(1)
  })
})

describe('matchingSections', () => {
  const lines = (count: number): string[] => Array.from({ length: count }, (_, index) => `line ${index + 1}`)

  it('centres a section on the matching line', () => {
    const content = lines(20)
    content[9] = 'the answer'

    const sections = matchingSections(content, (text) => (text.includes('the answer') ? 1 : 0), 2)

    expect(sections).toStrictEqual([{ start: 7, end: 11, score: 1 }])
  })

  it('clamps a section to the bounds of the content', () => {
    const content = ['the answer', ...lines(3)]

    const sections = matchingSections(content, (text) => (text.includes('the answer') ? 1 : 0), 10)

    expect(sections).toStrictEqual([{ start: 0, end: 3, score: 1 }])
  })

  it('reports one section per passage rather than one per matching line', () => {
    const content = lines(30)
    content[9] = 'the answer'
    content[10] = 'the answer again'
    content[25] = 'the answer elsewhere'

    const sections = matchingSections(content, (text) => (text.includes('the answer') ? 1 : 0), 2)

    expect(sections.map((section) => [section.start, section.end])).toStrictEqual([
      [7, 11],
      [23, 27],
    ])
  })

  it('keeps a section whose matching line a better overlapping section does not reach', () => {
    const content = lines(15)
    content[5] = 'alpha beta'
    content[9] = 'alpha'

    // Sections 3-7 and 7-11 overlap on line 7, and the better one stops three lines short of line 9.
    const sections = matchingSections(content, (text) => text.split(' ').filter(isQueryTerm).length, 2)

    expect(sections.map((section) => [section.start, section.end])).toStrictEqual([
      [3, 7],
      [7, 11],
    ])
  })

  it('ranks sections by the score of the whole section, best-first', () => {
    const content = ['alpha', 'filler', 'filler', 'filler', 'filler', 'filler', 'alpha beta gamma']

    const sections = matchingSections(
      content,
      (text) => text.split(/\s+/).filter((word) => word !== 'filler').length,
      1
    )

    expect(sections.map((section) => section.start)).toStrictEqual([5, 0])
  })

  it('takes any scorer, so a strategy ranking by something other than token overlap can use it', () => {
    const content = ['short', 'a much longer line of prose', 'short']

    // Scores by length, with no notion of a query at all.
    const sections = matchingSections(content, (text) => (text.length > 10 ? text.length : 0), 0)

    expect(sections).toStrictEqual([{ start: 1, end: 1, score: 27 }])
  })

  it('returns nothing when no line matches', () => {
    expect(matchingSections(lines(5), () => 0, 2)).toStrictEqual([])
  })
})

function isQueryTerm(word: string): boolean {
  return word === 'alpha' || word === 'beta'
}
