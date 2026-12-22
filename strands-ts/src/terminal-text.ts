type ScanState = 'text' | 'escape' | 'csi' | 'string' | 'stringEscape'

const BEL = '\u0007'
const ESC = '\u001b'
const C1_CSI = 0x9b
const C1_STRING_TERMINATOR = 0x9c
const C1_STRING_OPENERS = new Set([0x90, 0x9d, 0x9e, 0x9f])
const STRING_INTRODUCERS = new Set([']', 'P', '^', '_'])

/**
 * Removes terminal control sequences and control characters from text before it is written to a terminal.
 *
 * Drops `ESC` together with the CSI sequence or OSC/DCS/PM/APC string it opens, the C1 equivalents, and any
 * other C0/C1 control character. Newlines and tabs are kept.
 *
 * @param text - Text that may come from an untrusted source such as a model provider or MCP server
 * @returns The text with every terminal control sequence removed
 * @internal
 */
export function sanitizeTerminalText(text: string): string {
  let state: ScanState = 'text'
  let result = ''

  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    switch (state) {
      case 'csi':
        if (code >= 0x40 && code <= 0x7e) state = 'text'
        continue
      case 'string':
        if (character === BEL || code === C1_STRING_TERMINATOR) state = 'text'
        else if (character === ESC) state = 'stringEscape'
        continue
      case 'stringEscape':
        state = character === '\\' || code === C1_STRING_TERMINATOR ? 'text' : 'string'
        continue
      case 'escape':
        state = character === '[' ? 'csi' : STRING_INTRODUCERS.has(character) ? 'string' : 'text'
        continue
      case 'text':
        break
    }
    if (character === ESC) state = 'escape'
    else if (code === C1_CSI) state = 'csi'
    else if (C1_STRING_OPENERS.has(code)) state = 'string'
    else if (character === '\n' || character === '\t' || (code >= 0x20 && (code < 0x7f || code > 0x9f))) {
      result += character
    }
  }
  return result
}

/**
 * Sanitizes text for a single-line label such as a tool name, so it cannot add lines to terminal output.
 *
 * @param text - Text that may come from an untrusted source such as a model provider or MCP server
 * @returns The sanitized text with newlines and tabs replaced by spaces
 * @internal
 */
export function sanitizeTerminalLabel(text: string): string {
  return sanitizeTerminalText(text).replace(/[\n\t]/g, ' ')
}
