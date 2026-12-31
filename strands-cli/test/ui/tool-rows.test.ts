import { createElement as h } from 'react'
import { renderToString } from '#ink'
import { expect, it } from 'vitest'

import type { ChatEntry } from '../../src/agent/types.js'
import { sanitizeTerminalText } from '../../src/terminal/text.js'
import { TurnView } from '../../src/ui/chat/transcript-turn.js'
import { DEFAULT_CHAT_SETTINGS } from '../../src/ui/chat/types.js'

type ToolEntry = Extract<ChatEntry, { type: 'tool' }>

function rows(call: Pick<ToolEntry, 'name' | 'input' | 'status' | 'result'>): string[] {
  const view = h(TurnView, {
    turn: {
      id: 'turn',
      // The prompt of a background turn is not drawn, so all that is left are the rows.
      prompt: 'go',
      source: 'background',
      agentName: 'Agent',
      entries: [{ id: 'entry', type: 'tool', toolUseId: 'use', ...call }],
      status: 'complete',
    },
    settings: { ...DEFAULT_CHAT_SETTINGS, animations: false, toolOutput: 'compact' },
    active: false,
    expandedToolGroups: new Set<string>(),
  })
  return sanitizeTerminalText(renderToString(view, { columns: 80 }))
    .split('\n')
    .map((row) => row.trimEnd())
    .filter(Boolean)
}

it('shows how a command with long output failed', () => {
  const value = { output: '1\n2\n3\n4\n5', error: 'no space left', exit_code: 1 }
  const call = {
    name: 'shell',
    input: { command: 'run' },
    status: 'success',
    result: [{ type: 'json', value }],
  } as const
  expect(rows(call)).toEqual([
    '   ✓ Shell run',
    '     │ … 3 earlier lines',
    '     │ 4',
    '     │ 5',
    '     │ no space left',
    '     └ exit 1',
  ])
})

it('shows a command result of a saved chat that is only there in part', () => {
  const value = { output: `a "quoted" é\\path\n`.repeat(9), error: 'no\tspace left', exit_code: 1 }
  const saved = JSON.stringify({ json: value })
  const between = saved.indexOf('","error"')
  // The context manager of the SDK cuts the JSON anywhere in the two texts, also in an escape sequence.
  for (let cut = 24; cut < saved.length - 24; cut++) {
    if (cut >= between - 1 && cut < between + 11) continue
    for (const end of [saved.slice(cut + 1), saved.slice(-24)]) {
      const parts = [saved.slice(0, cut), '[... 1,234 chars elided ...]', end].join('\n\n')
      const text = `[Truncated: 1 block, ~447,237 tokens]\n\n${parts} [ref: toolu_1]`
      const result = [{ type: 'text', text }] as const
      const shown = rows({ name: 'shell', input: { command: 'run' }, status: 'success', result: [...result] })
      expect(shown.at(-1), text).toBe('     └ exit 1')
      expect(shown.join('\n'), text).not.toMatch(/exit_code|toolu_1|Truncated/)
    }
  }
})

it('says why a message to an agent was not sent', () => {
  const input = { action: 'send', to: 'peer', message: 'hi' }
  const result = [{ type: 'text', text: 'Error: No such agent' }] as const
  expect(rows({ name: 'message_agent', input, status: 'error', result: [...result] })).toEqual([
    ' ◆ Message to peer',
    '   hi',
    '   Failed: No such agent',
  ])
})
