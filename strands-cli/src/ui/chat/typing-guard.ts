import type { Key } from '#ink'
import { performance } from 'node:perf_hooks'

import { isNewlineKey } from '../../terminal/keyboard.js'
import { sanitizeTerminalText } from '../../terminal/text.js'

/** How long after typed text an Enter still belongs to the text. */
const TYPING_MS = 1_000
/** A held key repeats after a pause, which depends on the system, and then much faster than anybody presses it. */
const FIRST_REPEAT_MS = 700
const REPEAT_MS = 150
/** A question that opens this soon after an answer was already waiting. Nobody can turn back to the message sooner. */
const EXPECTED_MS = 300

const CONTROL_KEYS = ['ctrl', 'meta', 'super', 'return', 'escape', 'tab'] as const

/** Whether a key changes the text of a message. */
export function isTypedText(character: string, key: Partial<Key>): boolean {
  if (isNewlineKey(character, key) || key.backspace || key.delete) return true
  return !CONTROL_KEYS.some((name) => key[name]) && sanitizeTerminalText(character) !== ''
}

/**
 * Keeps an Enter that was meant for the message box from answering a permission question that opened while the user
 * typed. Text typed since then still belongs to the message.
 */
export class TypingGuard {
  private _until = -Infinity
  private _answered = -Infinity
  private _typedOver = false
  private _entered = -Infinity
  private _repeat = false

  constructor(private readonly _now: () => number = () => performance.now()) {}

  /** Whether the user still types as they did when a panel opened over the message, and may not have seen it. */
  typingOn(): boolean {
    this._typedOver &&= this.typing
    return this._typedOver
  }

  panelOpened(): void {
    this._typedOver = this.typing
  }

  /** Whether the user typed so recently that a letter still belongs to the message. */
  get typing(): boolean {
    return this._now() < this._until
  }

  questionOpened(drafting: boolean): void {
    if (drafting && this._now() - this._answered > EXPECTED_MS) this._hold(TYPING_MS)
  }

  typed(): void {
    this._hold(TYPING_MS)
  }

  /** The text typed so far was used, so the next Enter is a new decision. */
  textUsed(): void {
    this._until = -Infinity
  }

  /** Hears of every key, because an Enter can be held since before the question opened. */
  pressed(enter: boolean): void {
    const pause = enter ? this._now() - this._entered : Infinity
    this._repeat = pause < (this._repeat ? REPEAT_MS : FIRST_REPEAT_MS)
    this._entered = enter ? this._now() : -Infinity
  }

  /** Why the pressed Enter does not answer the open question. `undefined` if it does. */
  refusal(): string | undefined {
    if (this.typing) return 'You were typing. Press Enter again.'
    if (this._repeat && this._now() - this._entered < REPEAT_MS) {
      this._entered = this._now()
      return 'Press Enter again to choose.'
    }
    this._answered = this._now()
    return undefined
  }

  private _hold(duration: number): void {
    this._until = Math.max(this._until, this._now() + duration)
  }
}
