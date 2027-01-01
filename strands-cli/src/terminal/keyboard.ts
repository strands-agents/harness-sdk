import type { Key } from '#ink'

/** Asks for the kitty keyboard protocol flags; only terminals that implement the protocol answer. */
export const KEYBOARD_QUERY = '\u001b[?u'
/**
 * Reports modified keys such as Shift+Enter distinctly (1), with the key's position on a PC-101 keyboard (4) so that
 * shortcuts work on non-Latin layouts. Terminals without the protocol ignore both sequences.
 */
const PUSH_KEYBOARD_PROTOCOL = '\u001b[>5u'
export const POP_KEYBOARD_PROTOCOL = '\u001b[<u'
/**
 * The older request of xterm for Shift+Enter, which WezTerm follows by default and tmux when its `extended-keys` option
 * is on. A terminal that does not know it can take it for underlined text, so each form ends with a style reset.
 */
const MODIFY_OTHER_KEYS = { enable: '\u001b[>4;1m\u001b[m', disable: '\u001b[>4m\u001b[m' } as const

let protocolSupported = false
let protocol: 'off' | 'on' | 'unusable' = 'off'
const listeners = new Set<() => void>()

/** Reports changes to `newlineKeyLabel`, since a terminal can answer after the first frame, as over a slow SSH link. */
export function subscribeNewlineKey(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function resetKeyboardSupport(): void {
  protocolSupported = false
  protocol = 'off'
}

/** The terminal said that it reports Shift+Enter, or did. */
export function setProtocolSupported(): void {
  if (protocolSupported) return
  protocolSupported = true
  for (const listener of listeners) listener()
}

export function pushKeyboardProtocol(): string {
  if (protocol === 'unusable') return ''
  protocol = 'on'
  return PUSH_KEYBOARD_PROTOCOL + MODIFY_OTHER_KEYS.enable
}

export function popKeyboardProtocol(): string {
  if (protocol !== 'on') return ''
  protocol = 'off'
  return POP_KEYBOARD_PROTOCOL + MODIFY_OTHER_KEYS.disable
}

/** These follow the older request without a setting, but do not say so. In tmux, the variable of xterm can be stale. */
const modifiesOtherKeys = (): boolean => {
  const { TERM_PROGRAM, TMUX, XTERM_VERSION } = process.env
  return !TMUX && (TERM_PROGRAM === 'WezTerm' || Boolean(XTERM_VERSION))
}

/**
 * Some terminals, such as Alacritty, report Ctrl with a non-Latin letter but not the key's position, so no shortcut
 * can be recognized. Without the protocol they send the control character, so it stays off for the rest of the run.
 */
export function dropUnusableProtocol(
  character: string,
  key: Pick<Key, 'ctrl'>,
  output: { write(value: string): unknown }
): void {
  if (protocol !== 'on' || !key.ctrl || !/^(?!\p{Script=Latin})[\p{L}\p{M}]$/u.test(character)) return
  output.write(popKeyboardProtocol())
  protocol = 'unusable'
  for (const listener of listeners) listener()
}

/** The newline key to name in hints. Where a terminal cannot report Shift+Enter, pressing it sends the message. */
export function newlineKeyLabel(): string {
  if (protocol === 'on' && (protocolSupported || modifiesOtherKeys())) return 'Shift+Enter'
  if (keepsAltEnter()) return 'Ctrl+J'
  // Other terminals may keep the chord too, so the key that always works is named beside it.
  return process.platform === 'darwin' ? 'Option+Enter/Ctrl+J' : 'Alt+Enter/Ctrl+J'
}

/** The one key of a `newlineKeyLabel` that fits a narrow hint. */
export const shortNewlineKey = (label: string): string => (label === 'Shift+Enter' ? label : 'Ctrl+J')

/** Apple's Terminal needs a setting for Option as Meta; the others bind Alt+Enter to full screen by default. */
function keepsAltEnter(): boolean {
  const { TERM_PROGRAM, WT_SESSION, XTERM_VERSION } = process.env
  return TERM_PROGRAM === 'Apple_Terminal' || TERM_PROGRAM === 'WezTerm' || Boolean(WT_SESSION || XTERM_VERSION)
}

/** Ctrl+J is a line feed by the time it gets here; see `resolveControlAlias`. */
export function isNewlineKey(character: string, key: Partial<Key>): boolean {
  return key.return ? Boolean(key.shift || key.meta) : character === '\n'
}

const CONTROL_ALIASES: Record<string, Partial<Key>> = {
  '[': { escape: true },
  h: { backspace: true },
  i: { tab: true },
  m: { return: true },
}

/** The key that a control character stands for, which the kitty protocol reports as Ctrl and a letter instead. */
export function resolveControlAlias(character: string, key: Key): { character: string; key: Key } {
  // Single-line fields drop line feeds, so no Ctrl+J chord may reach them as a letter.
  if (key.ctrl && character === 'j') {
    return { character: '\n', key: { ...key, ctrl: false, shift: false, meta: false, super: false } }
  }
  const alias = key.ctrl && !key.shift && !key.meta && !key.super ? CONTROL_ALIASES[character] : undefined
  return alias ? { character: '', key: { ...key, ctrl: false, ...alias } } : { character, key }
}
