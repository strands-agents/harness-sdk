import type { Key } from '#ink'

import type { ChatAttachment } from '../../agent/types.js'
import { emptyEditor, reduceInputSequence, type EditorState } from '../../terminal/composer.js'
import { normalizeLineBreaks } from '../../terminal/text.js'
import type { ChatControllerApi, QueuedMessage } from './types.js'
import { TypingGuard } from './typing-guard.js'

export interface ComposerDraft {
  editor: EditorState
  attachments: readonly ChatAttachment[]
}

/**
 * What the user has typed. It outlives the chat screen, which closes for `/setup` and for the question about the
 * project's MCP configuration, and the agent, which a reload replaces.
 */
export class ComposerMemory implements ComposerDraft {
  /** The chat and the conversation that `editor` and `attachments` were typed in. */
  chat: ChatControllerApi | undefined
  conversationId: string | undefined
  editor = emptyEditor()
  attachments: readonly ChatAttachment[] = []
  /** The drafts of the conversations that are not on screen. */
  readonly drafts = new Map<string | undefined, ComposerDraft>()
  /** The queued message that is in the box to be edited, its queued text, and the draft that comes back after it. */
  editing: { id: string; prompt: string; draft: EditorState } | undefined
  /** Knows whether the user was typing when a question opened. */
  readonly guard = new TypingGuard()
  private _restore: ((messages: readonly QueuedMessage[]) => void) | undefined
  private _returned: QueuedMessage[] = []

  type(character: string, key: Key): void {
    this.editor = reduceInputSequence(this.editor, normalizeLineBreaks(character), key, 'idle').state
  }

  questionOpened(): void {
    this.guard.questionOpened(this.editor.input !== '' || this.attachments.length > 0)
  }

  /** Puts unsent messages back in the message box, now or when the chat is next on screen. */
  giveBack(messages: readonly QueuedMessage[]): void {
    if (messages.length === 0) return
    if (this._restore) this._restore(messages)
    else this._returned.push(...messages)
  }

  /** The messages that can be sent now. One that the user still edits comes back to the box instead. */
  readyToSend(messages: readonly QueuedMessage[]): readonly QueuedMessage[] {
    const editing = this.editing?.id
    this.giveBack(messages.filter(({ id }) => id === editing))
    return messages.filter(({ id }) => id !== editing)
  }

  onReturn(restore: (messages: readonly QueuedMessage[]) => void): () => void {
    this._restore = restore
    this.giveBack(this._returned.splice(0))
    return () => {
      if (this._restore === restore) this._restore = undefined
    }
  }
}
