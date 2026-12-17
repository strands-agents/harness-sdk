import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'

interface RustApiLink {
  anchor: string
  path: string
  sourceFile: string
  sourceLine: number
}

const RUST_API_LINK_PATTERN = /@api\/rust\/([A-Za-z0-9_./-]+)(?:#([A-Za-z0-9_.:%-]+))?/g

function documentationFiles(directory: string): string[] {
  const files: string[] = []

  for (const entry of readdirSync(directory)) {
    const path = resolve(directory, entry)
    // External docs are symlinks into .build, which exist only after the prebuild step fetches them.
    if (!existsSync(path)) continue
    const stat = statSync(path)

    if (stat.isDirectory()) {
      files.push(...documentationFiles(path))
    } else if (entry.endsWith('.md') || entry.endsWith('.mdx')) {
      files.push(path)
    }
  }

  return files
}

function rustApiLinks(documentationDirectory: string): RustApiLink[] {
  const links: RustApiLink[] = []

  for (const sourceFile of documentationFiles(documentationDirectory)) {
    const source = readFileSync(sourceFile, 'utf8')

    for (const match of source.matchAll(RUST_API_LINK_PATTERN)) {
      const path = match[1]
      if (!path) continue

      links.push({
        anchor: match[2] ?? '',
        path,
        sourceFile,
        sourceLine: source.slice(0, match.index).split('\n').length,
      })
    }
  }

  return links
}

export function invalidRustApiLinks(documentationDirectory: string, rustdocDirectory: string): string[] {
  const outputRoot = resolve(rustdocDirectory)
  const htmlCache = new Map<string, string>()
  const errors: string[] = []

  for (const link of rustApiLinks(documentationDirectory)) {
    const target = resolve(outputRoot, link.path)
    const source = `${relative(documentationDirectory, link.sourceFile)}:${link.sourceLine}`

    if (!target.startsWith(`${outputRoot}${sep}`) || !existsSync(target) || !statSync(target).isFile()) {
      errors.push(`${source}: missing Rust API page ${link.path}`)
      continue
    }

    if (!link.anchor) continue
    if (!link.path.endsWith('.html')) {
      errors.push(`${source}: Rust API anchor requires an HTML page ${link.path}`)
      continue
    }

    let html = htmlCache.get(target)
    if (html === undefined) {
      html = readFileSync(target, 'utf8')
      htmlCache.set(target, html)
    }

    let anchor: string
    try {
      anchor = decodeURIComponent(link.anchor)
    } catch {
      errors.push(`${source}: invalid anchor encoding #${link.anchor} in ${link.path}`)
      continue
    }
    if (!html.includes(`id="${anchor}"`) && !html.includes(`name="${anchor}"`)) {
      errors.push(`${source}: missing #${link.anchor} in ${link.path}`)
    }
  }

  return errors
}
