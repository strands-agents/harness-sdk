/**
 * Keeps every request of an A2A client on the origin of its agent card, on both `@a2a-js/sdk` majors.
 *
 * The credentials of a client factory (an `Authorization` or `x-api-key` header added by its fetch) are
 * for the endpoint the card was fetched from. A card can still name an interface on another host, and a
 * server can redirect there: `fetch` drops only `Authorization` on a cross-origin redirect and keeps every
 * other header. So the card's interfaces on another origin are skipped, and the fetch of the card resolver
 * and of the transport follows a redirect only on the card's origin. An origin is the scheme, the
 * normalized host and the effective port, as `URL.origin` gives them.
 *
 * The same fetch withholds the body of an HTTP error that is not an A2A error, which the SDK would put
 * in the error message the model reads: a proxy's or gateway's page is not for the model.
 *
 * @internal
 */

import { logger } from '../logging/logger.js'

/** The redirect limit of the fetch standard. */
const MAX_REDIRECTS = 20

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

/** The headers that describe a request body, which the fetch standard drops when a redirect drops the body. */
const BODY_HEADERS = ['content-encoding', 'content-language', 'content-location', 'content-type'] as const

const WITHHELD_BODY = '(response body withheld)'

/** The type of `fetch`, as the SDK's `fetchImpl` options take it. */
export type Fetch = typeof globalThis.fetch

/**
 * The origin requests may go to: that of the card URL, `cardPath` resolved against `url` as the SDK resolves it.
 *
 * Only an HTTP or HTTPS card URL without credentials has one. Any other URL is refused here, before a request,
 * rather than read through `URL.origin`, whose value for other schemes differs by runtime (`null` in Node,
 * `file://` in Chromium for a `file:` URL).
 *
 * @param url - The agent's base URL
 * @param cardPath - The configured card path, if any
 * @returns The origin
 * @throws TypeError when the card URL is malformed
 * @throws Error when the card URL is not HTTP or HTTPS, or carries credentials
 */
export function cardOrigin(url: string, cardPath?: string): string {
  const base = new URL(url)
  // A path cannot be resolved against an opaque URL such as `data:`, so the base is checked first.
  const cardUrl = isOnOrigin(base, base.origin) ? new URL(cardPath ?? '', base) : base
  if (!isOnOrigin(cardUrl, cardUrl.origin)) {
    throw new Error('The A2A agent card URL must be an HTTP or HTTPS URL without credentials')
  }
  return cardUrl.origin
}

/**
 * Whether `url` is an HTTP or HTTPS URL on `origin`, without credentials of its own.
 *
 * @param url - The URL to check, from a card or a `Location` header
 * @param origin - The origin from {@link cardOrigin}
 * @returns Whether a request may go to `url`
 */
export function isOnOrigin(url: unknown, origin: string): boolean {
  if (typeof url !== 'string' && !(url instanceof URL)) return false
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  return (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    parsed.username === '' &&
    parsed.password === '' &&
    parsed.origin === origin
  )
}

/**
 * The interfaces of a card that are on `origin`, logging the ones skipped.
 *
 * @param interfaces - The card's interfaces
 * @param origin - The origin from {@link cardOrigin}
 * @returns The interfaces on `origin`
 * @throws Error when the card lists interfaces and none is on `origin`
 */
export function interfacesOnOrigin<T extends { readonly url: string }>(
  interfaces: readonly T[],
  origin: string,
  bindingOf: (entry: T) => string
): T[] {
  const kept = interfaces.filter((entry) => {
    if (isOnOrigin(entry.url, origin)) return true
    logger.warn(
      `protocol=<${bindingOf(entry)}>, trusted_origin=<${origin}> | skipping an agent card interface that is not on the card's origin`
    )
    return false
  })
  if (interfaces.length > 0 && kept.length === 0) {
    throw new Error(`Agent card lists no interface on ${origin}; interfaces on another origin are not used`)
  }
  return kept
}

/**
 * Wraps `inner` (the global `fetch` when undefined) so that a request reaches only `origin`: a request to
 * another origin is refused before it is sent, a redirect is followed only on `origin`, and the body of an
 * HTTP error that is not an A2A error is withheld.
 *
 * A runtime that hides redirects from `fetch` (a browser gives an `opaqueredirect` response) cannot have
 * them checked, so a redirect fails there even on `origin`.
 *
 * @param inner - The fetch to wrap; called with the same arguments, and `redirect: 'manual'`
 * @param origin - The origin from {@link cardOrigin}
 * @returns The wrapped fetch
 */
export function sameOriginFetch(inner: Fetch | undefined, origin: string): Fetch {
  return async (input, init) => {
    if (typeof input !== 'string' && !(input instanceof URL)) {
      // shortcut: the SDK passes a string or a URL; a Request would need its body cloned for each redirect.
      throw new TypeError('A2A requests must be made with a URL, not a Request')
    }
    let url = String(input)
    let request: RequestInit = { ...init, redirect: 'manual' }
    for (let redirects = 0; ; redirects++) {
      if (!isOnOrigin(url, origin)) {
        logger.warn(`trusted_origin=<${origin}> | refusing an A2A request to another origin`)
        throw new Error(`A2A request refused: it is not on the agent card's origin ${origin}`)
      }
      const response = await (inner ?? globalThis.fetch)(url, request)
      if (response.type === 'opaqueredirect') {
        throw new Error(`A2A request redirected, and this runtime does not expose where; the redirect is not followed`)
      }
      const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get('location') : null
      if (location === null) {
        return response.ok ? response : withholdNonA2ABody(response)
      }
      await response.body?.cancel()
      if (redirects === MAX_REDIRECTS) {
        throw new Error(`A2A request redirected more than ${MAX_REDIRECTS} times`)
      }
      try {
        url = new URL(location, url).href
      } catch (cause) {
        throw new Error('A2A request redirected to a malformed URL', { cause })
      }
      request = redirected(request, response.status)
    }
  }
}

/**
 * The request a redirect leads to, by the fetch standard: a 303, or a 301 or 302 of a POST, becomes a GET
 * without a body. A 307 or 308 repeats the request, whose body the SDK always sends as a string.
 */
function redirected(request: RequestInit, status: number): RequestInit {
  const method = (request.method ?? 'GET').toUpperCase()
  const toGet = status === 303 ? method !== 'GET' && method !== 'HEAD' : status <= 302 && method === 'POST'
  if (!toGet) return request
  const headers = new Headers(request.headers)
  for (const name of BODY_HEADERS) headers.delete(name)
  return { ...request, method: 'GET', headers, body: null }
}

/** `response` with its body replaced by a marker, unless the body is an A2A error the SDK maps. */
async function withholdNonA2ABody(response: Response): Promise<Response> {
  const text = await response.text()
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.delete('content-encoding')
  return new Response(isA2AErrorBody(text) ? text : WITHHELD_BODY, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * Whether `text` is an A2A error: a JSON-RPC error, a 1.x HTTP+JSON `{ error: { code } }`, or a 0.3 HTTP+JSON
 * `{ code }`, each with a numeric code.
 */
function isA2AErrorBody(text: string): boolean {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return false
  }
  if (!isRecord(body)) return false
  return isRecord(body.error) ? typeof body.error.code === 'number' : typeof body.code === 'number'
}

/**
 * Makes the transport of `client` use {@link sameOriginFetch}. The SDK transports of both majors call
 * `customFetchImpl`, or the global `fetch` when it is unset; a transport the SDK wraps for a tenant is
 * reached through `base`. A transport of another kind is left as it is.
 *
 * @param client - A client the SDK created, before any request is made with it
 * @param origin - The origin from {@link cardOrigin}
 */
export function keepTransportOnOrigin(client: unknown, origin: string): void {
  let transport = isRecord(client) ? client.transport : undefined
  while (isRecord(transport)) {
    if (Object.hasOwn(transport, 'customFetchImpl')) {
      transport.customFetchImpl = sameOriginFetch(transport.customFetchImpl as Fetch | undefined, origin)
      return
    }
    transport = transport.base
  }
}

/**
 * A card resolver like `resolver`, whose fetch is wrapped by {@link sameOriginFetch}. Only the SDK's own
 * resolver class is rebuilt, from its public options; another resolver is returned as it is.
 *
 * @param resolver - The resolver of the client factory
 * @param SdkResolver - The SDK's `DefaultAgentCardResolver`
 * @param origin - The origin from {@link cardOrigin}
 * @returns The resolver to fetch the card with
 */
export function sameOriginResolver<R extends object>(
  resolver: R,
  SdkResolver: new (options?: { fetchImpl?: Fetch }) => R,
  origin: string
): R {
  if (resolver.constructor !== SdkResolver) return resolver
  const options = (resolver as { readonly options?: { readonly fetchImpl?: Fetch } }).options
  return new SdkResolver({ ...options, fetchImpl: sameOriginFetch(options?.fetchImpl, origin) })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
