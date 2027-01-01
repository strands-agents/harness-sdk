// ASCII only: macOS names screenshots with U+202F before AM/PM, which /\s/ would split.
const WHITESPACE = /[ \t\n\v\f\r]/

// Splits shell-style arguments without invoking a shell. On Windows a backslash only escapes whitespace, quotes,
// and backslashes so unquoted paths keep their separators; elsewhere it escapes any character, as in sh.
export function splitArguments(input: string, platform: NodeJS.Platform = process.platform): string[] {
  const values: string[] = []
  let value = ''
  let started = false
  let quote: "'" | '"' | undefined

  for (let index = 0; index < input.length; index++) {
    const character = input[index]!
    const host = input[index + 2]
    const networkRoot = value === '' && input[index + 1] === '\\' && host !== undefined && !isEscapedCharacter(host)
    if (quote || !WHITESPACE.test(character)) started = true
    if (quote) {
      if (character === quote) {
        quote = undefined
      } else if (character === '\\' && quote === '"' && !networkRoot && isEscapedCharacter(input[index + 1])) {
        value += input[++index]
      } else {
        value += character
      }
      continue
    }
    if (character === "'" || character === '"') {
      quote = character
    } else if (WHITESPACE.test(character)) {
      if (started) {
        values.push(value)
        value = ''
        started = false
      }
    } else if (character === '\\' && !networkRoot && escapesUnquoted(input[index + 1], platform)) {
      value += input[++index]
    } else {
      value += character
    }
  }

  if (quote) {
    throw new Error('Close the quoted value and try again.')
  }
  if (started) {
    values.push(value)
  }
  return values
}

function escapesUnquoted(character: string | undefined, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? isEscapedCharacter(character) : character !== undefined
}

function isEscapedCharacter(character: string | undefined): boolean {
  return character !== undefined && (WHITESPACE.test(character) || `"'\\`.includes(character))
}
