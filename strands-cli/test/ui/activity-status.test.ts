import { createElement } from 'react'
import { renderToString } from '#ink'
import { describe, expect, it } from 'vitest'

import { toolActivity, toolGroupActivity } from '../../src/ui/chat/transcript-turn.js'
import { TurnView } from '../../src/ui/chat/transcript-turn.js'
import { DEFAULT_CHAT_SETTINGS } from '../../src/ui/chat/types.js'
import { type ChatTurn } from '../../src/agent/types.js'
import { TURN_ACTIVITY, turnActivity, turnActivityText } from '../../src/ui/chat/turn-status.js'
import { isOnScreenQuestionTool } from '../../src/ui/chat/state.js'

const turn: ChatTurn = {
  id: 'turn-1',
  prompt: 'go',
  agentName: 'Strands harness',
  entries: [],
  status: 'running',
}

describe('activity status', () => {
  it('pauses only a running tool call and ranks a group by its most pressing member', () => {
    expect(toolActivity('running', true)).toBe('paused')
    expect(toolActivity('success', true)).toBe('succeeded')
    expect(toolActivity('error', false)).toBe('failed')
    expect(toolGroupActivity(['success', 'running', 'error'], false)).toBe('running')
    expect(toolGroupActivity(['success', 'running'], true)).toBe('paused')
    expect(toolGroupActivity(['success', 'cancelled', 'error'], false)).toBe('failed')
    expect(toolGroupActivity(['success', 'cancelled'], false)).toBe('cancelled')
    expect(toolGroupActivity(['success'], false)).toBe('succeeded')
  })

  it('shows an error and how to recover once the turn failed', () => {
    const failed = renderToString(
      createElement(TurnView, {
        turn: {
          ...turn,
          status: 'error',
          error: 'Request failed.',
          recoveryHint: 'Refresh credentials, then retry.',
        },
        settings: { ...DEFAULT_CHAT_SETTINGS, animations: false },
        expandedToolGroups: new Set<string>(),
        active: true,
      })
    )
    expect(failed).toContain('Error: Request failed.')
    expect(failed).toContain('Refresh credentials, then retry.')
  })
})

describe('isOnScreenQuestionTool', () => {
  it.each(['strands_dev_single_select', 'strands-dev-multi-select', 'STRANDS_DEV_CONFIRM'])('shouldMatch%s', (name) => {
    expect(isOnScreenQuestionTool(name)).toBe(true)
  })

  it.each(['strands_dev_optimize', 'strands_config', 'shell'])('shouldNotMatch%s', (name) => {
    expect(isOnScreenQuestionTool(name)).toBe(false)
  })
})

describe('the turn line while a question is on screen', () => {
  const asking = (status: 'running' | 'success'): ChatTurn => ({
    ...turn,
    entries: [{ id: 'tool-1', type: 'tool', toolUseId: 'use-1', name: 'strands_dev_confirm', status, input: {} }],
  })

  it('shouldSayItWaitsForTheDeveloperRatherThanWorking', () => {
    expect(turnActivity(asking('running'), false)).toBe('awaitingAnswer')
  })

  it('shouldKeepWorkingWhenTheQuestionIsAnswered', () => {
    expect(turnActivity(asking('success'), false)).toBe('working')
  })

  it('shouldLeaveApprovalAhead', () => {
    expect(turnActivity(asking('running'), true)).toBe('awaitingApproval')
  })

  it('shouldNotOfferEscBecauseTheQuestionOwnsIt', () => {
    expect(TURN_ACTIVITY.awaitingAnswer.interruptible).toBe(false)
    expect(turnActivityText('awaitingAnswer', asking('running'), '|')).toBe('◆ Waiting for your answer')
  })
})
