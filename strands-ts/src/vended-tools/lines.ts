/**
 * Line splitting shared across sandbox-routed file tools.
 */

/**
 * Split text into lines the way `cat -n` counts them, so a trailing newline ends the last line.
 *
 * @internal
 * @param content - Text to split.
 * @returns The lines of `content`.
 */
export function splitLines(content: string): string[] {
  const lines = content.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}
