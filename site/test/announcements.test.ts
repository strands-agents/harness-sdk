import { describe, it, expect } from 'vitest'
import { getCollection } from 'astro:content'
import {
  activeAnnouncement,
  announcementExpires,
  bannerHrefs,
  ANNOUNCEMENT_DAYS,
  homepageBanner,
  homepageCommunityPost,
  latestPostBanner,
} from '../src/util/announcements'
import { announcementSchema } from '../src/content.config'
import type { Announcement } from '../src/content.config'

function makeAnnouncement(date: string, title = 'Announcement'): Announcement {
  return { title, href: '/blog/post/', linkText: 'Learn more', date: new Date(`${date}T00:00:00Z`) }
}

const day = (iso: string) => new Date(`${iso}T12:00:00Z`)

function makePost(date: string, title = 'Blog post') {
  return {
    id: title.toLowerCase().replaceAll(' ', '-'),
    data: { title, date: new Date(`${date}T00:00:00Z`) },
  }
}

describe('announcementExpires', () => {
  it('is the last day of the window', () => {
    expect(ANNOUNCEMENT_DAYS).toBe(14)
    expect(announcementExpires(makeAnnouncement('2026-10-01'))).toBe('2026-10-14')
  })

  it('uses expires when set', () => {
    const announcement = { ...makeAnnouncement('2026-10-01'), expires: new Date('2026-10-19T00:00:00Z') }
    expect(announcementExpires(announcement)).toBe('2026-10-19')
    expect(activeAnnouncement([announcement], day('2026-10-19'))).toBe(announcement)
    expect(activeAnnouncement([announcement], day('2026-10-20'))).toBeUndefined()
  })
})

describe('activeAnnouncement', () => {
  const announcement = makeAnnouncement('2026-10-01')

  it('shows the announcement through its last day', () => {
    expect(activeAnnouncement([announcement], day('2026-10-01'))).toBe(announcement)
    expect(activeAnnouncement([announcement], day('2026-10-14'))).toBe(announcement)
  })

  it('hides the announcement after two weeks', () => {
    expect(activeAnnouncement([announcement], day('2026-10-15'))).toBeUndefined()
  })

  it('hides announcements dated in the future', () => {
    expect(activeAnnouncement([announcement], day('2026-09-30'))).toBeUndefined()
  })

  it('restarts the window when the date is bumped', () => {
    const updated = { ...announcement, date: new Date('2026-10-10T00:00:00Z') }
    expect(activeAnnouncement([updated], day('2026-10-20'))).toBe(updated)
  })

  it('prefers the most recent active announcement', () => {
    const newer = makeAnnouncement('2026-10-05', 'Newer')
    expect(activeAnnouncement([announcement, newer], day('2026-10-06'))).toBe(newer)
  })

  it('returns undefined when there are no announcements', () => {
    expect(activeAnnouncement([], day('2026-10-01'))).toBeUndefined()
  })
})

describe('latestPostBanner', () => {
  it('uses the latest blog post', () => {
    const posts = [
      makePost('2026-10-14', 'Old post'),
      makePost('2026-10-16', 'Newest post'),
      makePost('2026-10-15', 'New post'),
    ]
    expect(latestPostBanner(posts)).toEqual({
      title: 'Newest post',
      href: '/blog/newest-post/',
      linkText: 'Read the post',
      date: new Date('2026-10-16T00:00:00Z'),
    })
  })

  it('returns undefined when there are no posts', () => {
    expect(latestPostBanner([])).toBeUndefined()
  })
})

describe('homepageCommunityPost', () => {
  const posts = [makePost('2026-10-16', 'Newest post'), makePost('2026-10-15', 'Older post')]

  it('skips the post already promoted by the banner', () => {
    expect(homepageCommunityPost(posts, ['/blog/newest-post/'])).toEqual(posts[1])
  })

  it('keeps the newest post when a manual announcement owns the banner', () => {
    expect(homepageCommunityPost(posts, ['/campaign/'])).toEqual(posts[0])
  })

  it('returns undefined when the banner uses the only post', () => {
    expect(homepageCommunityPost([posts[0]], ['/blog/newest-post/'])).toBeUndefined()
  })

  it('skips every post the banner links to', () => {
    expect(homepageCommunityPost(posts, ['/blog/newest-post/', '/blog/older-post/'])).toBeUndefined()
  })
})

describe('homepageBanner', () => {
  it('lets a newer blog post replace an older manual announcement', () => {
    const manual = makeAnnouncement('2026-10-07', 'Campaign')
    expect(homepageBanner([manual], [makePost('2026-10-15', 'New post')], day('2026-10-15'))).toEqual({
      title: 'New post',
      href: '/blog/new-post/',
      linkText: 'Read the post',
      date: new Date('2026-10-15T00:00:00Z'),
    })
  })

  it('uses a same-day manual announcement as an explicit override', () => {
    const manual = makeAnnouncement('2026-10-15', 'Campaign')
    const post = makePost('2026-10-15', 'New post')
    post.data.date = new Date('2026-10-15T18:00:00Z')
    expect(homepageBanner([manual], [post], day('2026-10-15'))).toEqual({
      title: 'Campaign',
      href: '/blog/post/',
      linkText: 'Learn more',
      date: new Date('2026-10-15T00:00:00Z'),
      expires: '2026-10-28',
    })
  })

  it('pins a manual announcement with an explicit expiry', () => {
    const manual = {
      ...makeAnnouncement('2026-10-01', 'Campaign'),
      expires: new Date('2026-10-20T00:00:00Z'),
    }
    expect(homepageBanner([manual], [makePost('2026-10-15', 'New post')], day('2026-10-15'))).toEqual({
      title: 'Campaign',
      href: '/blog/post/',
      linkText: 'Learn more',
      date: new Date('2026-10-01T00:00:00Z'),
      expires: '2026-10-20',
    })
  })

  it('falls back to the latest blog post after a manual announcement expires', () => {
    const manual = makeAnnouncement('2026-10-01', 'Campaign')
    expect(homepageBanner([manual], [makePost('2026-09-30', 'Latest post')], day('2026-10-15'))).toEqual({
      title: 'Latest post',
      href: '/blog/latest-post/',
      linkText: 'Read the post',
      date: new Date('2026-09-30T00:00:00Z'),
    })
  })

  it('uses a manual announcement when there are no posts', () => {
    const manual = makeAnnouncement('2026-10-15', 'Campaign')
    expect(homepageBanner([manual], [], day('2026-10-15'))).toEqual({
      title: 'Campaign',
      href: '/blog/post/',
      linkText: 'Learn more',
      date: new Date('2026-10-15T00:00:00Z'),
      expires: '2026-10-28',
    })
  })

  it('passes links through from a manual announcement', () => {
    const links = [
      { title: 'First', href: '/blog/first/' },
      { title: 'Second', href: '/blog/second/' },
    ]
    const manual = { ...makeAnnouncement('2026-10-15', 'Two launches'), links }
    const banner = homepageBanner([manual], [makePost('2026-10-15', 'Second')], day('2026-10-15'))
    expect(banner?.links).toEqual(links)
    expect(bannerHrefs(banner)).toEqual(['/blog/first/', '/blog/second/'])
  })

  it('adds a newer blog post in front of a multi-link announcement', () => {
    const links = [
      { title: 'First', href: '/blog/first/' },
      { title: 'Second', href: '/blog/second/' },
    ]
    const manual = { ...makeAnnouncement('2026-10-07', 'Campaign'), links }
    const posts = [makePost('2026-10-07', 'Second'), makePost('2026-10-09', 'New post')]

    expect(homepageBanner([manual], posts, day('2026-10-09'))).toEqual({
      title: 'Campaign',
      href: '/blog/new-post/',
      linkText: 'Learn more',
      links: [{ title: 'New post', href: '/blog/new-post/' }, ...links],
      date: new Date('2026-10-07T00:00:00Z'),
      expires: '2026-10-20',
    })
    expect(homepageBanner([manual], posts, day('2026-10-21'))).toEqual(latestPostBanner(posts))
  })

  it('keeps a pinned multi-link announcement as written', () => {
    const links = [
      { title: 'First', href: '/blog/first/' },
      { title: 'Second', href: '/blog/second/' },
    ]
    const manual = {
      ...makeAnnouncement('2026-10-07', 'Campaign'),
      links,
      expires: new Date('2026-10-20T00:00:00Z'),
    }

    expect(homepageBanner([manual], [makePost('2026-10-09', 'New post')], day('2026-10-09'))?.links).toEqual(links)
  })

  it('does not repeat a newer blog post the announcement already links to', () => {
    const links = [
      { title: 'First', href: '/blog/first/' },
      { title: 'Second', href: '/blog/second/' },
    ]
    const manual = { ...makeAnnouncement('2026-10-07', 'Campaign'), links }

    expect(homepageBanner([manual], [makePost('2026-10-09', 'Second')], day('2026-10-09'))?.links).toEqual([
      { title: 'Second', href: '/blog/second/' },
      { title: 'First', href: '/blog/first/' },
    ])
  })

  it('returns undefined when there are no announcements or posts', () => {
    expect(homepageBanner([], [], day('2026-10-15'))).toBeUndefined()
  })
})

describe('announcementSchema', () => {
  it('defaults linkText and rejects invalid dates', () => {
    expect(announcementSchema.parse({ title: 't', href: '/x/', date: '2026-10-01' })).toEqual({
      title: 't',
      href: '/x/',
      linkText: 'Learn more',
      date: new Date('2026-10-01T00:00:00Z'),
    })
    expect(announcementSchema.safeParse({ title: 't', href: '/x/', date: '2026-02-30' }).success).toBe(false)
  })

  it('rejects expires before date', () => {
    const result = announcementSchema.safeParse({ title: 't', href: '/x/', date: '2026-10-05', expires: '2026-10-04' })
    expect(result.success).toBe(false)
    expect(result.error?.issues[0]?.path).toEqual(['expires'])
  })

  it('requires href unless links is set', () => {
    const links = [
      { title: 'a', href: '/a/' },
      { title: 'b', href: 'https://example.com/b' },
    ]
    expect(announcementSchema.safeParse({ title: 't', links, date: '2026-10-01' }).success).toBe(true)
    const missing = announcementSchema.safeParse({ title: 't', date: '2026-10-01' })
    expect(missing.success).toBe(false)
    expect(missing.error?.issues[0]?.path).toEqual(['href'])
  })

  it('uses the first link as href when only links is set', () => {
    const links = [
      { title: 'First', href: '/blog/first/' },
      { title: 'Second', href: '/blog/second/' },
    ]
    const manual = announcementSchema.parse({ title: 'Two launches', links, date: '2026-10-15' })
    expect(homepageBanner([manual], [], day('2026-10-15'))?.href).toBe('/blog/first/')
  })

  it('validates every announcement in the collection', async () => {
    const entries = await getCollection('announcements')
    for (const entry of entries) {
      expect(announcementSchema.safeParse(entry.data).success).toBe(true)
    }
  })
})
