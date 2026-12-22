import { describe, expect, it } from 'vitest'
import { sanitizeTerminalLabel, sanitizeTerminalText } from '../terminal-text.js'

describe('sanitizeTerminalText', () => {
  it.each([
    ['plain text', 'shell', 'shell'],
    ['OSC 52 clipboard write', 'a\u001b]52;c;eA==\u0007b', 'a]52;c;eA==b'],
    ['CSI erase line', 'a\u001b[2Kb', 'a[2Kb'],
    ['bracketed paste end marker', 'a\u001b[201~b', 'a[201~b'],
    ['C1 CSI', 'a\u009b2Kb', 'a2Kb'],
    ['C1 OSC with C1 terminator', 'a\u009d52;c;x\u009cb', 'a52;c;xb'],
    ['bare C0, DEL, and C1 controls', 'a\u0000\r\b\u007f\u0085b', 'ab'],
  ])('removes the control characters from %s', (_label, input, expected) => {
    expect(sanitizeTerminalText(input)).toBe(expected)
  })

  it('keeps newlines, tabs, and non-ASCII text', () => {
    expect(sanitizeTerminalText('Approve "é工具"?\n\tInput: {}')).toBe('Approve "é工具"?\n\tInput: {}')
  })

  it('replaces newlines and tabs with spaces in a label', () => {
    expect(sanitizeTerminalLabel('calc\n✓ done\t\u001b[2Kx')).toBe('calc ✓ done [2Kx')
  })
})
