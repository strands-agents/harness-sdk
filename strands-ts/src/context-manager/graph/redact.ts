/**
 * Secret filter for text the graph derives from content: tags, quoted lines, descriptions.
 *
 * The rarest identifiers in a tool result are often credentials, and the graph's job is to surface rare identifiers,
 * so everything it quotes passes through here first. Two checks: known key formats, and high-entropy tokens.
 */

/** Shown in place of a redacted value. */
export const REDACTED = '[redacted]'

/** Known credential formats. Each matches the secret itself, not its surroundings. */
const KNOWN_KEYS: readonly RegExp[] = [
  /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g, // AWS access key id
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, // GitHub token
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g, // GitHub fine-grained token
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, // Slack token
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g, // OpenAI / Anthropic key
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, // PEM private key
  /\b(?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s:/@]+:[^\s@]+@/g, // credentials in a URL
]

/** `secret=value`-style assignments: the value is redacted, the name kept. */
const ASSIGNMENT =
  /\b((?:[A-Za-z0-9]+[_-])*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth)[A-Za-z0-9_-]*["']?\s*[:=]\s*["']?)([^\s"',;]{6,})/gi

/** `Authorization: Bearer <token>` and similar. */
const BEARER = /\b(Bearer|Basic|Token)\s+([A-Za-z0-9._~+/=-]{16,})/g

/** Candidate tokens for the entropy check: long runs of key-alphabet characters. */
const KEY_LIKE = /[A-Za-z0-9+/=_-]{20,}/g

/** A path piece between separators: a lowercase, Capitalised, camelCase or UPPER word with up to two trailing digits. */
const PATH_WORD = /^(?:[A-Z]?[a-z]+(?:[A-Z][a-z]{2,})*|[A-Z]+)\d{0,2}$|^\d+$/

/** The start of a file extension, as it follows a path token (`.` is not a key character, so tokens stop before it). */
const FILE_EXTENSION = /^\.\w/

/** Fewest characters in a readable segment that counts towards recognising an absolute path around a random segment. */
const MIN_ANCHOR_LENGTH = 3

/**
 * Whether `token` looks like a generated secret: long, mixing letters and digits, with high Shannon entropy. Hex
 * digests and UUID-free base64 both qualify; identifiers such as `applyDiscountToInvoiceTotal` do not.
 *
 * @param token - One whitespace-free token
 * @returns True when the token should not be quoted
 */
export function isHighEntropy(token: string): boolean {
  if (token.length < 20) return false
  if (!/[0-9]/.test(token) || !/[A-Za-z]/.test(token)) return false
  const isHex = /^[0-9a-f]+$/i.test(token)
  return shannonEntropy(token) >= (isHex ? 3.0 : 4.0)
}

/**
 * Replaces credentials in `text` with {@link REDACTED}.
 *
 * @param text - Content-derived text about to be stored or shown in the graph
 * @returns The text with known key formats, secret assignments, bearer tokens and high-entropy tokens redacted
 */
export function redact(text: string): string {
  let result = text
  for (const pattern of KNOWN_KEYS) result = result.replace(pattern, REDACTED)
  result = result.replace(ASSIGNMENT, (_match, name: string) => `${name}${REDACTED}`)
  result = result.replace(BEARER, (_match, scheme: string) => `${scheme} ${REDACTED}`)
  result = result.replace(KEY_LIKE, (token, offset: number, whole: string) =>
    redactKeyLike(token, FILE_EXTENSION.test(whole.slice(offset + token.length, offset + token.length + 2)))
  )
  return result
}

/**
 * Whether `text` held anything {@link redact} removes. Used to drop a tag outright rather than show a redacted one.
 *
 * @param text - A tag or short quoted string
 * @returns True when redaction would change the text
 */
export function containsSecret(text: string): boolean {
  return redact(text) !== text
}

/**
 * Redacts one candidate token. A token with `/` and no `+` or `=` may be a file path, whose length and mix of letters
 * and digits would otherwise read as a secret. A path whose segments are all readable is kept. An absolute path with a
 * random segment is kept except for that segment, when at least two other segments are readable and a file extension
 * follows. Any other high-entropy token, such as a base64 key containing `/`, is redacted whole.
 *
 * @param token - A candidate token
 * @param hasExtension - Whether the token is directly followed by a file extension such as `.ts`
 */
function redactKeyLike(token: string, hasExtension: boolean): string {
  if (!token.includes('/') || /[+=]/.test(token)) return isHighEntropy(token) ? REDACTED : token
  const segments = token.split('/')
  if (isPath(token, segments, hasExtension)) {
    return segments.map((segment) => (isHighEntropy(segment) ? REDACTED : segment)).join('/')
  }
  const suspect =
    segments.some(isHighEntropy) || isHighEntropy(token) || (countAnchors(segments) < 2 && shannonEntropy(token) >= 4.0)
  return suspect ? REDACTED : token
}

function isPath(token: string, segments: string[], hasExtension: boolean): boolean {
  if (!segments.every((segment) => segment === '' || isHighEntropy(segment) || isReadable(segment))) return false
  if (!segments.some(isHighEntropy)) return true
  return hasExtension && token.startsWith('/') && countAnchors(segments) >= 2
}

function countAnchors(segments: string[]): number {
  return segments.filter(
    (segment) => segment.length >= MIN_ANCHOR_LENGTH && !isHighEntropy(segment) && isReadable(segment)
  ).length
}

function isReadable(segment: string): boolean {
  const words = segment.split(/[_-]/).filter(Boolean)
  return words.length > 0 && words.every((word) => PATH_WORD.test(word))
}

function shannonEntropy(text: string): number {
  const counts = new Map<string, number>()
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1)
  let entropy = 0
  for (const count of counts.values()) {
    const p = count / text.length
    entropy -= p * Math.log2(p)
  }
  return entropy
}
