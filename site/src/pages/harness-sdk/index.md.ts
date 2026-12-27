import type { APIRoute } from 'astro'
import { buildHarnessLandingMarkdown } from '../../config/harness-landing'

export const GET: APIRoute = async () =>
  new Response(await buildHarnessLandingMarkdown('harness-sdk'), {
    headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
  })
