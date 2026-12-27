import page from '../../config/product-landings/evals'
import { productLandingMarkdownResponse } from '../../config/product-landing'
import type { APIRoute } from 'astro'

export const GET: APIRoute = () => productLandingMarkdownResponse(page)
