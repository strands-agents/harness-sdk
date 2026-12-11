// Parse YAML frontmatter from a release-file-shaped markdown string.
//
// Shared by `validate.ts` (CI schema check) and `sitemap-lastmod.ts` (sitemap
// date lookup) so one reader is the source of truth for what a release file's
// frontmatter looks like and how to extract it. Accepts both `\n` and `\r\n`
// line endings so an admin editing a highlight on Windows doesn't trip the
// extractor silently.

import yaml from 'js-yaml'

export class FrontmatterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FrontmatterError'
  }
}

/**
 * Read the frontmatter YAML block from a release-file string. Returns the
 * parsed object; throws `FrontmatterError` if the string has no opening fence
 * or no terminating fence. YAML parse errors propagate from js-yaml.
 */
export function extractFrontmatter(content: string): unknown {
  // Peel BOM and CRLF so the fence check doesn't depend on platform-local
  // line-ending conventions. Normalizing up front is cheaper than threading
  // CRLF-aware regexes through every branch.
  let body = content
  if (body.charCodeAt(0) === 0xfeff) body = body.slice(1)
  body = body.replace(/\r\n/g, '\n')
  if (!body.startsWith('---\n')) throw new FrontmatterError('no frontmatter fence')
  const end = body.indexOf('\n---', 4)
  if (end < 0) throw new FrontmatterError('unterminated frontmatter')
  return yaml.load(body.slice(4, end))
}
