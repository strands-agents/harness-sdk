const START_MARKER_PATTERN = /--8<--\s*\[start:\s*([^\]]+?)\s*\]/
const END_MARKER_PATTERN = /--8<--\s*\[end:\s*([^\]]+?)\s*\]/

/** Extract a named section from a snippet, removing common indentation. */
export function extractSection(content: string, sectionName: string): string | null {
  const lines = content.split('\n')
  let inSection = false
  const sectionLines: string[] = []

  for (const line of lines) {
    const startMatch = line.match(START_MARKER_PATTERN)
    const endMatch = line.match(END_MARKER_PATTERN)

    if (startMatch && startMatch[1]?.trim() === sectionName.trim()) {
      inSection = true
      continue
    }

    if (endMatch && endMatch[1]?.trim() === sectionName.trim()) {
      break
    }

    if (inSection) {
      sectionLines.push(line)
    }
  }

  if (sectionLines.length === 0) return null

  const nonEmptyLines = sectionLines.filter((line) => line.trim().length > 0)
  if (nonEmptyLines.length === 0) return sectionLines.join('\n')

  const minIndent = Math.min(
    ...nonEmptyLines.map((line) => {
      const match = line.match(/^(\s*)/)
      return match?.[1]?.length ?? 0
    })
  )

  return sectionLines
    .map((line) => line.slice(minIndent))
    .join('\n')
    .trim()
}
