/**
 * Mailbox backing peer-to-peer messaging inside an agent team.
 *
 * Every member owns one inbox. A send appends to the recipient's inbox and resolves anyone
 * waiting on it; a read drains the inbox so each message is delivered exactly once.
 */

/**
 * What a message is for. `message` is free-form peer traffic; the rest are protocol messages the
 * team machinery writes on a member's behalf.
 */
export type TeamMessageKind = 'message' | 'idle' | 'error' | 'interrupt' | 'shutdownRequest' | 'shutdown'

/** One delivered message. */
export interface TeamMessage {
  /** Member name that sent it. */
  from: string
  /** Member name it was addressed to. */
  to: string
  /** What the message is for. */
  kind: TeamMessageKind
  /** Body the recipient reads. */
  text: string
}

/**
 * Per-member message queues with wake-up support.
 *
 * A member must be registered before it can be addressed, so a typo in a recipient name is an
 * error at send time rather than a message that silently goes nowhere.
 *
 * @internal
 */
export class Mailbox {
  private readonly _inboxes = new Map<string, TeamMessage[]>()
  private readonly _waiters = new Map<string, Set<() => void>>()

  /** Opens an inbox for `name`. No-op if one is already open. */
  register(name: string): void {
    if (!this._inboxes.has(name)) this._inboxes.set(name, [])
  }

  /** Closes `name`'s inbox, dropping undelivered messages and releasing its waiters. */
  unregister(name: string): void {
    this._inboxes.delete(name)
    this._release(name)
  }

  /** Whether `name` has an open inbox. */
  has(name: string): boolean {
    return this._inboxes.has(name)
  }

  /**
   * Appends a message to the recipient's inbox and wakes anything waiting on it.
   *
   * @throws Error if the recipient has no open inbox.
   */
  post(message: TeamMessage): void {
    const inbox = this._inboxes.get(message.to)
    if (!inbox) {
      throw new Error(`recipient=<${message.to}> | not a member of this team`)
    }
    inbox.push(message)
    this._release(message.to)
  }

  /** Removes and returns everything in `name`'s inbox. */
  drain(name: string): TeamMessage[] {
    const inbox = this._inboxes.get(name)
    if (!inbox?.length) return []
    return inbox.splice(0, inbox.length)
  }

  /** How many messages are waiting for `name`. */
  pending(name: string): number {
    return this._inboxes.get(name)?.length ?? 0
  }

  /**
   * Resolves once `name` has mail, its inbox closes, or `cancelSignal` aborts. Returns
   * immediately when mail is already waiting.
   */
  async wait(name: string, cancelSignal?: AbortSignal): Promise<void> {
    if (this.pending(name) > 0 || !this._inboxes.has(name) || cancelSignal?.aborted) return

    await new Promise<void>((resolve) => {
      const waiters = this._waiters.get(name) ?? new Set()
      this._waiters.set(name, waiters)
      const wake = (): void => {
        waiters.delete(wake)
        cancelSignal?.removeEventListener('abort', wake)
        resolve()
      }
      waiters.add(wake)
      cancelSignal?.addEventListener('abort', wake, { once: true })
    })
  }

  private _release(name: string): void {
    const waiters = this._waiters.get(name)
    if (!waiters) return
    this._waiters.delete(name)
    for (const wake of [...waiters]) wake()
  }
}
