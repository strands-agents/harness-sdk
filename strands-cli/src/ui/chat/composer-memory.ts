import type { Key } from '#ink'
import type { ChatAttachment, ChatInput, LoadedFile } from '../../agent/types.js'
import {
  emptyEditor,
  fileMarker,
  fileMarkers,
  insertFileMarker,
  reduceInputSequence,
  type EditorState,
} from '../../terminal/composer.js'
import { normalizeLineBreaks, sanitizeTerminalText } from '../../terminal/text.js'
import { checkAttachmentLimits } from './attachments.js'
import type { ChatControllerApi, QueuedMessage } from './types.js'
import { performance } from 'node:perf_hooks'
import { isNewlineKey } from '../../terminal/keyboard.js'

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

export interface ComposerDraft {
  editor: EditorState
  /** The queued message that is in the box to be edited, and the draft that comes back after it. */
  editing?: { id: string; draft: EditorState } | undefined
}

/**
 * What the user has typed. It outlives the chat screen, which closes for `/setup` and for the question about the
 * project's MCP configuration, and the agent, which a reload replaces.
 */
export class ComposerMemory implements ComposerDraft {
  /** The chat and the conversation that `editor` was typed in. */
  chat: ChatControllerApi | undefined
  conversationId: string | undefined
  editor = emptyEditor()
  /** The drafts of the conversations that are not on screen. */
  readonly drafts = new Map<string | undefined, ComposerDraft>()
  editing: ComposerDraft['editing']
  /** Knows whether the user was typing when a question opened. */
  readonly guard = new TypingGuard()
  /** Every file that a message got, also for its return from the history or the queue. The markers in a text name its files. */
  private readonly _files = new Map<string, ChatAttachment>()
  private _restore: ((messages: readonly QueuedMessage[]) => void) | undefined
  private _returned: QueuedMessage[] = []

  type(character: string, key: Key): void {
    this.editor = reduceInputSequence(this.editor, normalizeLineBreaks(character), key, 'idle').state
  }

  filesIn(text: string): ChatAttachment[] {
    return fileMarkers(text).flatMap((marker) => this._files.get(marker) ?? [])
  }

  message(text: string): ChatInput {
    const attachments = this.filesIn(text)
    return attachments.length > 0 ? { text, attachments } : text
  }

  /**
   * Puts files at the cursor. One that the message already has is read again and keeps its marker. New images get
   * numbers after those in `sent`, the messages of the conversation.
   */
  insertFiles(files: readonly LoadedFile[], sent: readonly string[] = []): void {
    const present = this.filesIn(this.editor.input)
    const paths = new Set(files.map(({ path }) => path))
    checkAttachmentLimits([...present.filter(({ path }) => !paths.has(path)), ...files])
    for (const file of files) {
      const marker = present.find(({ path }) => path === file.path)?.marker ?? this._newMarker(file, sent)
      this._files.set(marker, { ...file, marker })
      this.editor = insertFileMarker(this.editor, marker)
    }
  }

  private _newMarker({ kind, name }: LoadedFile, sent: readonly string[]): string {
    if (kind === 'document') return fileMarker(this._files.size, name)
    const { history, draft, input } = this.editor
    const texts = [...sent, ...history, draft, input, this.editing?.draft.input].join('\n')
    const last = Math.max(0, ...Array.from(texts.matchAll(/\[Image #(\d+)\]/gu), ([, number]) => Number(number)))
    return fileMarker(this._files.size, `Image #${last + 1}`)
  }

  questionOpened(): void {
    this.guard.questionOpened(this.editor.input !== '')
  }

  /** Puts unsent messages back in the message box, now or when the chat is next on screen. */
  giveBack(messages: readonly QueuedMessage[]): void {
    if (messages.length === 0) return
    if (this._restore) this._restore(messages)
    else this._returned.push(...messages)
  }

  onReturn(restore: (messages: readonly QueuedMessage[]) => void): () => void {
    this._restore = restore
    this.giveBack(this._returned.splice(0))
    return () => {
      if (this._restore === restore) this._restore = undefined
    }
  }
}
