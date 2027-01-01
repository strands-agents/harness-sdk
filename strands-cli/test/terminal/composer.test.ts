import chalk from 'chalk'
import { createElement } from 'react'
import { renderToString, type Key } from '#ink'
import stringWidth from 'string-width'
import { describe, expect, it } from 'vitest'

import { commandAssistance } from '../../src/ui/chat/commands.js'
import {
  emptyEditor,
  fileMarker,
  promptViewport,
  reduceInput,
  reduceInputSequence,
  restorePrompt,
  submitEditor,
  type EditorState,
} from '../../src/terminal/composer.js'
import { PromptEditor } from '../../src/ui/chat/prompt.js'
import { EditableText } from '../../src/ui/text-input.js'
import { sanitizeTerminalText } from '../../src/terminal/text.js'

describe('editable text', () => {
  it('renders pasted tabs without hiding the caret or overflowing narrow fields', () => {
    const render = (value: string, cursor: number, width: number): string =>
      sanitizeTerminalText(
        renderToString(createElement(EditableText, { value, cursor, width, active: true }), { columns: width })
      )
    expect(render('\tchanged', 8, 20)).toBe('    changed▌')
    for (const width of [1, 2, 3, 4]) {
      for (const cursor of [0, 1]) {
        const output = render('\t', cursor, width)
        expect(output).not.toContain('\t')
        expect(stringWidth(output)).toBeLessThanOrEqual(width)
      }
    }
  })
})

describe('a file marker', () => {
  const marker = fileMarker(0, 'Image #1')
  const at = (cursor: number): EditorState => ({ ...emptyEditor(), input: `see ${marker} now`, cursor })

  it.each([
    ['Backspace after it', 5, '', { backspace: true }],
    ['word deletion', 5, 'w', { ctrl: true }],
  ] as const)('goes as a whole with %s', (_name, cursor, character, key) => {
    expect(reduceInput(at(cursor), character, key, 'idle').state).toMatchObject({ input: 'see  now', cursor: 4 })
  })
})

describe('prompt editor input', () => {
  it('applies embedded terminal DEL bytes when input arrives in one chunk', () => {
    expect(reduceInputSequence(emptyEditor(), 'junk\u007f\u007f\u007f\u007f/exit', {}, 'idle')).toMatchObject({
      action: 'none',
      state: { input: '/exit', cursor: 5 },
    })
  })

  it.each([
    ['a message', 'text', 'text\ntyped since'],
    ['a command, which would take the text below it', '/compact', 'typed since\n/compact'],
  ])('returns %s', (_, prompt, input) => {
    expect(restorePrompt({ ...emptyEditor(), input: 'typed since', cursor: 11 }, prompt).input).toBe(input)
  })

  it('completes slash-command arguments', () => {
    expect(commandAssistance('/voice o')?.completions ?? []).toEqual([
      expect.objectContaining({ usage: 'on', replacement: '/voice on ' }),
      expect.objectContaining({ usage: 'off', replacement: '/voice off ' }),
    ])
    expect(commandAssistance('/permissions ')).toMatchObject({
      signature: '/permissions [default|bypass]',
      completions: [],
    })
    expect(commandAssistance('/voice ')?.completions).toEqual([])
    expect(commandAssistance('/sessions ')?.completions).toEqual([])
    expect(
      reduceInput({ ...emptyEditor(), input: '/sessions ', cursor: 10 }, '', { tab: true }, 'idle').state
    ).toMatchObject({
      input: '/sessions ',
      cursor: 10,
    })

    const state = { ...emptyEditor(), input: '/permissions b', cursor: 14 }
    expect(reduceInput(state, '', { tab: true }, 'idle').state).toMatchObject({
      input: '/permissions bypass ',
      cursor: 20,
    })
  })

  it('marks bang commands with a bold red bang and a shell placeholder', () => {
    const level = chalk.level
    chalk.level = 1
    try {
      const empty = renderToString(createElement(PromptEditor, { input: '!', cursor: 1 }))
      const command = renderToString(createElement(PromptEditor, { input: '!pwd', cursor: 4 }))

      expect(empty).toContain('Execute a direct shell command')
      // eslint-disable-next-line no-control-regex -- asserts the ANSI bold styling around the bang
      expect(command).toMatch(/\u001b\[1m\u001b\[9?1m!\u001b\[22m/u)
      expect(command).not.toContain('Execute a direct shell command')
      expect(command).not.toContain('shell')
    } finally {
      chalk.level = level
    }
  })

  it('does not insert command-modified text', () => {
    expect(reduceInput(emptyEditor(), 'x', { super: true }, 'idle')).toMatchObject({
      action: 'none',
      state: { input: '' },
    })
  })

  it('displays pasted tabs as spaces while preserving the submitted text and cursor indices', () => {
    const input = 'code\n\tchanged'
    const state = reduceInput(emptyEditor(), input, {}, 'idle').state
    const output = renderToString(createElement(PromptEditor, { input, cursor: state.cursor, width: 30 }), {
      columns: 30,
    })
    expect(output).toContain('    changed▌')
    expect(output).not.toContain('\t')
    expect(reduceInput(state, '', { return: true }, 'idle')).toMatchObject({ action: 'submit', prompt: input })
    expect(promptViewport('\tx', 1, 8)).toEqual([{ before: '    ', current: 'x', after: '' }])
    for (const width of [1, 2, 3]) {
      const rows = promptViewport('\tx', 1, width)
      expect(rows.every((row) => stringWidth(row.before + (row.current ?? '') + row.after) <= width)).toBe(true)
    }
  })

  it('returns to the unsent draft after browsing and editing history', () => {
    const press = (state: EditorState, key: Partial<Key>, character = ''): EditorState =>
      reduceInput(state, character, key, 'idle').state
    let state = submitEditor(reduceInput(emptyEditor(), 'first', {}, 'idle').state, 'first').state
    state = submitEditor(reduceInput(state, 'second', {}, 'idle').state, 'second').state
    state = reduceInput(state, 'live draft', {}, 'idle').state

    state = press(state, { upArrow: true })
    state = press(state, { upArrow: true })
    expect(state.input).toBe('first')
    state = press(state, {}, '!')
    expect(state.input).toBe('first!')
    state = press(state, { downArrow: true })
    expect(state.input).toBe('second')
    state = press(state, { downArrow: true })
    expect(state).toMatchObject({ input: 'live draft', cursor: 10 })
    expect(press(state, { downArrow: true }).input).toBe('live draft')
  })

  it('moves between lines of a multi-line draft before reaching history', () => {
    let state = submitEditor(reduceInput(emptyEditor(), 'older', {}, 'idle').state, 'older').state
    state = reduceInput(state, 'one\nlonger two', {}, 'idle').state

    state = reduceInput(state, '', { upArrow: true }, 'idle').state
    expect(state).toMatchObject({ input: 'one\nlonger two', cursor: 3 })
    state = reduceInput(state, '', { downArrow: true }, 'idle').state
    expect(state).toMatchObject({ input: 'one\nlonger two', cursor: 7 })
    state = reduceInput(state, '', { upArrow: true }, 'idle').state
    expect(reduceInput(state, '', { upArrow: true }, 'idle').state.input).toBe('older')
  })
})
