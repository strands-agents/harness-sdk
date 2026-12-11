/**
 * Remark plugin for mkdocs-style code snippets.
 *
 * Replaces snippet references in code blocks with actual file content:
 *   --8<-- "path/to/file.ts:section_name"
 *
 * Source files use markers to define sections:
 *   // --8<-- [start:section_name]
 *   ...code...
 *   // --8<-- [end:section_name]
 *
 * See SITE-ARCHITECTURE.md for usage details.
 */

import { visit } from 'unist-util-visit'
import fs from 'node:fs'
import path from 'node:path'
import { extractSection } from '../util/code-snippet'
import type { Root, Code } from 'mdast'
import type { VFile } from 'vfile'

interface RemarkMkdocsSnippetsOptions {
  baseDir?: string
}

const SNIPPET_PATTERN = /^-+8<-+\s*"([^"]+)"$/

export default function remarkMkdocsSnippets(options: RemarkMkdocsSnippetsOptions = {}) {
  const baseDir = options.baseDir || path.resolve(process.cwd(), 'src/content/docs')

  return (tree: Root, file: VFile) => {
    visit(tree, 'code', (node: Code) => {
      if (!node.value) return

      const lines = node.value.trim().split('\n')
      const processedLines: string[] = []
      let hasSnippets = false

      for (const line of lines) {
        const match = line.trim().match(SNIPPET_PATTERN)

        if (!match) {
          processedLines.push(line)
          continue
        }

        hasSnippets = true
        const reference = match[1]!

        // Parse "path:section" or just "path" (handle Windows paths with drive letters)
        const colonIndex = reference.lastIndexOf(':')
        const hasSection = colonIndex > 0 && reference[colonIndex - 1] !== '\\'
        const filePath = hasSection ? reference.slice(0, colonIndex) : reference
        const sectionName = hasSection ? reference.slice(colonIndex + 1) : null

        const resolvedPath = path.resolve(baseDir, filePath)

        try {
          const fileContent = fs.readFileSync(resolvedPath, 'utf-8')

          if (sectionName) {
            const extracted = extractSection(fileContent, sectionName)
            if (extracted === null) {
              console.warn(`[remark-mkdocs-snippets] Section "${sectionName}" not found in ${resolvedPath}`)
              processedLines.push(`// Section "${sectionName}" not found in ${filePath}`)
            } else {
              processedLines.push(extracted)
            }
          } else {
            processedLines.push(fileContent.trim())
          }
        } catch {
          console.warn(`[remark-mkdocs-snippets] Failed to read file: ${resolvedPath}`)
          processedLines.push(`// Failed to load snippet from ${filePath}`)
        }
      }

      if (hasSnippets) {
        node.value = processedLines.join('\n')
      }
    })
  }
}
