import type { APIRoute } from 'astro'
import { changelogFeed } from '../../util/changelog-feed'

// Every release, across all streams.
export const GET: APIRoute = (context) => changelogFeed(context)
