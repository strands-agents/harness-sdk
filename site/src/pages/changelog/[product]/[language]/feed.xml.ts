import type { APIRoute, GetStaticPaths } from 'astro'
import type { ChangelogStream } from '../../../../config/changelog'
import { changelogFeed, streamFeedPaths } from '../../../../util/changelog-feed'

// The feed of one SDK or Harness language, e.g. /changelog/sdk/python/feed.xml.
export const getStaticPaths: GetStaticPaths = () => streamFeedPaths(true)

export const GET: APIRoute = (context) => changelogFeed(context, context.props.stream as ChangelogStream)
