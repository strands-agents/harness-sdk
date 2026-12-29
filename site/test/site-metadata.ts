import { isPrPreviewBase, PRODUCTION_ORIGIN } from '../src/config/deployment'

/** PR previews retain their deployment URL in share metadata and publish the production URL as canonical. */
export function expectedCanonical(route: string, deploymentUrl: string): string {
  return isPrPreviewBase(process.env.ASTRO_BASE_PATH ?? '') ? `${PRODUCTION_ORIGIN}${route}` : deploymentUrl
}
