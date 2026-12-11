import type { APIRoute, GetStaticPaths } from 'astro'
import type { ChangelogStream } from '../../../config/changelog'
import { changelogFeed, streamFeedPaths } from '../../../util/changelog-feed'

// The feed of a product with one stream, e.g. /changelog/box/feed.xml.
export const getStaticPaths: GetStaticPaths = () => streamFeedPaths(false)

export const GET: APIRoute = (context) => changelogFeed(context, context.props.stream as ChangelogStream)
