import { type ReactElement } from 'react'
import stringWidth from 'string-width'

import { type ChatEntry, type ChatTurn } from '../../agent/types.js'
import { useSpinner } from '../animation.js'
import { Box, Text, useTheme } from '../theme.js'
import { type ChatSnapshot } from './controller.js'
import { isOnScreenQuestionTool } from './state.js'

/** The still marker that replaces the spinner while activity waits on the user. */
export const PAUSED_MARKER = '◆'

/** What the chat is doing, shown on the line above the message box. */
export type TurnActivity =
  | 'working'
  | 'awaitingApproval'
  | 'awaitingAnswer'
  | 'waitingForResponse'
  | 'reviewingBackground'
  | 'respondingToPeer'
  | 'interrupting'

export const TURN_ACTIVITY: Record<TurnActivity, { label: string; animated: boolean; interruptible: boolean }> = {
  working: { label: 'Working', animated: true, interruptible: true },
  // The approval prompt owns Esc, so the turn line does not advertise interrupting.
  awaitingApproval: { label: 'Waiting for approval', animated: false, interruptible: false },
  // The question on screen owns Esc too, and nothing runs until it is answered.
  awaitingAnswer: { label: 'Waiting for your answer', animated: false, interruptible: false },
  waitingForResponse: { label: 'Waiting for model response', animated: true, interruptible: true },
  reviewingBackground: { label: 'Reviewing background result', animated: true, interruptible: true },
  respondingToPeer: { label: 'Responding to', animated: true, interruptible: true },
  interrupting: { label: 'Interrupting', animated: true, interruptible: false },
}

export const isPendingQuestion = (entry: ChatEntry): boolean =>
  entry.type === 'tool' && entry.status === 'running' && isOnScreenQuestionTool(entry.name)

export const askingOnScreen = ({ entries }: ChatTurn): boolean => entries.some(isPendingQuestion)

/** The turn in which an agent greets first, which shows only what it says. */
export const isSilentOpening = ({ prompt, source, attachments }: ChatTurn): boolean =>
  prompt === '' && source === undefined && !attachments?.length

export function turnActivity(turn: ChatTurn, awaitingApproval: boolean): TurnActivity {
  if (awaitingApproval) return 'awaitingApproval'
  if (askingOnScreen(turn)) return 'awaitingAnswer'
  if (turn.responseDelayed) return 'waitingForResponse'
  if (turn.source === 'background') return 'reviewingBackground'
  return turn.source === 'peer' ? 'respondingToPeer' : 'working'
}

/** What the line above the message box says. There is none while nothing runs or a question on screen says it all. */
export function chatActivity({
  status,
  activeTurn,
  panel,
}: Pick<ChatSnapshot, 'status' | 'activeTurn' | 'panel'>): TurnActivity | undefined {
  if (status === 'interrupting') return 'interrupting'
  if (activeTurn?.status !== 'running' || isSilentOpening(activeTurn) || askingOnScreen(activeTurn)) return undefined
  return turnActivity(activeTurn, panel?.kind === 'permission')
}

export function turnActivityText(
  activity: TurnActivity,
  turn: ChatTurn | undefined,
  spinner: string,
  workingWord = TURN_ACTIVITY.working.label
): string {
  const { animated } = TURN_ACTIVITY[activity]
  const label = activity === 'working' ? workingWord : TURN_ACTIVITY[activity].label
  const subject = turn && activity === 'respondingToPeer' ? `${label} ${peerNames(turn)}` : label
  return `${animated ? spinner : PAUSED_MARKER} ${subject}`
}

function peerNames(turn: ChatTurn): string {
  const senders = new Set([
    turn.peer?.id,
    ...turn.entries.flatMap((entry) => (entry.type === 'user' && entry.peer?.id) || []),
  ])
  const name = turn.peer?.name ?? 'agent'
  return senders.size > 1 ? `${name} and ${senders.size - 1} more` : name
}

/** The line above the message box. It owns its spinner, so that a tick draws this line and not the conversation. */
export function TurnStatusLine({
  snapshot,
  width,
  rows,
}: {
  snapshot: Pick<ChatSnapshot, 'status' | 'activeTurn' | 'panel' | 'parentAgent' | 'settings' | 'workingWord'>
  width: number
  rows: number
}): ReactElement {
  const { warning } = useTheme()
  const activity = chatActivity(snapshot)
  const { animated, interruptible } = TURN_ACTIVITY[activity ?? 'working']
  const spinner = useSpinner(activity !== undefined && animated, snapshot.settings.animations)
  const text = activity ? turnActivityText(activity, snapshot.activeTurn, spinner, snapshot.workingWord) : ''
  const interruptKey = snapshot.parentAgent ? 'ctrl+c' : 'esc'
  const longHint = ` (${interruptKey} to interrupt)`
  const hint = stringWidth(text + longHint) <= width - 2 ? longHint : ` (${interruptKey})`
  const recovery = '/exit to close, then resume.'
  const longRecovery = `No response for 30s. ${recovery}`
  return (
    <Box width={width} height={rows} flexShrink={0} flexDirection="column" paddingX={1} overflow="hidden">
      {activity ? (
        <Box height={1} flexShrink={0}>
          <Box flexShrink={1} minWidth={0}>
            <Text color={warning} wrap="truncate-end">
              {text}
            </Text>
          </Box>
          <Box flexShrink={0}>
            <Text dimColor>{interruptible ? hint : ''}</Text>
          </Box>
        </Box>
      ) : null}
      {activity === 'waitingForResponse' ? (
        <Text dimColor wrap="truncate-end">
          {longRecovery.length <= width - 2 ? longRecovery : recovery}
        </Text>
      ) : null}
    </Box>
  )
}
