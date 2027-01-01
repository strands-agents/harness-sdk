import { type ReactElement } from 'react'
import stringWidth from 'string-width'

import { type ChatEntry, type ChatTurn } from '../../agent/types.js'
import { useSpinner } from '../animation.js'
import { Box, Text, useTheme } from '../theme.js'
import { type ChatSnapshot } from './controller.js'
import { isOnScreenQuestionTool } from './state.js'

/** The still marker that replaces the spinner while activity waits on the user. */
const PAUSED_MARKER = '◆'

/** What the chat is doing, shown on the line above the message box. */
type TurnActivity =
  | 'working'
  | 'awaitingApproval'
  | 'waitingForResponse'
  | 'reviewingBackground'
  | 'respondingToPeer'
  | 'interrupting'
  | 'changing'

const TURN_ACTIVITY: Record<TurnActivity, { label: string; animated: boolean; interruptible: boolean }> = {
  working: { label: 'Working', animated: true, interruptible: true },
  // The approval prompt owns Esc, so the turn line does not advertise interrupting.
  awaitingApproval: { label: 'Waiting for approval', animated: false, interruptible: false },
  waitingForResponse: { label: 'Waiting for model response', animated: true, interruptible: true },
  reviewingBackground: { label: 'Reviewing background result', animated: true, interruptible: true },
  respondingToPeer: { label: 'Responding to', animated: true, interruptible: true },
  interrupting: { label: 'Interrupting', animated: true, interruptible: false },
  // `composerStatus` says what changes.
  changing: { label: '', animated: true, interruptible: false },
}

type ActivitySnapshot = Pick<
  ChatSnapshot,
  'status' | 'activeTurn' | 'panel' | 'composerStatus' | 'starting' | 'workingWord'
>

export const isPendingQuestion = (entry: ChatEntry): boolean =>
  entry.type === 'tool' && entry.status === 'running' && isOnScreenQuestionTool(entry.name)

export const askingOnScreen = ({ entries }: ChatTurn): boolean => entries.some(isPendingQuestion)

/** The turn in which an agent greets first, which shows only what it says. */
export const isSilentOpening = ({ prompt, source, attachments }: ChatTurn): boolean =>
  prompt === '' && source === undefined && !attachments?.length

/** What the line above the message box says. There is none while nothing runs or a question on screen says it all. */
export function chatActivity({
  status,
  activeTurn,
  panel,
  composerStatus,
  starting,
}: ActivitySnapshot): TurnActivity | undefined {
  if (starting) return undefined
  // A panel in the message box says itself what it waits for.
  if (composerStatus && (!panel || panel.kind === 'dev')) return 'changing'
  if (status === 'interrupting') return 'interrupting'
  if (activeTurn?.status !== 'running' || isSilentOpening(activeTurn) || askingOnScreen(activeTurn)) return undefined
  if (panel?.kind === 'permission') return 'awaitingApproval'
  if (activeTurn.responseDelayed) return 'waitingForResponse'
  if (activeTurn.source === 'background') return 'reviewingBackground'
  return activeTurn.source === 'peer' ? 'respondingToPeer' : 'working'
}

function activityLabel(activity: TurnActivity, { workingWord, composerStatus, activeTurn }: ActivitySnapshot): string {
  const { label } = TURN_ACTIVITY[activity]
  if (activity === 'working') return workingWord ?? label
  if (activity === 'changing') return composerStatus ?? label
  return activity === 'respondingToPeer' && activeTurn ? `${label} ${peerNames(activeTurn)}` : label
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
  inQueue,
  width,
  rows,
}: {
  snapshot: ActivitySnapshot & Pick<ChatSnapshot, 'parentAgent' | 'settings' | 'queuedPrompts' | 'queueHeld'>
  /** Whether the keys act on a waiting message, so that Esc goes back to the draft. */
  inQueue: boolean
  width: number
  rows: number
}): ReactElement {
  const { warning } = useTheme()
  const activity = chatActivity(snapshot)
  const { animated, interruptible } = TURN_ACTIVITY[activity ?? 'working']
  const spinner = useSpinner(activity !== undefined && animated, snapshot.settings.animations)
  const text = activity ? `${animated ? spinner : PAUSED_MARKER} ${activityLabel(activity, snapshot)}` : ''
  const interruptKey = snapshot.parentAgent && !inQueue ? 'ctrl+c' : 'esc'
  const sendsNext =
    !snapshot.parentAgent && !snapshot.queueHeld && snapshot.queuedPrompts.some(({ source }) => source !== 'peer')
  const effect = inQueue ? 'go back to your draft' : sendsNext ? 'send the next message now' : 'interrupt'
  const longHint = ` (${interruptKey} to ${effect})`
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
