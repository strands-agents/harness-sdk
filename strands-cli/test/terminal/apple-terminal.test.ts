import { expect, it, vi } from 'vitest'

import { observeTerminalColorMode } from '../../src/terminal/theme-detection.js'
import { ttyInput, ttyOutput } from '../fixtures/terminal.js'

it('keeps the keys typed around a slow reply of the terminal, and does not type the reply', async () => {
  vi.stubEnv('TERM_PROGRAM', '')
  const input = ttyInput()
  const observer = observeTerminalColorMode(input, ttyOutput(100, 40), 5)
  let forwarded = ''
  observer.input.on('data', (chunk: Buffer) => (forwarded += chunk.toString()))
  input.write('a\u001b[>1;')
  await observer.ready
  await new Promise((resolve) => setTimeout(resolve, 200))
  input.write('95;0cb')
  await vi.waitFor(() => expect(forwarded).toBe('ab'))
  observer.dispose()
})
