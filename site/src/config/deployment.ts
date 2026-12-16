export const PRODUCTION_ORIGIN = 'https://strandsagents.com'

/** Matches ASTRO_BASE_PATH built from S3_PATH in .github/workflows/docs-deploy-preview.yml. */
export function isPrPreviewBase(base: string): boolean {
  return /^\/pr-cms-\d+\/?$/.test(base)
}
