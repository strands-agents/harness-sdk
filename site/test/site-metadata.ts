/** PR previews retain their deployment URL in share metadata and publish the production URL as canonical. */
export function expectedCanonical(route: string, deploymentUrl: string): string {
  return /^\/pr-cms-\d+\/?$/.test(process.env.ASTRO_BASE_PATH ?? '')
    ? `https://strandsagents.com${route}`
    : deploymentUrl
}
