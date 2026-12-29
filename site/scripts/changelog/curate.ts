// Lay hand-written curation over a generated release file. Generated files live
// on the `data/changelog` branch and are rewritten by the sync workflow without
// review; curation (a `highlights:` summary and a markdown body) lives on main
// in src/content/changelog-curated/<sdk>/<file>.md, so it goes through normal
// review. A curated file holds only those two parts:
//
//   ---
//   highlights: |
//     One-paragraph summary shown above the entry list.
//   ---
//
//   Optional markdown body, rendered below the entries.
//
// Pure string functions, so they are unit-testable without the filesystem.

import yaml from 'js-yaml'

export interface ReleaseFileParts {
  /** Frontmatter lines without the `---` fences and without any highlights block. */
  frontmatter: string[]
  highlights: string | null
  body: string
}

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/

/** LF line endings and no byte-order mark, so files edited on Windows parse the same. */
function normalize(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
}

/** Split a generated release file into frontmatter, highlights and body. */
export function parseReleaseFile(text: string, name = 'release file'): ReleaseFileParts {
  const m = normalize(text).match(FRONTMATTER)
  if (!m) throw new Error(`${name}: missing YAML frontmatter`)
  const frontmatter: string[] = []
  // The `highlights` key in any YAML form (block `|`/`>`, quoted or plain),
  // with its indented continuation lines, so none of it stays in the frontmatter.
  const highlightLines: string[] = []
  let inHighlights = false
  for (const line of m[1].split('\n')) {
    if (/^highlights:/.test(line)) {
      inHighlights = true
      highlightLines.push(line)
      continue
    }
    if (inHighlights && (line === '' || /^\s/.test(line))) {
      highlightLines.push(line)
      continue
    }
    inHighlights = false
    frontmatter.push(line)
  }
  // YAML also spells the key quoted, as a complex key or with a space before
  // the colon; the line scan can't strip those, so refuse the file instead.
  const rest = yaml.load(frontmatter.join('\n')) as Record<string, unknown> | null
  if (rest && Object.hasOwn(rest, 'highlights')) {
    throw new Error(`${name}: highlights is written in a form the changelog can't strip; only curated files may set it`)
  }
  return { frontmatter, highlights: readHighlights(highlightLines.join('\n'), name), body: m[2].trim() }
}

function readHighlights(yamlText: string, name: string): string | null {
  if (!yamlText) return null
  let value: unknown
  try {
    value = (yaml.load(yamlText) as { highlights?: unknown } | null)?.highlights
  } catch (e) {
    throw new Error(`${name}: invalid highlights: ${e instanceof Error ? e.message : e}`)
  }
  const text = typeof value === 'string' ? value.trim() : ''
  return text || null
}

/** Read a curated file. Only `highlights` is allowed in its frontmatter. */
export function parseCuratedFile(text: string, name = 'curated file'): { highlights: string | null; body: string } {
  const normalized = normalize(text)
  const m = normalized.match(FRONTMATTER)
  // A file that opens a frontmatter fence but never closes it would otherwise
  // publish its YAML as page text.
  if (!m && normalized.trimStart().startsWith('---')) throw new Error(`${name}: frontmatter is not closed with ---`)
  if (!m) return { highlights: null, body: normalized.trim() }
  let data: Record<string, unknown>
  try {
    data = (yaml.load(m[1]) ?? {}) as Record<string, unknown>
  } catch (e) {
    throw new Error(`${name}: invalid YAML frontmatter: ${e instanceof Error ? e.message : e}`)
  }
  if (typeof data !== 'object' || Array.isArray(data)) throw new Error(`${name}: frontmatter must be a mapping`)
  const unknown = Object.keys(data).filter((k) => k !== 'highlights')
  if (unknown.length) {
    throw new Error(
      `${name}: only "highlights" can be curated; ${unknown.join(', ')} come from the generated release file`
    )
  }
  if (data.highlights != null && typeof data.highlights !== 'string') {
    throw new Error(`${name}: highlights must be a string`)
  }
  const highlights = typeof data.highlights === 'string' ? data.highlights.trim() : ''
  return { highlights: highlights || null, body: m[2].trim() }
}

/** Render parts back into a release file, placing highlights where renderMarkdown does. */
export function renderReleaseFile(parts: ReleaseFileParts): string {
  const lines = [...parts.frontmatter]
  if (parts.highlights) {
    // Same indentation as renderMarkdown, blank lines included.
    const block = ['highlights: |', ...parts.highlights.split('\n').map((l) => `  ${l}`)]
    const at = lines.findIndex((l) => /^(entries|newContributors):/.test(l))
    lines.splice(at < 0 ? lines.length : at, 0, ...block)
  }
  const body = parts.body.replace(/\s+$/, '')
  return ['---', ...lines, '---'].join('\n') + '\n' + (body ? '\n' + body + '\n' : '')
}

/**
 * Build the release file the site reads: the generated frontmatter, with
 * highlights and body taken only from the curated file (or none). Those two
 * parts are rendered as HTML, so they come only from reviewed files on main,
 * never from the unreviewed data branch.
 */
export function applyCuration(generated: string, curated: string | null, name = 'release file'): string {
  const parts = parseReleaseFile(generated, name)
  const c = curated === null ? { highlights: null, body: '' } : parseCuratedFile(curated, name)
  return renderReleaseFile({ frontmatter: parts.frontmatter, highlights: c.highlights, body: c.body })
}
