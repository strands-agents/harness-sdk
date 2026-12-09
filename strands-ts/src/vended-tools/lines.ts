/**
 * Line counting shared across sandbox-routed file tools.
 */

/**
 * Split text into lines the way `cat -n` counts them.
 *
 * A trailing newline terminates the last line rather than starting a new one, so `'a\nb\n'` is two lines.
 * Text that does not end with a newline keeps its final partial line. Empty text has no lines.
 *
 * @internal
 * @param content - The text to split.
 * @returns The lines of `content`, without a trailing empty element.
 */
export function splitLines(content: string): string[] {
  if (content === '') return []

  const lines = content.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()

  return lines
}
