import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AstroIntegration } from 'astro'
import legacyRoutes from '../config/legacy-routes.json'

const DECIDER_LABS_PREFIX = '/docs/labs/strands-decider/'

/** Redirect sources with a previously published index.md export. The section root never had one. */
export const LEGACY_MARKDOWN_ROUTES = legacyRoutes
  .filter((route) => route.startsWith(DECIDER_LABS_PREFIX) && route !== DECIDER_LABS_PREFIX)
  .map((route) => route.replace(/\/$/, ''))

function stripBase(urlPath: string, base: string): string {
  const normalizedBase = `/${base.replace(/^\/+|\/+$/g, '')}`
  if (normalizedBase === '/') return urlPath
  if (urlPath === normalizedBase || urlPath === `${normalizedBase}/`) return '/'
  if (!urlPath.startsWith(`${normalizedBase}/`)) {
    throw new Error(`[legacy-redirect-pages] target "${urlPath}" is outside base "${normalizedBase}/"`)
  }
  return urlPath.slice(normalizedBase.length)
}

function outputFile(outputDir: string, urlPath: string, base = '/'): string {
  const routePath = stripBase(urlPath, base).replace(/^\/+|\/+$/g, '')
  if (!routePath) return path.join(outputDir, 'index.html')
  if (routePath.endsWith('.html')) return path.join(outputDir, routePath)
  return path.join(outputDir, routePath, 'index.html')
}

function escapeAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
}

function injectRedirect(html: string, target: string): string {
  const head = html.match(/<head(?:\s[^>]*)?>/i)?.[0]
  if (!head) {
    throw new Error('[legacy-redirect-pages] destination page has no <head> element')
  }

  const scriptTarget = JSON.stringify(target).replaceAll('<', '\\u003c')
  const redirectHead = [
    `<base href="${escapeAttribute(target)}">`,
    `<meta http-equiv="refresh" content="0;url=${escapeAttribute(target)}">`,
    '<script>',
    `const target = new URL(${scriptTarget}, window.location.origin);`,
    'target.search = window.location.search;',
    'target.hash = window.location.hash;',
    'window.location.replace(target.href);',
    '</script>',
  ].join('')

  return html.replace(head, `${head}${redirectHead}`)
}

async function writeLegacyMarkdownPage(outputDir: string, source: string, target: string, base: string): Promise<void> {
  const sourceFile = path.join(outputDir, source, 'index.md')
  await fs.mkdir(path.dirname(sourceFile), { recursive: true })

  if (target.startsWith('/')) {
    const targetFile = path.join(outputDir, stripBase(target, base), 'index.md')
    await fs.copyFile(targetFile, sourceFile, constants.COPYFILE_EXCL)
    return
  }

  await fs.writeFile(sourceFile, `This page has moved to <${target}>.\n`, { flag: 'wx' })
}

/**
 * Replace Astro's internal redirect stubs with the destination page HTML.
 *
 * Browsers still redirect immediately, while clients that ignore JavaScript
 * and meta refresh receive the same rendered guide content at the legacy URL.
 * The base element keeps relative links anchored to the destination route.
 * Destination files are located assuming `build.format: 'directory'`.
 * Published Markdown aliases serve the destination Markdown or link to the external page.
 */
export async function writeLegacyRedirectPages(
  outputDir: string,
  redirects: Record<string, string>,
  base = '/',
  markdownRoutes: string[] = []
): Promise<number> {
  const internalRedirects = Object.entries(redirects).filter(([, target]) => target.startsWith('/'))

  await Promise.all(
    internalRedirects.map(async ([source, target]) => {
      const targetFile = outputFile(outputDir, target, base)
      const sourceFile = outputFile(outputDir, source)
      const html = await fs.readFile(targetFile, 'utf-8').catch((error: unknown) => {
        throw new Error(`legacy redirect ${source} -> ${target}: cannot read ${targetFile}`, { cause: error })
      })

      await fs.mkdir(path.dirname(sourceFile), { recursive: true })
      await fs.writeFile(sourceFile, injectRedirect(html, target))
    })
  )

  await Promise.all(
    markdownRoutes.map((source) => {
      const target = redirects[source]
      if (!target) throw new Error(`[legacy-redirect-pages] Markdown source "${source}" has no redirect`)
      return writeLegacyMarkdownPage(outputDir, source, target, base)
    })
  )

  return internalRedirects.length
}

export default function legacyRedirectPages(redirects: Record<string, string>, base = '/'): AstroIntegration {
  return {
    name: 'legacy-redirect-pages',
    hooks: {
      'astro:build:done': async ({ dir, logger }) => {
        const count = await writeLegacyRedirectPages(fileURLToPath(dir), redirects, base, LEGACY_MARKDOWN_ROUTES)
        logger.info(`wrote readable content for ${count} internal legacy routes`)
      },
    },
  }
}
