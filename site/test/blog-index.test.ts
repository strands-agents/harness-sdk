import { describe, it, expect } from 'vitest'
import {
  splitFeatured,
  monthKey,
  recentMonthsFrom,
  groupKey,
  groupLabel,
  headingsBefore,
  headingCovers,
  pageEnd,
  summarizeNames,
  postCountLabel,
  matchesPost,
  stateToQuery,
  queryToState,
  blogProductMeta,
  orderProductKeys,
} from '../src/util/blog-index'

const p = (day: string) => ({ id: day, date: new Date(`${day}T00:00:00Z`) })
const ids = (posts: { id: string }[]) => posts.map((x) => x.id)
const split = (days: string[]) => splitFeatured(days.map(p), (x) => x.date)

describe('splitFeatured', () => {
  it('features the newest post and caps the strip at three', () => {
    const r = split(['2026-12-01', '2026-11-30', '2026-11-29', '2026-11-23', '2026-11-18', '2026-10-01'])
    expect(r.featured?.id).toBe('2026-12-01')
    expect(ids(r.alsoNew)).toEqual(['2026-11-30', '2026-11-29', '2026-11-23'])
  })

  it('includes a post 30 days older and excludes one 31 days older', () => {
    const r = split(['2026-12-01', '2026-11-01', '2026-10-31'])
    expect(ids(r.alsoNew)).toEqual(['2026-11-01'])
  })

  it('returns an empty strip when nothing else is recent', () => {
    const r = split(['2026-02-23', '2025-12-12'])
    expect(r.alsoNew).toEqual([])
  })

  it('handles one post and no posts', () => {
    expect(split(['2026-12-01'])).toEqual({ featured: p('2026-12-01'), alsoNew: [] })
    expect(split([])).toEqual({ featured: undefined, alsoNew: [] })
  })
})

describe('grouping', () => {
  it('keys months in UTC', () => {
    expect(monthKey(new Date('2026-11-30T23:30:00Z'))).toBe('2026-11')
    expect(monthKey(new Date('2026-12-01T00:00:00Z'))).toBe('2026-12')
  })

  it('starts the recent window eleven months before the newest month', () => {
    expect(recentMonthsFrom('2026-12')).toBe('2026-01')
    expect(recentMonthsFrom('2027-01')).toBe('2026-02')
    expect(recentMonthsFrom('2027-06')).toBe('2026-07')
  })

  it('groups recent months by month and older posts by year', () => {
    expect(groupKey('2026-11', '2026-01', false)).toBe('2026-11')
    expect(groupKey('2025-12', '2026-01', false)).toBe('2025')
    expect(groupKey('2026-11', '2026-01', true)).toBe('2026')
  })

  it('keeps month groups for the previous year after a January post', () => {
    expect(groupKey('2026-11', '2026-02', false)).toBe('2026-11')
    expect(groupKey('2026-01', '2026-02', false)).toBe('2026')
  })

  it('labels month and year keys', () => {
    expect(groupLabel('2026-11')).toBe('November 2026')
    expect(groupLabel('2025')).toBe('2025')
  })
})

describe('headingCovers', () => {
  it('covers the posts of its month or year', () => {
    expect(headingCovers('month', '2026-11', '2026-11', '2026-01')).toBe(true)
    expect(headingCovers('month', '2026-11', '2026-10', '2026-01')).toBe(false)
    expect(headingCovers('year', '2026', '2026-03', '2026-06')).toBe(true)
    expect(headingCovers('year', '2026', '2025-12', '2026-06')).toBe(false)
  })

  it('limits an older heading to the months before the recent window', () => {
    expect(headingCovers('older', '2026', '2026-03', '2026-06')).toBe(true)
    expect(headingCovers('older', '2026', '2026-07', '2026-06')).toBe(false)
    expect(headingCovers('older', '2025', '2026-03', '2026-06')).toBe(false)
  })
})

describe('headingsBefore', () => {
  const post = (month: string, listed = true) => ({ month, listed })
  const summary = (headings: ReturnType<typeof headingsBefore>) =>
    headings.map((group) => group.map((heading) => `${heading.kind}:${heading.label}:${heading.count}`))

  it('heads recent posts by month and older years by year', () => {
    const posts = [
      post('2026-12', false),
      post('2026-11'),
      post('2026-11'),
      post('2026-10'),
      post('2025-12'),
      post('2025-09'),
    ]

    expect(summary(headingsBefore(posts, '2026-01'))).toEqual([
      ['year:2026:4', 'month:December 2026:0'],
      ['month:November 2026:2'],
      [],
      ['month:October 2026:1'],
      ['year:2025:2', 'older:2025:2'],
      [],
    ])
  })

  it('labels the part of a year that fell out of the recent window', () => {
    const posts = [post('2027-01', false), post('2026-12'), post('2026-02'), post('2026-01'), post('2025-11')]

    expect(summary(headingsBefore(posts, '2026-02'))).toEqual([
      ['year:2027:1', 'month:January 2027:0'],
      ['year:2026:3', 'month:December 2026:1'],
      ['month:February 2026:1'],
      ['older:Earlier in 2026:1'],
      ['year:2025:1', 'older:2025:1'],
    ])
  })

  it('returns nothing for no posts', () => {
    expect(headingsBefore([], '2026-01')).toEqual([])
  })
})

describe('pageEnd', () => {
  const nov = '2026-11'
  const oct = '2026-10'

  it('stops at the target when it ends a month', () => {
    expect(pageEnd([nov, nov, nov, nov, nov, nov, oct, oct], 6)).toBe(6)
  })

  it('extends to finish the month the target lands in', () => {
    expect(pageEnd([nov, nov, nov, nov, nov, nov, nov, oct], 6)).toBe(7)
    expect(pageEnd([nov, nov, oct, oct, oct, '2026-09'], 3)).toBe(5)
  })

  it('pages through a year group without finishing it', () => {
    expect(pageEnd(['2026', '2026', '2026', '2026', '2026', '2026', '2026', '2025'], 6)).toBe(6)
  })

  it('clamps to the list length', () => {
    expect(pageEnd([nov, oct], 6)).toBe(2)
    expect(pageEnd([], 6)).toBe(0)
  })
})

describe('summarizeNames', () => {
  it('shows the first name and a count of the rest', () => {
    expect(summarizeNames(['Noor Randhawa'])).toBe('Noor Randhawa')
    expect(summarizeNames(['Noor Randhawa', 'A', 'B'])).toBe('Noor Randhawa +2')
    expect(summarizeNames([])).toBe('')
  })
})

describe('postCountLabel', () => {
  it('pluralizes', () => {
    expect(postCountLabel(1)).toBe('1 post')
    expect(postCountLabel(6)).toBe('6 posts')
    expect(postCountLabel(0)).toBe('0 posts')
  })
})

describe('matchesPost', () => {
  const card = { search: 'strands box brings its sandbox to linux morgan willis box /box', products: ['box'] }
  const multi = { search: 'rust support', products: ['harness', 'harness-sdk'] }

  it('matches everything with the default state', () => {
    expect(matchesPost(card, { product: '', search: '' })).toBe(true)
  })

  it('matches a post under each of its products', () => {
    expect(matchesPost(multi, { product: 'harness', search: '' })).toBe(true)
    expect(matchesPost(multi, { product: 'harness-sdk', search: '' })).toBe(true)
    expect(matchesPost(multi, { product: 'box', search: '' })).toBe(false)
  })

  it('searches case-insensitively and trims', () => {
    expect(matchesPost(card, { product: '', search: '  LINUX ' })).toBe(true)
    expect(matchesPost(card, { product: '', search: 'kubernetes' })).toBe(false)
  })

  it('matches every search term in any order', () => {
    expect(matchesPost(card, { product: '', search: ' linux   SANDBOX ' })).toBe(true)
    expect(matchesPost(card, { product: '', search: 'linux kubernetes' })).toBe(false)
  })

  it('requires both product and search to match', () => {
    expect(matchesPost(card, { product: 'evals', search: 'linux' })).toBe(false)
  })
})

describe('URL state', () => {
  const known = new Set(['box', 'evals'])

  it('round-trips non-default state', () => {
    expect(stateToQuery({ product: 'box', search: ' evals ' })).toBe('product=box&q=evals')
    expect(stateToQuery({ product: '', search: '' })).toBe('')
    expect(queryToState('?product=box&q=evals', known)).toEqual({ product: 'box', search: 'evals' })
  })

  it('keeps unrelated query parameters', () => {
    expect(stateToQuery({ product: 'box', search: '' }, '?utm_source=li&product=evals&q=old')).toBe(
      'utm_source=li&product=box'
    )
    expect(stateToQuery({ product: '', search: '' }, '?utm_source=li')).toBe('utm_source=li')
  })

  it('drops unknown and prototype-chain product values', () => {
    expect(queryToState('?product=nope', known).product).toBe('')
    expect(queryToState('?product=toString', known).product).toBe('')
    expect(queryToState('', known)).toEqual({ product: '', search: '' })
  })
})

describe('product meta', () => {
  const nav = [
    { label: 'Harness SDK', slug: '/harness-sdk', accent: 'teal' },
    { label: 'Box', slug: '/box', accent: 'purple' },
  ]

  it('reads known products from the nav list', () => {
    expect(blogProductMeta('harness-sdk', nav)).toEqual({
      key: 'harness-sdk',
      label: 'Harness SDK',
      slug: '/harness-sdk',
      accent: 'teal',
    })
  })

  it('defines labs and community for the blog', () => {
    expect(blogProductMeta('labs', nav)).toEqual({ key: 'labs', label: 'Labs', slug: '/labs', accent: 'blue' })
    expect(blogProductMeta('community', nav)).toEqual({
      key: 'community',
      label: 'Community',
      slug: '/community',
      accent: undefined,
    })
  })

  it('derives a label for a new key with the default color', () => {
    expect(blogProductMeta('model-router', nav)).toEqual({
      key: 'model-router',
      label: 'Model Router',
      slug: '/model-router',
      accent: undefined,
    })
  })

  it('orders nav products first, then labs, community, then new keys alphabetically', () => {
    expect(orderProductKeys(['community', 'zeta', 'box', 'labs', 'alpha', 'harness-sdk', 'box'], nav)).toEqual([
      'harness-sdk',
      'box',
      'labs',
      'community',
      'alpha',
      'zeta',
    ])
  })
})
