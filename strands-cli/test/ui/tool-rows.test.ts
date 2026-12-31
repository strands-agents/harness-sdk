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

it('says why a message to an agent was not sent', () => {
  const input = { action: 'send', to: 'peer', message: 'hi' }
  const result = [{ type: 'text', text: 'Error: No such agent' }] as const
  expect(rows({ name: 'message_agent', input, status: 'error', result: [...result] })).toEqual([
    ' ◆ Message to peer',
    '   hi',
    '   Failed: No such agent',
  ])
})
