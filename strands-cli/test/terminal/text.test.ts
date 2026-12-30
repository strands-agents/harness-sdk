import { describe, expect, it } from 'vitest'

import { sanitizeTerminalText, wrapWords } from '../../src/terminal/text.js'

describe('wrapWords', () => {
  it.each([
    ['BreakAtTheLastSpaceThatFits', 'issued refund without checking', 14, ['issued refund', 'without', 'checking']],
    ['SplitAWordThatIsWiderThanTheWidth', 'abcdefghij xy', 4, ['abcd', 'efgh', 'ij', 'xy']],
    ['KeepLineBreaksAndIndentation', 'def f():\n    return 1\n', 20, ['def f():', '    return 1', '']],
    ['MeasureWideCharactersByCells', '你好 世界', 4, ['你好', '世界']],
    ['ExpandTabsAndDropCarriageReturns', 'a\tb\r\nc', 20, ['a    b', 'c']],
    ['KeepOneCharacterPerRowWhenTheWidthIsZero', 'ab', 0, ['a', 'b']],
  ])('should%s', (_case, text, width, rows) => {
    expect(wrapWords(text, width)).toEqual(rows)
  })
})

describe('sanitizeTerminalText', () => {
  it('removes each control character on its own except tab and newline', () => {
    const removed = Array.from({ length: 0xa1 }, (_, code) => String.fromCharCode(code)).filter(
      (character) => sanitizeTerminalText(`a${character}`) === 'a'
    )
    const controls = [...Array(0x20).keys(), ...Array.from({ length: 0x21 }, (_, index) => 0x7f + index)]
    expect(removed).toEqual(
      controls.filter((code) => code !== 9 && code !== 10).map((code) => String.fromCharCode(code))
    )
  })
})
