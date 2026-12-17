/**
 * web_fetch: fetch a URL and answer a prompt about its content.
 *
 * Fetches the URL, reduces it to text, and asks a small fast model to answer the prompt over that
 * content, returning the answer rather than the raw page so large payloads never reach the main
 * agent's context. The summarizer runs on the same provider as the main agent (see
 * `resolveWebFetchModel` in `models.ts`), so credentials always align.
 *
 * By default the HTTP request runs as `curl` inside the agent's `sandbox` (the same seam `shell` and
 * the file tools use), so a sandbox with network isolation or egress rules covers `web_fetch` too.
 * `transport: 'direct'` opts back into a plain global `fetch` from the harness process. Candidate to
 * port into the core SDK later; keep it minimal and SDK-idiomatic.
 *
 * Redirects are followed by the tool itself, one hop at a time, and each hop goes through the agent's
 * `beforeToolCall` hooks as a `web_fetch` call for the target, so no URL is read that the hooks did not see.
 */

import { Buffer } from 'node:buffer'
import { TextDecoder } from 'node:util'

import {
  Agent,
  type Model,
  type Sandbox,
  TextBlock,
  tool,
  type Tool,
  type ToolContext,
  ToolResultBlock,
} from '@strands-agents/sdk'
import { z } from 'zod'

import { shellOf } from '../sandbox.js'
import type { WebFetchTransport } from '../types/agent.js'
import { afterToolCall, beforeToolCall, type BeforeToolCallOutcome, hookInvoker } from './tool-call-hooks.js'

const USER_AGENT = 'strands-harness/1.0'
const TIMEOUT_SECONDS = 30
const MAX_BYTES = 5 * 1024 * 1024
const MAX_CHARS = 50_000
const CACHE_TTL_MS = 15 * 60 * 1000
// Share of body bytes that decode to U+FFFD above which the body is not shown; random bytes measure ~0.41.
const UNDECODABLE_RATIO = 0.3
/** RFC 6838 type/subtype; anything else from the server stays out of the marker. */
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/
const MAX_REDIRECTS = 5
const MAX_REDIRECT_CHARS = 8192
// The characters RFC 3986 allows anywhere in a URL; anything else (whitespace, quotes, control
// characters, non-ASCII) is rejected before the URL reaches a shell or a socket.
const URL_CHARS = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/

const SUMMARIZER_PROMPT =
  'You answer a request about a single fetched web page. Use only the provided content; if it ' +
  'does not contain the answer, say so plainly. Be concise and factual, and preserve concrete ' +
  'details (names, numbers, quotes, links) relevant to the request.'

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim()
}

/** Return `url` trimmed, or throw unless it is a well-formed http(s) URL. */
function validateUrl(url: string): string {
  url = url.trim()
  if (!URL_CHARS.test(url)) {
    throw new Error(
      'web_fetch URLs may only contain the characters RFC 3986 allows; percent-encode spaces and non-ASCII ' +
        'characters (and punycode the host) and retry.'
    )
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`web_fetch could not parse the URL ${JSON.stringify(url)}.`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`web_fetch only supports http(s) URLs, got ${JSON.stringify(url)}.`)
  }
  // Check the raw authority too: the WHATWG parser silently repairs forms like `https:///host`.
  if (!parsed.hostname || !/^https?:\/\/[^/?#]/i.test(url)) {
    throw new Error(`web_fetch URL has no host: ${JSON.stringify(url)}.`)
  }
  return url
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

function curlCommand(url: string): string {
  // -g keeps `{}`/`[]` in the URL literal; --proto keeps the request on http(s); --no-location stops at a
  // redirect (the tool checks each hop itself) even when a curl config file turns following on; --fail turns
  // HTTP errors into a non-zero exit; -sS keeps curl's own error text on stderr. The body is spooled to a file
  // the shell picks with mktemp (so the path only ever has to make sense inside the sandbox), truncated there,
  // and returned over stdout as base64: ASCII survives the chunked stdout decoding that raw bytes would not,
  // and the charset is applied once here. stdout is the content type and the redirect target (empty unless
  // the response is a redirect), then the base64 body.
  return (
    `f=$(mktemp -t strands-web-fetch.XXXXXX) && ` +
    `curl -sS -g --fail --no-location --proto '=http,https' --max-time ${TIMEOUT_SECONDS} ` +
    `-A ${shellQuote(USER_AGENT)} -o "$f" -w '%{content_type}\\n%{redirect_url}\\n' -- ${shellQuote(url)} ` +
    `&& head -c ${MAX_BYTES} "$f" | base64; s=$?; rm -f "$f"; exit $s`
  )
}

function powershellCurlCommand(url: string): string {
  // The same contract for a sandbox whose shell is PowerShell (the local environment on Windows). `curl.exe`
  // because plain `curl` is an Invoke-WebRequest alias there; the body is truncated and base64-encoded in
  // .NET. Errors are written through the console handle, not PowerShell's own error stream, which is
  // CLIXML-wrapped when stderr is a pipe; the `try` also turns a missing curl.exe into a plain exit 127.
  // `-LiteralPath` because `%TEMP%` may contain wildcard characters.
  const quoted = `'${url.replace(/'/g, "''")}'`
  return [
    '$f = Join-Path ([IO.Path]::GetTempPath()) "strands-web-fetch-$([guid]::NewGuid())"',
    '$s = 127',
    'try {',
    `  curl.exe -sS -g --fail --no-location --proto '=http,https' --max-time ${TIMEOUT_SECONDS} ` +
      `-A '${USER_AGENT}' -o $f --stderr "$f.err" -w '%{content_type}\\n%{redirect_url}\\n' ${quoted}`,
    '  $s = $LASTEXITCODE',
    '  if ($s -eq 0) {',
    '    $in = [IO.File]::OpenRead($f)',
    `    try { $b = (New-Object IO.BinaryReader $in).ReadBytes([Math]::Min($in.Length, ${MAX_BYTES})) }` +
      ' finally { $in.Dispose() }',
    '    [Convert]::ToBase64String($b)',
    '  } elseif (Test-Path -LiteralPath "$f.err") { [Console]::Error.Write([IO.File]::ReadAllText("$f.err")) }',
    '} catch { if ($s -eq 0) { $s = 1 }; [Console]::Error.Write($_.Exception.Message) }',
    'Remove-Item -Force -LiteralPath $f, "$f.err" -ErrorAction SilentlyContinue',
    'exit $s',
  ].join('\n')
}

function decode(data: Uint8Array, contentType: string): string {
  const charset = /charset=["']?([\w.-]+)/i.exec(contentType)?.[1] ?? 'utf-8'
  try {
    return new TextDecoder(charset).decode(data)
  } catch {
    return new TextDecoder().decode(data)
  }
}

/** One response: the page text (a short marker when `binary`), or the target of a redirect. */
type Hop = { text: string; binary: boolean } | { redirect: string }

/** Placeholder when the body contains NUL or largely fails to decode; `undefined` for text. */
function binaryMarker(contentType: string, text: string, size: number): string | undefined {
  let replaced = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0xfffd) replaced++
  }
  if (!text.includes('\u0000') && replaced <= size * UNDECODABLE_RATIO) return undefined
  let mediaType = (contentType.split(';')[0] ?? '').trim().toLowerCase()
  if (!MEDIA_TYPE.test(mediaType)) mediaType = ''
  const kind = mediaType.startsWith('text/') ? 'undecodable' : 'binary'
  // Every transport caps the body at MAX_BYTES, so a capped size is only a lower bound.
  const bytes = size.toLocaleString('en-US')
  const count = size >= MAX_BYTES ? `at least ${bytes}` : bytes
  return `[${kind} ${mediaType || 'content'}, ${count} bytes; not shown]`
}

function toText(data: Uint8Array, contentType: string): Hop {
  const raw = decode(data, contentType)
  const marker = binaryMarker(contentType, raw, data.length)
  if (marker) return { text: marker, binary: true }
  const text = contentType.toLowerCase().includes('html') ? htmlToText(raw) : raw
  return { text: text.slice(0, MAX_CHARS), binary: false }
}

/** Resolve a redirect's `location` against `url`; throws unless the target is a URL `web_fetch` accepts. */
function redirectTarget(location: string, url: string): Hop {
  try {
    // The URL serializer leaves these raw in a query; encode them so the target passes validateUrl.
    const target = validateUrl(new URL(location, url).href.replace(/[\\^`{|}]/g, encodeURIComponent))
    if (target.length <= MAX_REDIRECT_CHARS) return { redirect: target }
  } catch {
    // Reported below.
  }
  throw new Error('it redirects to a location web_fetch cannot fetch.')
}

/** Fetch a validated `url` with `curl` inside `sandbox`; throws when curl fails. */
async function fetchCurl(sandbox: Sandbox, url: string): Promise<Hop> {
  const command = (await shellOf(sandbox)) === 'powershell' ? powershellCurlCommand(url) : curlCommand(url)
  const result = await sandbox.execute(command, { timeout: TIMEOUT_SECONDS + 5 })
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || `curl exited with code ${result.exitCode}`)
  }
  // Two header lines (the content-type line is empty when the header is absent), then the base64 body,
  // which base64(1) may wrap; whitespace is not part of the encoding.
  const [contentType = '', redirectUrl = '', ...body] = result.stdout.split('\n')
  if (redirectUrl.trim()) return redirectTarget(redirectUrl.trim(), url)
  const data = new Uint8Array(Buffer.from(body.join('').replace(/\s+/g, ''), 'base64'))
  return toText(data, contentType.trim())
}

/** Fetch a validated `url` from the harness process with global `fetch` (bypasses the sandbox). */
async function fetchDirect(url: string): Promise<Hop> {
  let response: Response
  try {
    response = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_SECONDS * 1000),
    })
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new Error(`web_fetch gave up after ${TIMEOUT_SECONDS}s.`, { cause: err })
    }
    throw err
  }
  const location = response.headers.get('location')
  if (response.status >= 300 && response.status < 400 && location) {
    await response.body?.cancel()
    // Header bytes arrive decoded as latin-1; percent-encoding the high ones keeps them as the server sent them.
    return redirectTarget(
      location.replace(/[\x80-\xff]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
      url
    )
  }
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`)
  }
  return toText(await readCapped(response), response.headers.get('content-type') ?? '')
}

/** Read at most `MAX_BYTES` of the (decoded) body, then cancel the stream rather than buffering the rest. */
async function readCapped(response: Response): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (size < MAX_BYTES) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    size += value.byteLength
  }
  if (size >= MAX_BYTES) await reader.cancel()
  const data = new Uint8Array(Math.min(size, MAX_BYTES))
  let offset = 0
  for (const chunk of chunks) {
    const slice = chunk.subarray(0, Math.min(chunk.byteLength, data.byteLength - offset))
    data.set(slice, offset)
    offset += slice.byteLength
    if (offset >= data.byteLength) break
  }
  return data
}

async function fetchHop(sandbox: Sandbox, url: string, transport: WebFetchTransport): Promise<Hop> {
  url = validateUrl(url)
  return transport === 'curl' ? fetchCurl(sandbox, url) : fetchDirect(url)
}

/**
 * Run redirect hop `hop` to `target` through the agent's tool-call hooks as a `web_fetch` call for the
 * target, with a matching `afterToolCall`. Returns the URL to fetch next; throws when the hop is refused.
 */
async function checkRedirect(
  context: ToolContext,
  webFetch: Tool,
  requested: string,
  target: string,
  hop: number
): Promise<string> {
  const { agent, toolUse, invocationState, cancelSignal } = context
  const hooks = hookInvoker(agent, toolUse.name)
  const hopUse = {
    toolUseId: `${toolUse.toolUseId}-redirect-${hop}`,
    name: toolUse.name,
    input: { ...(toolUse.input as object), url: target },
  }
  let outcome: BeforeToolCallOutcome | undefined
  let refusal: string | undefined
  try {
    // A copy, so hooks that edit the call in place leave `hopUse` for `afterToolCall` as it was.
    outcome = await beforeToolCall(
      agent,
      hooks,
      globalThis.structuredClone(hopUse),
      webFetch,
      invocationState,
      cancelSignal
    )
  } catch (err) {
    refusal = err instanceof Error ? err.message : String(err)
  }
  if (outcome?.type === 'approval') {
    refusal =
      `it redirects to ${target}, which needs approval that web_fetch cannot ask for during a call. ` +
      'Call web_fetch with that URL to read it.'
  } else if (outcome?.type === 'cancelled') {
    refusal = `the call was cancelled before following the redirect to ${target}.`
  } else if (outcome?.type === 'denied') {
    refusal = `it redirects to ${target}, which was refused: ${outcome.reason ?? 'a hook cancelled the call'}`
  }
  const result = new ToolResultBlock({
    toolUseId: hopUse.toolUseId,
    status: refusal === undefined ? 'success' : 'error',
    content: [
      new TextBlock(
        refusal === undefined ? `Following the redirect to ${target}.` : `Failed to fetch ${requested}: ${refusal}`
      ),
    ],
  })
  await afterToolCall(agent, hooks, hopUse, webFetch, result, invocationState)
  if (outcome?.type !== 'proceed') throw new Error(refusal)
  const next = (outcome.event.toolUse.input as { url?: unknown }).url
  return typeof next === 'string' ? next : target
}

/** Options for {@link makeWebFetch}. */
export interface MakeWebFetchOptions {
  /** The summarizer that answers the prompt over the fetched page. */
  model: Model
  /** `'curl'` runs inside the agent's sandbox (the default); `'direct'` fetches from the harness process. */
  transport?: WebFetchTransport | undefined
}

/** Build a `web_fetch` tool whose summarizer answers over the fetched page using `model`. */
export function makeWebFetch({ model, transport = 'curl' }: MakeWebFetchOptions): Tool {
  if (transport !== 'curl' && transport !== 'direct') {
    throw new Error(`web_fetch transport must be 'curl' or 'direct', got ${JSON.stringify(transport)}.`)
  }
  const cache = new Map<string, { expires: number; hop: Hop }>()

  const webFetch: Tool = tool({
    name: 'web_fetch',
    description:
      'Fetch a URL and answer a prompt about its content. Performs an HTTP GET, reduces the ' +
      'response to text, and asks a small fast model to answer the prompt using only that content, ' +
      'returning the answer rather than the raw page so large pages do not flood the conversation. ' +
      'Fetched content is cached for 15 minutes, so repeated fetches of the same URL are fast while ' +
      'each prompt is answered fresh. A binary or undecodable response (an image, a PDF) comes back as a ' +
      'short marker such as `[binary image/png, 48,213 bytes; not shown]`. Redirects are followed, up to 5, and each one is checked like a new ' +
      'web_fetch call.',
    inputSchema: z.object({
      url: z.string().describe('The http(s) URL to fetch.'),
      prompt: z
        .string()
        .optional()
        .describe(
          'What to extract from or answer about the fetched content. Leave empty to get the ' +
            'whole page content back verbatim instead of a model-generated answer.'
        ),
    }),
    callback: async (input, context) => {
      if (!context) throw new Error('Tool context is required for web_fetch.')
      let url = input.url
      let text: string
      let binary: boolean
      try {
        for (let hops = 0; ; hops++) {
          const cached = cache.get(url)
          let hop: Hop
          if (cached && cached.expires > Date.now()) {
            hop = cached.hop
          } else {
            hop = await fetchHop(context.agent.sandbox, url, transport)
            cache.set(url, { expires: Date.now() + CACHE_TTL_MS, hop })
          }
          if ('text' in hop) {
            ;({ text, binary } = hop)
            break
          }
          if (hops === MAX_REDIRECTS) {
            throw new Error(`it redirects more than ${MAX_REDIRECTS} times; the last redirect was to ${hop.redirect}.`)
          }
          url = await checkRedirect(context, webFetch, input.url, hop.redirect, hops + 1)
        }
      } catch (err) {
        return `Failed to fetch ${input.url}: ${err instanceof Error ? err.message : String(err)}`
      }

      if (binary || !input.prompt?.trim()) {
        return text
      }

      const summarizer = new Agent({ model, systemPrompt: SUMMARIZER_PROMPT, printer: false })
      const result = await summarizer.invoke(
        `Fetched URL: ${url}\n\nRequest: ${input.prompt}\n\n--- Content ---\n${text}`
      )
      return result.toString()
    },
  })
  return webFetch
}
