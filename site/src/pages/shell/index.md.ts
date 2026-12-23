import page from '../../config/product-landings/shell'
import { productLandingMarkdownResponse } from '../../config/product-landing'
import type { APIRoute } from 'astro'

export const GET: APIRoute = () => productLandingMarkdownResponse(page)
