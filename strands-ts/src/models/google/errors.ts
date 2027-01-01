/**
 * Error handling utilities for the Google model provider.
 *
 * @internal This module is not part of the public API.
 */

import { isFetchNetworkError } from '../../errors.js'
import { logger } from '../../logging/logger.js'

/**
 * Recognized error types from Google GenAI API responses.
 *
 * This union type will expand as more error types are supported
 * (e.g., 'throttling', 'invalidRequest').
 */
export type GoogleErrorType = 'contextOverflow' | 'throttling' | 'network'

/**
 * Configuration for handling a specific error status.
 * If messagePatterns is provided, the error message must match one of the patterns.
 * If messagePatterns is not provided, the status alone triggers the error type.
 */
export interface ErrorStatusConfig {
  type: GoogleErrorType
  messagePatterns?: Set<string>
}

const RETRYABLE_HTTP_CODES: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504])

/**
 * Mapping of Google GenAI API error statuses to error handling configuration.
 * Maps status codes to either direct error types or message-pattern-based detection.
 */
export const ERROR_STATUS_MAP: Record<string, ErrorStatusConfig> = {
  INVALID_ARGUMENT: {
    type: 'contextOverflow',
    messagePatterns: new Set(['exceeds the maximum number of tokens']),
  },
  RESOURCE_EXHAUSTED: {
    type: 'throttling',
  },
  UNAVAILABLE: {
    type: 'throttling',
  },
}

/**
 * Classifies a Google GenAI API error based on status and message patterns.
 * Returns the error type if recognized, undefined otherwise.
 *
 * @param error - The error to classify
 * @returns The error type if recognized, undefined otherwise
 *
 * @internal
 */
export function classifyGoogleError(error: Error): GoogleErrorType | undefined {
  if (isFetchNetworkError(error)) {
    return 'network'
  }

  // A retryable code can arrive with a non-JSON message or a reason-phrase status, so the HTTP code is the reliable signal.
  // Checked by shape because instanceof fails across the @google/genai ESM and CJS builds.
  if (
    error.name === 'ApiError' &&
    'status' in error &&
    typeof error.status === 'number' &&
    RETRYABLE_HTTP_CODES.has(error.status)
  ) {
    return 'throttling'
  }

  if (!error.message) {
    return undefined
  }

  let code: unknown
  let status: string
  let message: string

  try {
    const parsed = JSON.parse(error.message)
    code = parsed?.error?.code
    status = parsed?.error?.status || ''
    message = parsed?.error?.message || ''
  } catch {
    logger.debug(`error_message=<${error.message}> | google genai api returned non-json error`)
    return undefined
  }

  if (typeof code === 'number' && RETRYABLE_HTTP_CODES.has(code)) {
    return 'throttling'
  }

  const config = ERROR_STATUS_MAP[status.toUpperCase()]
  if (!config) {
    return undefined
  }

  // If no message patterns required, status alone determines the error type
  if (!config.messagePatterns) {
    return config.type
  }

  // Check if message matches any of the patterns
  const lowerMessage = message.toLowerCase()
  for (const pattern of config.messagePatterns) {
    if (lowerMessage.includes(pattern)) {
      return config.type
    }
  }

  return undefined
}
