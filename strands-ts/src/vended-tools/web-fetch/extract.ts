/**
 * HTML → markdown extraction for the web fetch tool.
 *
 * Delegates HTML-to-markdown conversion to turndown with ATX headings and
 * fenced code blocks. Non-content elements (scripts, styles, media, forms,
 * etc.) are dropped entirely. `data:` URI images are replaced with their alt
 * text (or nothing) to avoid enormous blobs in the output. Images with a
 * `javascript:` or `vbscript:` source are dropped, and links with a
 * `javascript:`, `vbscript:`, or `data:` href are reduced to their text.
 * Body text, the page title, image alt text, and link titles and URLs are
 * escaped so they cannot change the structure of the output.
 *
 * Requires `turndown` as an optional peer dependency.
 */

import type TurndownService from 'turndown'

import { logger } from '../../logging/logger.js'

// Elements whose entire subtree is discarded.
const DROPPED_ELEMENTS = [
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'canvas',
  'iframe',
  'object',
  'embed',
  'video',
  'audio',
  'form',
  'input',
  'button',
  'select',
  'textarea',
  'nav',
]

// Read the scheme after stripping leading whitespace and invisible characters, and tab/CR/LF anywhere as browsers do.
// The rest of the URL is not parsed: a malformed host must not hide the scheme.
function _urlScheme(url: string): string {
  const stripped = url.replace(/^[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}]+/u, '').replace(/[\t\n\r]/g, '')
  return /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(stripped)?.[1]?.toLowerCase() ?? ''
}

// Strip what URL parsers strip from both ends of a URL. trim() differs from Python's strip().
function _trimC0ControlOrSpace(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && value.charCodeAt(start) <= 0x20) start++
  while (end > start && value.charCodeAt(end - 1) <= 0x20) end--
  return value.slice(start, end)
}

// Collapse whitespace and control characters, and escape markdown and HTML syntax, so the text is plain text.
// A "(" can only open a link destination after a "]", so it is escaped only there.
function _escapeText(text: string): string {
  return text
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .replace(/[\\[\]`~]/g, '\\$&')
    .replace(/(\\\] ?)\(/g, '$1\\(')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

// Image alt text can directly follow a "![" or a "]": a "^" or "(" at its start is escaped too.
function _escapeAltText(text: string): string {
  return _escapeText(text).replace(/^(?=\^)|^ ?(?=\()/, '$&\\')
}

// Drop tabs and newlines as URL parsers do, and percent-encode what a markdown parser could read as syntax.
function _escapeUrl(url: string): string {
  let stripped = url.replace(/[\t\n\r]/g, '')
  // URL parsers read "\" as "/" before the query of a relative URL and of an http(s), ftp, ws(s) or file URL.
  if (/^(?:(?:https?|ftp|wss?|file):|(?![a-z][a-z0-9+.-]*:))/i.test(stripped)) {
    stripped = stripped.replace(/^[^?#]*/, (path) => path.replace(/\\/g, '/'))
  }
  return stripped
    .replace(/[\s\p{Cc}<>\\"`]/gu, (char) => encodeURIComponent(char))
    .replace(/[()']/g, (char) => `%${char.charCodeAt(0).toString(16)}`)
}

// A block marker at the start of a line: "-", "=", ">", "~~~", "~"/"~~" at end of text,
// or "+", "#", "1.", "1)" followed by a space or end of line/node.
const BLOCK_MARKER = /^([^\S\n]*)(?=[-=>]|~~~|~{1,2}\s*$|(?:\+|#{1,6}|[0-9]+[.)])(?: |\s*$))([0-9]*)/gm

// Active per-call sentinel inserted by td.escape() before potential block-start markers
// and resolved in htmlToMarkdown() once line positions are known.
let _blockMarkerSentinel = ''

async function loadTurndown(): Promise<typeof TurndownService> {
  try {
    return (await import('turndown')).default
  } catch (cause) {
    throw new Error("web_fetch requires the 'turndown' package. Install it with: npm install turndown", { cause })
  }
}

async function _createTurndownService(): Promise<TurndownService> {
  const Turndown = await loadTurndown()

  const td = new Turndown({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*',
    strongDelimiter: '**',
    linkStyle: 'inlined',
  })

  // Cast needed because svg/noscript/template are absent from HTMLElementTagNameMap.
  td.remove(DROPPED_ELEMENTS as unknown as import('turndown').Filter)

  // Mark any remaining block-start markers (split across inline elements, preceded by spaces
  // after dropped elements or Unicode spaces, "1) ", or later lines) so htmlToMarkdown can
  // escape them only when they actually land at the start of a markdown line.
  const escape = td.escape.bind(td)
  td.escape = (text: string): string => {
    const escaped = escape(text)
    if (!_blockMarkerSentinel) return escaped
    return escaped.replace(BLOCK_MARKER, `$1$2${_blockMarkerSentinel}`)
  }

  // Fence any <pre> (with or without <code>) and choose a fence longer than any run of
  // fence characters anywhere in the code, including indented lines.
  td.addRule('fencedCodeBlock', {
    filter: (node, options) => options.codeBlockStyle === 'fenced' && node.nodeName === 'PRE',
    replacement: (_content, node, options) => {
      const codeNode = node.firstChild && node.firstChild.nodeName === 'CODE' ? (node.firstChild as HTMLElement) : null
      const className = codeNode?.getAttribute('class') ?? ''
      const language = /language-(\S+)/.exec(className)?.[1] ?? ''
      const code = (codeNode?.textContent ?? node.textContent ?? '').replace(/\r\n?/g, '\n')
      const fenceChar = options.fence?.charAt(0) || '`'
      const runs = code.match(new RegExp(`${fenceChar}{3,}`, 'g'))
      const fenceSize = runs ? Math.max(...runs.map((r) => r.length)) + 1 : 3
      const fence = fenceChar.repeat(fenceSize)
      return `\n\n${fence}${language}\n${code.replace(/\n$/, '')}\n${fence}\n\n`
    },
  })

  // Render the <title> as a top-level heading so it appears in the document
  // body rather than being silently dropped (turndown ignores <head> elements).
  td.addRule('title', {
    filter: 'title',
    replacement: (_content, node) => {
      // The title is one line of plain text. "*" and "_" are escaped as they are in body text.
      const text = _escapeText((node as HTMLElement).textContent ?? '')
        .replace(/[*_]/g, '\\$&')
        .trim()
      return text ? `\n\n# ${text}\n\n` : ''
    },
  })

  // Replace data: URI images with alt text only (they can be enormous blobs).
  // Strip javascript: and vbscript: src values entirely.
  td.addRule('safeImage', {
    filter: 'img',
    replacement: (_content, node) => {
      const element = node as HTMLImageElement
      const src = _trimC0ControlOrSpace(element.getAttribute('src') ?? '')
      const alt = _escapeAltText(element.getAttribute('alt') ?? '')
      // Written as bare text, a trailing "!" would turn a link that follows into an image, and a block marker at
      // the start could start a heading, list or quote. "*" and "_" are escaped as they are in body text.
      const bareAlt = alt
        .replace(/!(?= ?$)/, '\\!')
        .replace(/[*_]/g, '\\$&')
        .replace(/^ ?(?=[-=>]|(?:\+|#{1,6}|[0-9]+[.)])(?: |$))[0-9]*/, '$&\\')
      if (!src) return bareAlt
      const scheme = _urlScheme(src)
      if (scheme === 'javascript' || scheme === 'vbscript') return ''
      if (scheme === 'data') return bareAlt
      return `![${alt}](${_escapeUrl(src)})`
    },
  })

  // Render only the link text for javascript:, vbscript:, and data: hrefs, and for a link with no href.
  td.addRule('safeLink', {
    filter: 'a',
    replacement: (content, node) => {
      const element = node as HTMLAnchorElement
      const href = _trimC0ControlOrSpace(element.getAttribute('href') ?? '')
      const scheme = _urlScheme(href)
      if (!href || scheme === 'javascript' || scheme === 'vbscript' || scheme === 'data') return content
      const title = _escapeText(element.getAttribute('title') ?? '').replace(/"/g, '\\"')
      return `[${content}](${_escapeUrl(href)}${title && ` "${title}"`})`
    },
  })

  return td
}

// Cache the configured service so rules are registered once across all calls.
let _turndownServicePromise: Promise<TurndownService> | null = null

/**
 * Convert HTML to markdown suitable for a model to read.
 *
 * The page title, if present, is rendered as a top-level ATX heading so the
 * model sees it as part of the document. Returns the original HTML string if
 * conversion fails.
 *
 * @param html - Raw HTML string to convert.
 * @returns The converted markdown string, or the original HTML if conversion failed.
 */
export async function htmlToMarkdown(html: string): Promise<string> {
  _turndownServicePromise ??= _createTurndownService()
  const td = await _turndownServicePromise
  let sentinel = '\uE000'
  if (typeof html === 'string') {
    while (html.includes(sentinel)) {
      sentinel += '\uE000'
    }
  }
  _blockMarkerSentinel = sentinel
  try {
    const raw = td.turndown(html).trim()
    const lineStartPattern = new RegExp(
      `^((?:[^\\S\\n]*>(?: |(?=\\n|$))|[^\\S\\n]*(?:[-*+] +|\\d+\\. +)|#{1,6} )*[^\\S\\n]*[0-9]*)${sentinel}`,
      'gm',
    )
    const markdown = raw.replace(lineStartPattern, '$1\\').replaceAll(sentinel, '')
    return markdown ? markdown + '\n' : ''
  } catch (error) {
    logger.warn(`error=<${error}> | html_to_markdown failed, returning raw html`)
    return html
  } finally {
    _blockMarkerSentinel = ''
  }
}
