import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AstroIntegration } from 'astro'
import fg from 'fast-glob'
import { parse } from 'node-html-parser'
import { PRODUCTION_ORIGIN } from '../config/deployment'

function escapeAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
}

function productionCanonical(
  href: string | undefined,
  refresh: string | undefined,
  file: string,
  base: string,
  site: string
): string {
  const fileRoute = file.replace(/(^|\/)index\.html$/, '$1')
  const prefix = base.replace(/\/$/, '')
  const previewPage = new URL(`${prefix}/${fileRoute}`, site)
  // rustdoc emits redirects with an immediate meta refresh and no canonical link.
  const refreshUrl = refresh?.match(/^\s*0\s*;\s*url\s*=\s*(.+?)\s*$/i)?.[1]
  const destination = refreshUrl?.replace(/^(["'])(.*)\1$/s, '$2')
  const target = new URL(href ?? destination ?? previewPage.href, previewPage)
  if (target.origin !== previewPage.origin && target.origin !== PRODUCTION_ORIGIN) return href ?? target.href

  const production = new URL(PRODUCTION_ORIGIN)
  const hasPreviewPrefix = target.pathname === prefix || target.pathname.startsWith(`${prefix}/`)
  production.pathname = hasPreviewPrefix ? target.pathname.slice(prefix.length) : target.pathname
  production.search = target.search
  production.hash = target.hash
  return production.href
}

function previewRobots(content: string | undefined): string | undefined {
  const directives = (content ?? '').split(',').map((value) => value.trim().toLowerCase())
  if (directives.some((value) => value === 'noindex' || value === 'none')) return undefined
  return ['noindex', ...directives.filter((value) => value && value !== 'index' && value !== 'all')].join(', ')
}

/** Update only the indexing tags, keeping redirect scripts, preview links and page content intact. */
export function previewPageHtml(html: string, file: string, base: string, site: string): string {
  const doc = parse(html)
  const head = doc.querySelector('head')
  // Astro's external redirects omit the optional head tags and start the body explicitly.
  const end = head ? html.lastIndexOf('</', head.range[1] - 1) : (doc.querySelector('body')?.range[0] ?? html.length)
  const metadata = head ?? parse(html.slice(0, end))
  const edits: { range: readonly [number, number]; text: string }[] = []
  const missing = [end, end] as const

  const canonical = metadata.querySelector('link[rel="canonical"]')
  const href = canonical?.getAttribute('href')
  const refresh = metadata.querySelector('meta[http-equiv="refresh"]')?.getAttribute('content')
  const target = productionCanonical(href, refresh, file, base, site)
  if (target !== href) {
    edits.push({
      range: canonical?.range ?? missing,
      text: `<link rel="canonical" href="${escapeAttribute(target)}">`,
    })
  }

  const robots = metadata.querySelector('meta[name="robots"]')
  const content = previewRobots(robots?.getAttribute('content'))
  if (content) {
    edits.push({
      range: robots?.range ?? missing,
      text: `<meta name="robots" content="${escapeAttribute(content)}">`,
    })
  }

  // Apply from the end so each range still refers to the original bytes.
  for (const edit of edits.sort((a, b) => b.range[0] - a.range[0])) {
    const [start, stop] = edit.range
    html = html.slice(0, start) + edit.text + html.slice(stop)
  }
  return html
}

export default function previewIndexing(base: string, site: string): AstroIntegration {
  return {
    name: 'preview-indexing',
    hooks: {
      'astro:build:done': async ({ dir, logger }) => {
        const outputDir = fileURLToPath(dir)
        const files = await fg('**/*.html', { cwd: outputDir })
        for (const file of files) {
          const output = path.join(outputDir, file)
          const html = await fs.readFile(output, 'utf8')
          const updated = previewPageHtml(html, file, base, site)
          if (updated !== html) await fs.writeFile(output, updated)
        }
        logger.info(`set preview indexing metadata for ${files.length} HTML pages`)
      },
    },
  }
}
