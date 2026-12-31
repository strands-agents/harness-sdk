import { isEqualWith, isPlainObject } from 'es-toolkit/predicate'
import { IdempotencyAbortedError } from '../errors.js'
import type { AgentResult } from '../types/agent.js'

/** Tracks the outcome shared with retries of an active request. @internal */
export class InflightInvocation {
  outcome?: { result: AgentResult } | { error: unknown }
  finish!: () => void
  private readonly _done = new Promise<void>((resolve) => {
    this.finish = resolve
  })

  constructor(private readonly _token: unknown) {}

  matches(token: unknown): boolean {
    return isEqualWith(this._token, token, compareTokenValues)
  }

  async wait(): Promise<AgentResult> {
    await this._done
    if (!this.outcome) throw new IdempotencyAbortedError()
    if ('error' in this.outcome) throw this.outcome.error
    return this.outcome.result
  }
}

function compareTokenValues(left: unknown, right: unknown): boolean | undefined {
  // Python's numeric types compare by value, including bool and arbitrarily large integers.
  if (isNumeric(left) && isNumeric(right)) return left == right
  // A class instance can hold private state that a structural comparison cannot see.
  if (Object.prototype.toString.call(left) === '[object Object]' && !isPlainObject(left)) return left === right
  if (left instanceof DataView && right instanceof DataView) {
    const leftBytes = new Uint8Array(left.buffer, left.byteOffset, left.byteLength)
    const rightBytes = new Uint8Array(right.buffer, right.byteOffset, right.byteLength)
    return leftBytes.length === rightBytes.length && leftBytes.every((byte, index) => byte === rightBytes[index])
  }
  return undefined
}

function isNumeric(value: unknown): value is number | bigint | boolean {
  return typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean'
}
