import type { APIRoute } from 'astro'
import { landingMarkdownResponse } from '@util/llms'

export const GET: APIRoute = () => landingMarkdownResponse('harness-sdk')
