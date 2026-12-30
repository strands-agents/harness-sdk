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
  const enabled = useMotion(animate)
  const [progress, setProgress] = useState(0)
  const progressRef = useRef(0)
  useEffect(() => {
    if (!enabled) {
      progressRef.current = 1
      setProgress(1)
      return
    }
    const from = progressRef.current
    if (from === 1) {
      return
    }
    const startedAt = Date.now()
    const timer = setInterval(() => {
      const elapsed = Math.min(1, (Date.now() - startedAt) / FADE_DURATION_MS)
      const next = from + (1 - from) * (1 - (1 - elapsed) ** 3)
      progressRef.current = next
      setProgress(next)
      if (elapsed === 1) {
        clearInterval(timer)
      }
    }, 32)
    return (): void => clearInterval(timer)
  }, [enabled])

  return (
    <Fade background={background} progress={enabled ? progress : 1}>
      {children}
    </Fade>
  )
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
          const eased = elapsed * elapsed * (3 - 2 * elapsed)
          setProgress(from + (to - from) * eased)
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

export function colorChannels(hex: string): number[] {
  return [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16))
}

export function hexColor(channels: readonly number[]): string {
  return `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`
}

export function mixHexColors(from: string, to: string, progress: number): string {
  if (!/^#[0-9a-f]{6}$/iu.test(from) || !/^#[0-9a-f]{6}$/iu.test(to)) {
    return to
  }
  const amount = Math.max(0, Math.min(1, progress))
  const ends = colorChannels(to)
  return hexColor(colorChannels(from).map((start, index) => Math.round(start + (ends[index]! - start) * amount)))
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

let spinnerFrame = 0
let spinnerTimer: ReturnType<typeof setInterval> | undefined
const spinnerListeners = new Set<() => void>()

/** All spinners share one clock, so that a tick draws the screen once however many of them turn. */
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
