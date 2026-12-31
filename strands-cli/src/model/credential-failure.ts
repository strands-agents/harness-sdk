import { errorMessage } from '../terminal/text.js'

export const MODEL_CREDENTIAL_FAILURE =
  /credentials?|expiredtoken|security token|(?:token|session) (?:is|has) expired|sso.*expired|authentication method|authentication_error|bearer token|x-api-key|incorrect api key|api key not valid|api key is required|api_key environment variable is missing/i
const EXPIRED = /expired/i
const MISSING_ANTHROPIC_CREDENTIALS = /could not resolve authentication method.*authToken/is

/** The Anthropic client names its own options instead of the environment variable that is missing. */
export const modelErrorMessage = (error: unknown): string => {
  const message = errorMessage(error)
  return MISSING_ANTHROPIC_CREDENTIALS.test(message)
    ? 'Anthropic credentials are missing. Set the ANTHROPIC_API_KEY environment variable, ' +
        'or run "strands --setup" to add a key.'
    : message
}

export const isModelCredentialFailure = (message: string): boolean => MODEL_CREDENTIAL_FAILURE.test(message)

/** Whether a key that the user pastes was rejected, not a login that can be renewed. */
export const isRejectedApiKey = (message: string): boolean =>
  /api[ _-]?key|authentication_error|bearer token/i.test(message)

export const isExpiredModelCredential = (message: string): boolean =>
  isModelCredentialFailure(message) && EXPIRED.test(message)
