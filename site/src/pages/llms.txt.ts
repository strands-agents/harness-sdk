import type { APIRoute } from 'astro'
import type { CollectionEntry } from 'astro:content'
import { getCollection } from 'astro:content'
import type { ChangelogRelease } from '@util/changelog'
import { getReleases } from '@util/changelog'
import { LANDINGS, SITE_SUMMARY, SITE_TITLE, buildLlmsIndex, focusedFileLines, textResponse } from '@util/llms'
import { FAQ_DESCRIPTION } from '../config/faq'
import { loadSidebarFromConfig, type StarlightSidebarItem } from '../sidebar'
import path from 'node:path'

/**
 * Every live page across every product. The Strands documentation MCP server
 * (strands-mcp) indexes every link in this file, so it must keep listing all of
 * them; the focused files (`/<product>/llms.txt`) are the slimmer option.
 */
export function buildLlmsTxt(
  docs: CollectionEntry<'docs'>[],
  sidebar: StarlightSidebarItem[],
  sampleGuides: CollectionEntry<'sampleGuides'>[],
  blogPosts: CollectionEntry<'blog'>[],
  releases: ChangelogRelease[]
): string {
  return buildLlmsIndex({
    title: SITE_TITLE,
    summary: SITE_SUMMARY,
    intro: [
      '## Focused files',
      '',
      'This file lists every page of every Strands product. For one product, or one SDK language of the harness, use a focused file:',
      '',
      ...focusedFileLines(),
    ],
    faq: { description: FAQ_DESCRIPTION },
    landings: LANDINGS,
    docs,
    includeDoc: () => true,
    dropSectionsWithoutPages: false,
    sidebar,
    sampleGuides,
    blogPosts,
    releases,
    changelogIndex: true,
  })
}

export const GET: APIRoute = async () => {
  const docs = await getCollection('docs', ({ data }) => !data.draft)
  const sidebar = loadSidebarFromConfig(path.resolve('./src/config/navigation.yml'), path.resolve('./src/content'))

  const sampleGuides = await getCollection('sampleGuides')
  const blogPosts = await getCollection('blog', ({ data }) => !data.draft)
  const releases = await getReleases()
  return textResponse(buildLlmsTxt(docs, sidebar, sampleGuides, blogPosts, releases))
}
