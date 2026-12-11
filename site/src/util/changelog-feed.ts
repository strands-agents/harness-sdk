import type { APIContext } from 'astro'
import rss from '@astrojs/rss'
import { changelogStreams, streamLabel, type ChangelogStream } from '../config/changelog'
import { getReleases, releaseSlug, HIDDEN_AREAS } from './changelog'
import { pathWithBase } from './links'

/** `getStaticPaths` entries for the stream feed routes, `withLanguage` picking SDK/Harness or the rest. */
export function streamFeedPaths(withLanguage: boolean) {
  return changelogStreams()
    .filter((stream) => Boolean(stream.language) === withLanguage)
    .map((stream) => ({
      params: stream.language ? { product: stream.sdk, language: stream.language } : { product: stream.sdk },
      props: { stream },
    }))
}

/** RSS of one stream's releases, or of every release when `stream` is omitted. */
export async function changelogFeed(context: APIContext, stream?: ChangelogStream): Promise<Response> {
  const releases = (await getReleases()).filter(
    (r) => !stream || (r.data.sdk === stream.sdk && r.data.language === stream.language)
  )
  const label = stream ? streamLabel(stream.sdk, stream.language) : ''
  return rss({
    title: stream ? `Strands Agents ${label} changelog` : 'Strands Agents Changelog',
    description: stream ? `${label} releases of Strands Agents.` : 'Releases across Strands Agents products.',
    site: context.site!,
    items: releases.map((r) => ({
      title: `${streamLabel(r.data.sdk, r.data.language)} v${r.data.version}`,
      pubDate: r.data.date,
      description:
        r.data.highlights ||
        r.data.entries
          .slice(0, 5)
          .map((e) => `• ${e.title}`)
          .join('\n') ||
        `Release ${r.data.version}`,
      // Link to the on-site detail page (the canonical home for the release),
      // not the GitHub release — keeps readers on the docs site.
      link: pathWithBase(`/changelog/${releaseSlug(r)}/`),
      categories: [...new Set(r.data.entries.flatMap((e) => e.areas))].filter((a) => !HIDDEN_AREAS.has(a)),
    })),
    customData: '<language>en-us</language>',
  })
}
