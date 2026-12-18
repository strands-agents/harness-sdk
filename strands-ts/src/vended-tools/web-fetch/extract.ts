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

const DROPPED_SET = new Set(DROPPED_ELEMENTS)

// Elements whose content starts on a new line in markdown output.
const BLOCK_ELEMENTS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'br',
  'caption',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'li',
  'main',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
])

// A block marker at the start of a line: what turndown escapes at the start of text, "1)", and "~" or "~~" ending its
// line. It is escaped whether a space or the end of the line follows. Whitespace before it is stripped or indentation.
const BLOCK_MARKER = /^([^\S\n]*)(?=[-=>]|~~~|~{1,2}\s*$|(?:\+|#{1,6}|[0-9]+[.)])(?: |\s*$))([0-9]*)/gm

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

async function loadTurndown(): Promise<typeof TurndownService> {
  try {
    return (await import('turndown')).default
  } catch (cause) {
    throw new Error("web_fetch requires the 'turndown' package. Install it with: npm install turndown", { cause })
  }
}

async function _createConverter(): Promise<(html: string) => string> {
  const Turndown = await loadTurndown()
  // The first title of the page being converted.
  let firstTitle = ''
  // Whether non-empty output already precedes the next text on its line.
  let inLine = false
  // Nesting depth inside elements whose entire subtree is dropped.
  let droppedDepth = 0

  const td = new Turndown({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*',
    strongDelimiter: '**',
    linkStyle: 'inlined',
  })

  // Escape block markers at line start, including markers at the end of a text node, after Unicode whitespace or
  // dropped elements, and "1) " ordered-list markers, without escaping mid-line text such as "#" permalinks.
  const escape = td.escape.bind(td)
  td.escape = (text: string): string => {
    if (droppedDepth > 0) return ''
    const normalized = !inLine ? text.replace(/^ +/, '') : text
    const escaped = escape(normalized).replace(BLOCK_MARKER, (match, _ws, _num, offset: number) =>
      inLine && offset === 0 ? match : `${match}\\`
    )
    const lastLine = escaped.slice(escaped.lastIndexOf('\n') + 1)
    if (lastLine.trim() || lastLine !== escaped) {
      inLine = Boolean(lastLine.trim())
    }
    return escaped
  }

  // Handle all <pre> blocks (with or without a <code> child) as fenced code blocks, sizing the fence past any
  // backtick run on any line (including indented runs) so inner backticks cannot close the fence early.
  td.addRule('fencedCodeBlock', {
    filter: 'pre',
    replacement: (_content, node) => {
      const element = node as HTMLElement
      const firstChild = element.firstChild
      const className =
        firstChild && firstChild.nodeType === 1 && firstChild.nodeName === 'CODE'
          ? ((firstChild as HTMLElement).getAttribute('class') ?? '')
          : ''
      const language = (/language-(\S+)/.exec(className) ?? [null, ''])[1] ?? ''
      const code = (element.textContent ?? '').replace(/\r\n?/g, '\n')
      let fenceSize = 3
      for (const match of code.matchAll(/`{3,}/g)) {
        if (match[0].length >= fenceSize) {
          fenceSize = match[0].length + 1
        }
      }
      const fence = '`'.repeat(fenceSize)
      inLine = false
      return `\n\n${fence}${language}\n${code.replace(/\n$/, '')}\n${fence}\n\n`
    },
  })

  // Without this rule turndown writes the title as bare text.
  td.addRule('title', {
    filter: 'title',
    replacement: (_content, node) => {
      const element = node as HTMLElement
      // turndown converts the content of a dropped element before it drops the element.
      if (droppedDepth > 0 || element.closest(DROPPED_ELEMENTS.join(','))) return ''
      // The title is one line of plain text. "*" and "_" are escaped as they are in body text.
      const text = _escapeText(element.textContent ?? '')
        .replace(/[*_]/g, '\\$&')
        .trim()
      if (!text) return ''
      // A later title, as in a feed, is a heading where it stands.
      if (firstTitle) {
        inLine = false
        return `\n\n# ${text}\n\n`
      }
      firstTitle = text
      // A code block reads textContent, so the moved title must not stay in it.
      element.textContent = ''
      return ''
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
      let result: string
      if (!src) {
        result = bareAlt
      } else {
        const scheme = _urlScheme(src)
        if (scheme === 'javascript' || scheme === 'vbscript') result = ''
        else if (scheme === 'data') result = bareAlt
        else result = `![${alt}](${_escapeUrl(src)})`
      }
      if (result.trim()) inLine = true
      return result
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

  // Track dropped subtrees so their discarded text cannot advance `inLine`.
  td.addRule('droppedElements', {
    filter: (node) => {
      if (DROPPED_SET.has(node.nodeName.toLowerCase())) {
        droppedDepth++
        return true
      }
      return false
    },
    replacement: () => {
      droppedDepth--
      return ''
    },
  })

  // Observe elements in pre-order (before turndown processes their children) to track line starts.
  td.addRule('trackLineStart', {
    filter: (node) => {
      if (droppedDepth === 0) {
        const tag = node.nodeName.toLowerCase()
        if (BLOCK_ELEMENTS.has(tag)) {
          inLine = false
        } else {
          let prev = node.previousSibling
          while (
            prev &&
            ((prev.nodeType === 3 && !(prev.nodeValue ?? '').trim()) ||
              (prev.nodeType === 1 && DROPPED_SET.has(prev.nodeName.toLowerCase())))
          ) {
            prev = prev.previousSibling
          }
          if (prev && prev.nodeType === 1 && BLOCK_ELEMENTS.has(prev.nodeName.toLowerCase())) {
            inLine = false
          }
          if (tag === 'code' && (node.textContent ?? '').trim()) {
            inLine = true
          }
        }
      }
      return false
    },
    replacement: (content) => content,
  })

  return (html) => {
    firstTitle = ''
    inLine = false
    droppedDepth = 0
    const body = td.turndown(html).trim()
    return firstTitle ? `# ${firstTitle}\n\n${body}`.trim() : body
  }
}

// Cache the converter so rules are registered once across all calls.
let _converterPromise: Promise<(html: string) => string> | null = null

/**
 * Convert HTML to markdown suitable for a model to read.
 *
 * The page title, if present, starts the output as a top-level ATX heading so
 * the model sees it as part of the document. Returns the original HTML string
 * if conversion fails.
 *
 * @param html - Raw HTML string to convert.
 * @returns The converted markdown string, or the original HTML if conversion failed.
 */
export async function htmlToMarkdown(html: string): Promise<string> {
  _converterPromise ??= _createConverter()
  const convert = await _converterPromise
  try {
    const markdown = convert(html)
    return markdown ? markdown + '\n' : ''
  } catch (error) {
    logger.warn(`error=<${error}> | html_to_markdown failed, returning raw html`)
    return html
  }
}
