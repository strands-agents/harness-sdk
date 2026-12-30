import { Transform } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

import type { ResolvedColorMode } from '../ui/chat/types.js'
import { KEYBOARD_QUERY, resetKeyboardSupport, setProtocolSupported } from './keyboard.js'
import { restoreTerminalModes, setAppleTerminalReplied } from './terminal.js'

const BACKGROUND_QUERY = '\u001b]11;?\u001b\\'
const BACKGROUND_RESPONSE_PREFIX = '\u001b]11;'
const BACKGROUND_VALUE = /^(?:rgb|rgba):([\da-f]{1,4})\/([\da-f]{1,4})\/([\da-f]{1,4})(?:\/[\da-f]{1,4})?$/iu
const COLOR_SCHEME_REPORT_PREFIX = '\u001b[?997;'
/** Secondary device attributes, which name the terminal even over SSH. No key sends the prefix of the reply. */
const DEVICE_QUERY = '\u001b[>c'
const DEVICE_RESPONSE_PREFIX = '\u001b[>'
/** As in Vim's `term.c`. iTerm2 shares the version but starts with 0. */
const APPLE_TERMINAL_RESPONSE = '\u001b[>1;95;0c'
const RESPONSE_PREFIXES = [BACKGROUND_RESPONSE_PREFIX, COLOR_SCHEME_REPORT_PREFIX]
const COLOR_SCHEME_NOTIFICATIONS = { enable: '\u001b[?2031h', disable: '\u001b[?2031l' } as const
const THEME_RESPONSE = new RegExp(
  String.raw`\x1b\[\?997;[12]n|\x1b\[\?\d+u|\x1b\[>[\d;]*c|\x1b\]11;[^\x07\x1b]*(?:\x07|\x1b\\)`,
  'giu'
)
const INCOMPLETE_KEYBOARD_RESPONSE = new RegExp(String.raw`^\x1b\[\?\d*$`, 'u')
const INCOMPLETE_DEVICE_RESPONSE = new RegExp(String.raw`^\x1b\[>[\d;]*$`, 'u')
const QUERY_TIMEOUT_MS = 100
/** No key sends the start of a device reply, so a stalled one can be held for long without delaying input. */
const DEVICE_RESPONSE_HOLD_MS = 2_000
let detectedMode: ResolvedColorMode = 'dark'
let detectedCanvas: string | undefined
const modeListeners = new Set<() => void>()

export function currentColorMode(): ResolvedColorMode {
  return detectedMode
}

export function currentCanvasColor(): string | undefined {
  return detectedCanvas
}

export function subscribeColorMode(listener: () => void): () => void {
  modeListeners.add(listener)
  return () => modeListeners.delete(listener)
}

export function observeTerminalColorMode(
  input: NodeJS.ReadStream = process.stdin,
  output: NodeJS.WriteStream = process.stdout,
  timeoutMs = QUERY_TIMEOUT_MS
): { input: NodeJS.ReadStream; ready: Promise<void>; dispose(): void } {
  resetKeyboardSupport()
  setAppleTerminalReplied(false)
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== 'function') {
    setColorMode('dark')
    return { input, ready: Promise.resolve(), dispose: (): void => {} }
  }

  let resolveReady!: () => void
  let ready = false
  const initialMode = new Promise<void>((resolve) => {
    resolveReady = resolve
  })
  const finishInitialQuery = (): void => {
    if (ready) return
    ready = true
    clearTimeout(queryTimer)
    resolveReady()
  }
  const queryTimer = setTimeout(() => {
    setColorMode('dark')
    finishInitialQuery()
  }, timeoutMs)

  const decoder = new StringDecoder('utf8')
  let pending = ''
  let pendingTimer: ReturnType<typeof setTimeout> | undefined
  const filtered = new Transform({
    transform(chunk: Buffer, _encoding, callback): void {
      if (pendingTimer) clearTimeout(pendingTimer)
      const result = readThemeResponses(pending + decoder.write(chunk), {
        background: (value) => {
          const canvas = parseBackgroundColor(value)
          if (canvas) {
            setTerminalBackground(canvas)
            finishInitialQuery()
          }
        },
        changed: () => output.write(BACKGROUND_QUERY),
        keyboard: setProtocolSupported,
        device: (value) => setAppleTerminalReplied(value === APPLE_TERMINAL_RESPONSE),
      })
      pending = result.pending
      if (pending) {
        pendingTimer = setTimeout(
          () => {
            filtered.push(pending)
            pending = ''
          },
          pendingHoldMs(pending, timeoutMs)
        )
      }
      callback(undefined, result.output)
    },
    flush(callback): void {
      if (pendingTimer) clearTimeout(pendingTimer)
      callback(undefined, pending + decoder.end())
    },
  }) as Transform & NodeJS.ReadStream

  Object.defineProperties(filtered, {
    isTTY: { value: true },
    isRaw: { get: () => input.isRaw },
  })
  filtered.setRawMode = (mode): typeof filtered => {
    // Own raw input until disposal; changing screens during a cooked read can crash ConPTY.
    if (!mode) {
      input.pause()
      try {
        // ConPTY only forwards mouse resets while VT input is still enabled.
        restoreTerminalModes(output)
      } catch {
        // A closed output must not prevent restoring keyboard input.
      }
    } else {
      input.setRawMode(true)
      output.write(`${COLOR_SCHEME_NOTIFICATIONS.enable}${BACKGROUND_QUERY}`)
      input.resume()
    }
    return filtered
  }
  filtered.ref = (): typeof filtered => {
    input.ref()
    return filtered
  }
  filtered.unref = (): typeof filtered => {
    input.unref()
    return filtered
  }

  const wasRaw = input.isRaw === true
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    clearTimeout(queryTimer)
    if (pendingTimer) clearTimeout(pendingTimer)
    input.unpipe(filtered)
    filtered.destroy()
    filtered.setRawMode(false)
    if (!wasRaw && input.isRaw) input.setRawMode(false)
    finishInitialQuery()
    output.write(COLOR_SCHEME_NOTIFICATIONS.disable)
  }

  try {
    input.setRawMode(true)
    input.pipe(filtered)
    // Asked first, so that the answers are in before the background color ends the wait.
    output.write(`${KEYBOARD_QUERY}${DEVICE_QUERY}${COLOR_SCHEME_NOTIFICATIONS.enable}${BACKGROUND_QUERY}`)
  } catch {
    dispose()
    setColorMode('dark')
    return { input, ready: initialMode, dispose: (): void => {} }
  }
  return { input: filtered, ready: initialMode, dispose }
}

function readThemeResponses(
  value: string,
  onResponse: { background(value: string): void; changed(): void; keyboard(): void; device(value: string): void }
): { output: string; pending: string } {
  const output = value.replace(THEME_RESPONSE, (response) => {
    if (response.startsWith(BACKGROUND_RESPONSE_PREFIX)) {
      onResponse.background(response)
    } else if (response.endsWith('u')) {
      onResponse.keyboard()
    } else if (response.startsWith(DEVICE_RESPONSE_PREFIX)) {
      onResponse.device(response)
    } else {
      onResponse.changed()
    }
    return ''
  })
  const pendingStart = incompleteResponseStart(output)
  return pendingStart < 0
    ? { output, pending: '' }
    : { output: output.slice(0, pendingStart), pending: output.slice(pendingStart) }
}

function pendingHoldMs(pending: string, timeoutMs: number): number {
  if (INCOMPLETE_DEVICE_RESPONSE.test(pending)) return DEVICE_RESPONSE_HOLD_MS
  return RESPONSE_PREFIXES.some((prefix) => pending.startsWith(prefix)) ? timeoutMs : 10
}

function incompleteResponseStart(value: string): number {
  const started = Math.max(...RESPONSE_PREFIXES.map((prefix) => value.lastIndexOf(prefix)))
  if (started >= 0) return started
  const escape = value.lastIndexOf('\u001b')
  if (escape < 0) return -1
  const suffix = value.slice(escape)
  if (INCOMPLETE_KEYBOARD_RESPONSE.test(suffix) || INCOMPLETE_DEVICE_RESPONSE.test(suffix)) return escape
  return RESPONSE_PREFIXES.some((prefix) => prefix.startsWith(suffix)) ? escape : -1
}

function parseBackgroundColor(response: string): string | undefined {
  const terminatorLength = response.endsWith('\u001b\\') ? 2 : 1
  const match = BACKGROUND_VALUE.exec(response.slice(BACKGROUND_RESPONSE_PREFIX.length, -terminatorLength))
  if (!match) return undefined
  // Terminals report up to 16 bits per channel; reduce to the 8-bit depth SGR colors can express.
  const channels = [match[1]!, match[2]!, match[3]!].map((value) =>
    Math.round((Number.parseInt(value, 16) / (16 ** value.length - 1)) * 255)
  )
  return `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`
}

function backgroundMode(canvas: string): ResolvedColorMode {
  const linear = [1, 3, 5].map((offset) => {
    const channel = Number.parseInt(canvas.slice(offset, offset + 2), 16) / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  const luminance = linear[0]! * 0.2126 + linear[1]! * 0.7152 + linear[2]! * 0.0722
  return luminance > 0.179 ? 'light' : 'dark'
}

function setTerminalBackground(canvas: string): void {
  const mode = backgroundMode(canvas)
  if (canvas === detectedCanvas && mode === detectedMode) return
  detectedCanvas = canvas
  detectedMode = mode
  for (const listener of modeListeners) listener()
}

function setColorMode(mode: ResolvedColorMode): void {
  if (mode === detectedMode) return
  detectedMode = mode
  for (const listener of modeListeners) listener()
}
