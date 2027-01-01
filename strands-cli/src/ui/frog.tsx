import { useEffect, useState, type ReactElement, useSyncExternalStore } from 'react'
import { Box } from '#ink'
import { type FrogTheme } from './chat/types.js'
import { renderFrogAnimationRuns, type FrogAnimationVariant, renderVoiceFrogRuns } from './frog-renderer.js'
import { Text, useTheme } from './theme.js'
import { type ChatSnapshot, type ChatVoiceStore } from './chat/controller.js'

export type FrogVariant = FrogAnimationVariant

export const FROG_ANIMATION_HEIGHT = 14

const ANIMATIONS: Record<FrogVariant, { durationMs: number; staticProgress: number }> = {
  hop: { durationMs: 3_000, staticProgress: 0.5 },
  fly: { durationMs: 3_400, staticProgress: 0.7 },
  peek: { durationMs: 2_200, staticProgress: 0.5 },
  firefly: { durationMs: 3_800, staticProgress: 0.66 },
}
const FROG_VARIANTS = Object.keys(ANIMATIONS) as FrogVariant[]

export function parseFrogCommand(input: string, previous?: FrogVariant): FrogVariant | undefined {
  const match = input.trim().match(/^\/frog(?:\s+(hop|fly|peek|firefly))?$/i)
  if (!match) {
    return undefined
  }
  const requested = match[1]?.toLowerCase() as FrogVariant | undefined
  if (requested) {
    return requested
  }
  const previousIndex = previous ? FROG_VARIANTS.indexOf(previous) : -1
  return FROG_VARIANTS[(previousIndex + 1) % FROG_VARIANTS.length]
}

export function FrogEasterEgg({
  animationId,
  variant,
  width,
  top,
  animate,
  theme,
  onComplete,
}: {
  animationId: number
  variant: FrogVariant
  width: number
  top: number
  animate: boolean
  theme: FrogTheme
  onComplete(id: number): void
}): ReactElement | null {
  const colors = useTheme()
  const [elapsedMs, setElapsedMs] = useState(0)
  const durationMs = animate ? ANIMATIONS[variant].durationMs : 1_200

  useEffect(() => {
    let completed = false
    const startedAt = Date.now()
    const tick = (): void => {
      const elapsed = Date.now() - startedAt
      setElapsedMs(elapsed)
      if (elapsed >= durationMs && !completed) {
        completed = true
        onComplete(animationId)
      }
    }
    tick()
    const timer = setInterval(tick, animate ? 80 : durationMs)
    return (): void => clearInterval(timer)
  }, [animate, animationId, durationMs, onComplete])

  // Without room above the prompt the animation would draw over it.
  if (top < 0) {
    return null
  }
  const progress = animate ? elapsedMs / durationMs : ANIMATIONS[variant].staticProgress
  const runs = renderFrogAnimationRuns(width, FROG_ANIMATION_HEIGHT, variant, progress, elapsedMs, true, theme, {
    colorMode: colors.mode,
  })
  return (
    <Box
      position="absolute"
      marginTop={top}
      width={Math.max(1, width)}
      height={FROG_ANIMATION_HEIGHT}
      overflow="hidden"
      aria-hidden
    >
      {runs.map((run) => (
        <Box key={`${run.row}:${run.column}`} position="absolute" marginTop={run.row} marginLeft={run.column}>
          <Text>{run.text}</Text>
        </Box>
      ))}
    </Box>
  )
}

export const VOICE_FROG_HEIGHT = 8
export const VOICE_FROG_WIDTH = 18
const VOICE_FROG_ENTRY_MS = 720
const VOICE_FROG_FRAME_MS = 80

export function VoiceFrog({
  snapshot: fallbackSnapshot,
  voice,
  width,
  top,
  animate,
  theme,
}: {
  snapshot: NonNullable<ChatSnapshot['voice']>
  voice?: ChatVoiceStore
  width: number
  top: number
  animate: boolean
  theme: ChatSnapshot['settings']['frogTheme']
}): ReactElement | null {
  const colors = useTheme()
  const getSnapshot = voice?.getSnapshot ?? ((): NonNullable<ChatSnapshot['voice']> => fallbackSnapshot)
  const snapshot = useSyncExternalStore(voice?.subscribe ?? emptySubscribe, getSnapshot, getSnapshot)
  const speaking = snapshot.status === 'speaking'
  const [elapsedMs, setElapsedMs] = useState(animate ? 0 : VOICE_FROG_ENTRY_MS)
  const entryComplete = elapsedMs >= VOICE_FROG_ENTRY_MS

  useEffect(() => {
    if (!animate || (entryComplete && !speaking)) {
      return
    }
    const timer = setInterval(() => setElapsedMs((elapsed) => elapsed + VOICE_FROG_FRAME_MS), VOICE_FROG_FRAME_MS)
    return (): void => clearInterval(timer)
  }, [animate, entryComplete, speaking])

  if (snapshot.status === 'off' || snapshot.status === 'error') {
    return null
  }

  const entryProgress = animate ? Math.min(1, elapsedMs / VOICE_FROG_ENTRY_MS) : 1
  const runs = renderVoiceFrogRuns(
    VOICE_FROG_WIDTH,
    VOICE_FROG_HEIGHT,
    entryProgress,
    elapsedMs,
    speaking,
    true,
    theme,
    { colorMode: colors.mode }
  )
  return (
    <Box
      position="absolute"
      marginTop={top}
      marginLeft={Math.max(0, width - VOICE_FROG_WIDTH)}
      width={Math.min(width, VOICE_FROG_WIDTH)}
      height={VOICE_FROG_HEIGHT}
      overflow="hidden"
      aria-hidden
    >
      {runs.map((run) => (
        <Box key={`${run.row}:${run.column}`} position="absolute" marginTop={run.row} marginLeft={run.column}>
          <Text>{run.text}</Text>
        </Box>
      ))}
    </Box>
  )
}

function emptySubscribe(): () => void {
  return () => {}
}
