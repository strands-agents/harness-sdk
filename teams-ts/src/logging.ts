/**
 * Minimal logging helper mirroring the SDK's `logger`.
 *
 * The SDK keeps `logger` internal (only `configureLogging` and the `Logger` type are exported), so
 * this package carries its own tiny copy: a console-backed default that emits only warnings and
 * errors.
 */

import type { Logger } from '@strands-agents/sdk'

const defaultLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: (...args: unknown[]) => console.warn(...args),
  error: (...args: unknown[]) => console.error(...args),
}

export let logger: Logger = defaultLogger

/** Replace the logger teams warn through (e.g. to route into a host app's logger). */
export function configureLogging(customLogger: Logger): void {
  logger = customLogger
}

/** The message of a thrown value, whatever was thrown. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
