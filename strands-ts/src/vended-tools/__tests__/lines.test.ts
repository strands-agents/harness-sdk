import { describe, it, expect } from 'vitest'
import { splitLines } from '../lines.js'

describe('splitLines', () => {
  it.each([
    ['', []],
    ['a', ['a']],
    ['a\nb', ['a', 'b']],
    ['a\nb\n', ['a', 'b']],
    ['a\n\n', ['a', '']],
    ['\n', ['']],
    ['\n\n', ['', '']],
    ['a\r\nb\r\n', ['a\r', 'b\r']],
  ])('splits %j into %j', (content, expected) => {
    expect(splitLines(content)).toStrictEqual(expected)
  })
})
