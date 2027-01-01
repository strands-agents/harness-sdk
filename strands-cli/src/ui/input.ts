import { createContext, useContext, useSyncExternalStore } from 'react'

// The one place that takes Ink's hook: everything else asks for one of the two below.
// eslint-disable-next-line no-restricted-imports
import { useInput as useInkInput, useStdout, type Key } from '#ink'

import {
  dropUnusableProtocol,
  newlineKeyLabel,
  resolveControlAlias,
  setProtocolSupported,
  subscribeNewlineKey,
} from '../terminal/keyboard.js'
import { parseMouseInput } from '../terminal/mouse-input.js'

/** Whether a key belongs to a message that the user was typing, and not to the screen that took its place. */
export const MessageKeys = createContext<(input: string, key: Key) => boolean>(() => false)

/**
 * Everything the terminal sends: keys, typed text, and its mouse reports. Ink hands a report of a move, a click, or
 * the wheel to every handler as if it were typed, so only a screen that follows the mouse itself asks for this.
 */
export const useTerminalInput = (
  handler: (input: string, key: Key) => void,
  options?: { isActive?: boolean }
): void => {
  const { stdout } = useStdout()
  const belongsToMessage = useContext(MessageKeys)
  useInkInput((input, key) => {
    if (key.return && key.shift) setProtocolSupported()
    dropUnusableProtocol(input, key, stdout)
    const resolved = resolveControlAlias(input, key)
    if (!belongsToMessage(resolved.character, resolved.key)) handler(resolved.character, resolved.key)
  }, options)
}

/**
 * Keys and typed text, without the mouse reports of the terminal. A handler that takes typing would otherwise type
 * each report into its field, as `[<35;50;20M`, whenever the mouse moves or scrolls.
 */
export const useInput = (handler: (input: string, key: Key) => void, options?: { isActive?: boolean }): void =>
  useTerminalInput((input, key) => {
    if (!parseMouseInput(input)) handler(input, key)
  }, options)

/** The newline key to name in hints, kept current as the CLI learns what the terminal reports. */
export const useNewlineKey = (): string => useSyncExternalStore(subscribeNewlineKey, newlineKeyLabel, newlineKeyLabel)
