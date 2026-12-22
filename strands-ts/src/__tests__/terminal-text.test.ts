import { describe, expect, it } from 'vitest'
import { sanitizeTerminalLabel, sanitizeTerminalText } from '../terminal-text.js'

describe('sanitizeTerminalText', () => {
  it.each([
    ['plain text', 'shell', 'shell'],
    ['OSC 52 clipboard write ended by BEL', 'a\u001b]52;c;Y3VybA==\u0007b', 'ab'],
    ['OSC string ended by ESC backslash', 'a\u001b]0;title\u001b\\b', 'ab'],
    ['CSI erase line and cursor move', 'a\u001b[2K\u001b[1Gb', 'ab'],
    ['bracketed paste end marker', 'a\u001b[201~b', 'ab'],
    ['C1 CSI', 'a\u009b2Kb', 'ab'],
    ['C1 OSC ended by C1 string terminator', 'a\u009d52;c;x\u009cb', 'ab'],
    ['bare C0 and C1 controls', 'a\u0000\u0007\r\u007f\u0085b', 'ab'],
    ['unterminated OSC drops the rest', 'a\u001b]52;c;Y3VybA==', 'a'],
  ])('removes %s', (_label, input, expected) => {
    expect(sanitizeTerminalText(input)).toBe(expected)
  })

  it('keeps newlines, tabs, and non-ASCII text', () => {
    expect(sanitizeTerminalText('Approve "é工具"?\n\tInput: {}')).toBe('Approve "é工具"?\n\tInput: {}')
  })

  it('replaces newlines and tabs with spaces in a label', () => {
    expect(sanitizeTerminalLabel('calc\n✓ done\t\u001b[2Kx')).toBe('calc ✓ done x')
  })
})
