import { Text } from '#ink'
import { createElement, type ReactElement } from 'react'
import { describe, expect, it } from 'vitest'

import { useInput } from '../../src/ui/input.js'
import { render, ttyInput, ttyOutput } from '../fixtures/terminal.js'

describe('input of the terminal', () => {
  it('reads the control characters that the kitty protocol reports as letters as the keys they stand for', async () => {
    const keys: string[] = []
    const Keys = (): ReactElement => {
      useInput((input, key) => {
        const named = (['escape', 'backspace', 'tab', 'return', 'ctrl'] as const).filter((name) => key[name])
        keys.push([...named, input].join(' '))
      })
      return createElement(Text, null, 'keys')
    }
    const input = ttyInput()
    const instance = render(createElement(Keys), { stdin: input, stdout: ttyOutput(80, 10) })
    await instance.waitUntilRenderFlush()
    for (const letter of '[hijmc') input.write(`\u001b[${letter.codePointAt(0)};5u`)
    await expect.poll(() => keys).toEqual(['escape ', 'backspace ', 'tab ', '\n', 'return ', 'ctrl c'])
    instance.unmount()
  })
})
