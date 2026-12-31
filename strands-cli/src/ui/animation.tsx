import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from 'react'
import { useStdout } from '#ink'
import { colorChannels, hexColor, mixHexColors } from '../terminal/colors.js'

const FadeContext = createContext<{ background: string; progress: number } | undefined>(undefined)
const FADE_DURATION_MS = 400

export function Fade({
  background,
  progress,
  children,
}: {
  background: string
  progress: number
  children: ReactNode
}): ReactElement {
  const parent = useContext(FadeContext)
  const visible = Math.max(0, Math.min(1, progress))
  const fade =
    visible < 1
      ? {
          background: parent?.background ?? background,
          progress: visible * (parent?.progress ?? 1),
        }
      : parent
  return <FadeContext value={fade}>{children}</FadeContext>
}

/** Nothing moves in output that is not a terminal. */
export function useMotion(animate: boolean): boolean {
  const { stdout } = useStdout()
  return animate && 'isTTY' in stdout && stdout.isTTY === true
}

export function FadeIn({
  animate,
  background,
  children,
}: {
  animate: boolean
  background: string
  children: ReactNode
}): ReactElement {
  return (
    <Fade background={background} progress={useTween(1, animate, FADE_DURATION_MS, easeOutCubic, 0)}>
      {children}
    </Fade>
  )
}

export const easeOutCubic = (elapsed: number): number => 1 - (1 - elapsed) ** 3
export const smoothStep = (elapsed: number): number => elapsed * elapsed * (3 - 2 * elapsed)

/** Moves from the value on screen to `target`, starting at `initial`. */
export function useTween(
  target: number,
  animate: boolean,
  durationMs: number,
  ease: (elapsed: number) => number,
  initial = target
): number {
  const enabled = useMotion(animate)
  const current = useRef(initial)
  const [value, setValue] = useState(initial)
  useEffect(() => {
    const show = (next: number): void => {
      current.current = next
      setValue(next)
    }
    if (!enabled) return show(target)
    const from = current.current
    if (from === target) return
    const startedAt = Date.now()
    const timer = setInterval(() => {
      const elapsed = Math.min(1, (Date.now() - startedAt) / durationMs)
      show(from + (target - from) * ease(elapsed))
      if (elapsed === 1) clearInterval(timer)
    }, 32)
    return (): void => clearInterval(timer)
  }, [enabled, target, durationMs, ease])
  return enabled ? value : target
}

export function useFadeTransition(animate: boolean): {
  progress: number
  transitioning: boolean
  transition(change: () => void): void
} {
  const enabled = useMotion(animate)
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined)
  const transitioningRef = useRef(false)
  const [progress, setProgress] = useState(1)
  const [transitioning, setTransitioning] = useState(false)

  useEffect(
    () => (): void => {
      if (timer.current) {
        clearInterval(timer.current)
      }
    },
    []
  )

  const transition = useCallback(
    (change: () => void): void => {
      if (!enabled) {
        change()
        return
      }
      if (transitioningRef.current) {
        return
      }

      transitioningRef.current = true
      setTransitioning(true)
      const run = (from: number, to: number, duration: number, complete: () => void): void => {
        const startedAt = Date.now()
        setProgress(from)
        timer.current = setInterval(() => {
          const elapsed = Math.min(1, (Date.now() - startedAt) / duration)
          setProgress(from + (to - from) * smoothStep(elapsed))
          if (elapsed === 1) {
            clearInterval(timer.current)
            timer.current = undefined
            complete()
          }
        }, 32)
      }

      run(1, 0, 160, () => {
        change()
        run(0, 1, FADE_DURATION_MS - 160, () => {
          setProgress(1)
          transitioningRef.current = false
          setTransitioning(false)
        })
      })
    },
    [enabled]
  )

  return { progress, transitioning, transition }
}

export function useFadeColor(color: string | undefined): string | undefined {
  const fade = useContext(FadeContext)
  if (!fade || !color?.startsWith('#')) {
    return color
  }
  return mixHexColors(fade.background, color, fade.progress)
}

export function useFadeAnsi(text: string): string {
  const fade = useContext(FadeContext)
  if (!fade) return text
  return text.replace(
    // eslint-disable-next-line no-control-regex -- ANSI color sequences begin with ESC.
    /\u001b\[(38|48);2;(\d+);(\d+);(\d+)m/g,
    (_match: string, layer: string, red: string, green: string, blue: string): string => {
      const color = hexColor([red, green, blue].map(Number))
      const blended = mixHexColors(fade.background, color, fade.progress)
      return `\u001b[${layer};2;${colorChannels(blended).join(';')}m`
    }
  )
}

export const PARTY_FRAME_INTERVAL_MS = 80

export function usePartyFrame(active: boolean): number {
  const [frame, setFrame] = useState(0)

  useEffect(() => {
    if (!active) {
      setFrame(0)
      return
    }
    const timer = setInterval(() => setFrame((current) => (current + 1) % 1_000_000), PARTY_FRAME_INTERVAL_MS)
    return (): void => clearInterval(timer)
  }, [active])

  return frame
}

const SPINNER_FRAMES = ['|', '/', '-', '\\'] as const

const SPINNER_INTERVAL_MS = 100

const PULSE_FRAMES = 24

let spinnerFrame = 0
let spinnerTimer: ReturnType<typeof setInterval> | undefined
const spinnerListeners = new Set<() => void>()

/** All that turns or pulses shares one clock, so that a tick draws the screen once. */
function subscribeSpinner(listener: () => void): () => void {
  spinnerListeners.add(listener)
  spinnerTimer ??= setInterval(() => {
    spinnerFrame++
    for (const notify of spinnerListeners) notify()
  }, SPINNER_INTERVAL_MS)
  return () => {
    spinnerListeners.delete(listener)
    if (spinnerListeners.size > 0) return
    clearInterval(spinnerTimer)
    spinnerTimer = undefined
  }
}

const subscribeNothing = (): (() => void) => () => {}

export function useSpinner(active: boolean, animate: boolean): string {
  const turning = active && animate
  const getFrame = (): number => (turning ? spinnerFrame : 0)
  const frame = useSyncExternalStore(turning ? subscribeSpinner : subscribeNothing, getFrame, getFrame)
  return animate ? SPINNER_FRAMES[frame % SPINNER_FRAMES.length]! : '*'
}

/** Goes from 0 to 1 and back, over and over. */
export function usePulse(): number {
  const getLevel = (): number => (1 - Math.cos((2 * Math.PI * spinnerFrame) / PULSE_FRAMES)) / 2
  return useSyncExternalStore(subscribeSpinner, getLevel, getLevel)
}
