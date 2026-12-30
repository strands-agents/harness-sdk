import type { SearchStrategy } from './search/types.js'

import { StorageError } from '../errors.js'

/**
 * Symbol present on namespaced storage views. Constructs use this to detect
 * whether the caller already scoped the storage, skipping the default prefix.
 *
 * @internal
 */
export const NAMESPACED: unique symbol = Symbol.for('strands.storage.namespaced')

/**
 * Symbol marking storage backends whose data does not survive process restarts.
 * Propagated through {@link "namespace"} so namespaced views of ephemeral storage
 * remain detectable.
 *
 * @internal
 */
export const EPHEMERAL: unique symbol = Symbol.for('strands.storage.ephemeral')

/**
 * Symbol marking storage backends whose search strategy keeps its own index, keyed by where the
 * storage points rather than by the keys it is asked about. A consumer that would otherwise search a
 * namespaced view of such a backend has to search its own entries instead: every view handed to the
 * strategy opens another index, and one bound to a single index path fails outright on the second.
 *
 * @internal
 */
export const HOST_INDEXED: unique symbol = Symbol.for('strands.storage.hostIndexed')

/**
 * Validates and normalizes a storage key for path-based backends: collapses
 * runs of `/`, strips leading and trailing `/`, and rejects empty keys and
 * any `..` segment.
 *
 * Used by the shipped path-based backends ({@link InMemoryStorage},
 * {@link LocalFileStorage}, {@link S3Storage}), not required by the
 * {@link Storage} interface itself.
 *
 * @param key - The raw key to normalize
 * @returns The normalized key
 * @throws {@link StorageError} if the key is empty or contains a `..` segment
 */
export function normalizeKey(key: string): string {
  if (key.includes('\\')) {
    throw new StorageError(`Invalid storage key '${key}': backslashes are not allowed`)
  }
  const segments = key.split('/').filter(Boolean)
  if (segments.length === 0) {
    throw new StorageError('Storage key must not be empty')
  }
  if (segments.includes('..')) {
    throw new StorageError(`Invalid storage key '${key}': '..' path segments are not allowed`)
  }
  return segments.join('/')
}

/**
 * Normalizes a list prefix for path-based backends: collapses slash runs,
 * strips leading slashes. Unlike a key, an empty prefix is valid and matches
 * everything.
 *
 * Used by the shipped path-based backends alongside {@link normalizeKey}.
 *
 * @param prefix - The raw prefix to normalize
 * @returns The normalized prefix
 * @throws {@link StorageError} if the prefix contains a `..` segment
 */
export function normalizePrefix(prefix: string): string {
  if (prefix.includes('\\')) {
    throw new StorageError(`Invalid storage prefix '${prefix}': backslashes are not allowed`)
  }
  const parts = prefix.split('/')
  const segments = parts.filter(Boolean)
  if (segments.includes('..')) {
    throw new StorageError(`Invalid storage prefix '${prefix}': '..' path segments are not allowed`)
  }
  const joined = segments.join('/')
  const normalized = parts[parts.length - 1] === '' && joined ? joined + '/' : joined
  return normalized
}

/** A single result from a {@link Storage.search} call. */
export interface StorageSearchResult {
  /** Storage key of the matched item. */
  key: string
  /**
   * Relevance score, normalized so that higher values indicate greater relevance.
   * Backends using distance-based scoring (e.g. vector distance) must invert to
   * similarity before returning results.
   */
  score: number
  /** Stored bytes, present only when the backend includes them. */
  data?: Uint8Array
}

/** Options narrowing a {@link Storage.search} call. */
export interface StorageSearchOptions {
  /**
   * Search only keys starting with this prefix, empty or absent for every key. It narrows which
   * keys are searched, so results keep it and stay relative to the storage.
   *
   * A backend scopes the query it issues where its index can express a prefix, and filters what
   * comes back where it cannot (S3 Vectors and QMD scope by vector or document metadata, which a
   * key prefix is not). A filtering backend has to ask for a wider result set to fill a narrow
   * prefix, so it may still return fewer results than match.
   *
   * Normalized as a `/`-separated path, the same as {@link Storage.list} normalizes its prefix, so
   * that a backend's scan and its filter cannot disagree on which keys the prefix covers.
   */
  prefix?: string
}

/**
 * A backend for storing and retrieving raw bytes under string keys.
 *
 * The interface is deliberately minimal — four operations over opaque `Uint8Array`
 * values. Keys are opaque strings — implementations must round-trip the bytes
 * they are given unchanged. The shipped backends interpret `/` as a logical
 * separator (collapsing runs, rejecting `..`), but custom backends may apply
 * their own key scheme.
 *
 * The `ListQuery` type parameter controls what `list` accepts. It defaults to
 * `string` (a key prefix), which every backend supports. Implementations may
 * widen it to accept a richer query object (e.g. a DynamoDB partition/sort-key
 * filter) while still accepting a plain string for SDK-internal callers.
 *
 * The `SearchQuery` type parameter controls what `search` accepts. It defaults to
 * `string` (a natural-language query), which every backend interprets in its own way
 * (keyword scan, vector similarity, full-text index). Implementations may widen it to
 * accept a richer query object (e.g. a pre-computed embedding vector with filters).
 *
 * Implement this to add a custom backend; the SDK ships {@link InMemoryStorage},
 * {@link LocalFileStorage}, and {@link S3Storage}.
 */
export interface Storage<ListQuery = string, SearchQuery = string> {
  /**
   * Stores `data` under `key`, overwriting any existing value.
   *
   * @param key - Opaque string key identifying the value
   * @param data - Raw bytes to persist
   * @throws {@link StorageError} if the write fails
   */
  write(key: string, data: Uint8Array): Promise<void>

  /**
   * Retrieves the bytes previously stored under `key`.
   *
   * @param key - The key to read
   * @returns The stored bytes, or `null` if no value exists for `key`
   * @throws {@link StorageError} if the read fails for a reason other than a missing key
   */
  read(key: string): Promise<Uint8Array | null>

  /**
   * Deletes the value stored under `key`. A no-op if the key does not exist.
   *
   * @param key - The key to delete
   * @throws {@link StorageError} if the delete fails
   */
  delete(key: string): Promise<void>

  /**
   * Lists keys matching the given query.
   *
   * When `ListQuery` is `string` (the default), this is a prefix match — returns
   * full keys (not the suffix after the prefix), sorted lexicographically. An empty
   * string lists every key.
   *
   * Implementations may accept richer query objects (e.g. partition + sort-key filters)
   * while still supporting a plain string prefix for SDK-internal callers.
   *
   * @param query - A string prefix or backend-specific query object
   * @returns The matching keys, sorted ascending
   * @throws {@link StorageError} if the listing fails
   */
  list(query: ListQuery): Promise<string[]>

  /**
   * Returns a view of this storage with all keys prefixed by `prefix`.
   * The original storage is not mutated.
   *
   * Optional — shipped backends implement this, custom backends may omit it.
   *
   * @param prefix - Prefix to prepend to all keys
   * @returns A Storage view scoped to the given prefix
   */
  namespace?(prefix: string): Storage

  /**
   * Searches stored content by query.
   *
   * When `SearchQuery` is `string` (the default), the query is a natural-language string
   * and how it is interpreted is backend-specific: keyword/lexical scan, full-text index,
   * or vector similarity (the backend embeds the query internally).
   *
   * Implementations may accept richer query objects (e.g. a pre-computed embedding vector
   * with metadata filters) while still accepting a plain string for SDK-internal callers.
   *
   * Optional — when absent, consumers fall back to client-side search.
   *
   * @param query - A string query or backend-specific query object
   * @param options - Narrows the search to a key prefix. See {@link StorageSearchOptions}.
   * @returns Matched keys with relevance scores, ranked best-first
   */
  search?(query: SearchQuery, options?: StorageSearchOptions): Promise<StorageSearchResult[]>
}

/**
 * Returns a {@link Storage} view with all keys prefixed by `prefix`.
 *
 * Composable — calling `namespace()` on the result nests prefixes.
 * Uses {@link normalizePrefix} to sanitize the prefix, so it assumes a
 * `/`-separated key scheme. Backends with a different key scheme should
 * implement their own namespacing.
 *
 * @internal
 * @param storage - The underlying storage to delegate to
 * @param prefix - Prefix to prepend to all keys (normalized as a `/`-separated path)
 * @returns A namespaced Storage view
 */
export function namespace(storage: Storage, prefix: string): Storage {
  const normalized = normalizePrefix(prefix).replace(/\/$/, '')
  const p = normalized ? `${normalized}/` : ''
  // A key with no segments would address the namespace itself, outside the view.
  const fullKey = (key: string): string => {
    if (!key.replace(/\//g, '')) throw new StorageError('Storage key must not be empty')
    return `${p}${key}`
  }
  const view: Storage & { [NAMESPACED]: true } = {
    write: async (key, data) => storage.write(fullKey(key), data),
    read: async (key) => storage.read(fullKey(key)),
    delete: async (key) => storage.delete(fullKey(key)),
    list: async (query) => {
      const keys = await storage.list(`${p}${query}`)
      return keys.map((key) => key.slice(p.length))
    },
    namespace: (sub) => namespace(storage, `${p}${sub}`),
    [NAMESPACED]: true,
  }
  if (EPHEMERAL in storage) {
    ;(view as unknown as Record<symbol, boolean>)[EPHEMERAL] = true
  }
  // The view's own search delegates to the backend, so it reaches the same host index.
  if (HOST_INDEXED in storage) {
    ;(view as unknown as Record<symbol, boolean>)[HOST_INDEXED] = true
  }
  if (storage.search) {
    // Pushed down so a backend narrows its own scan or index to the namespace instead of searching
    // the whole backend, and still filtered because one written against `search(query)` alone
    // ignores the options it is handed.
    view.search = (query: string, options?: StorageSearchOptions): Promise<StorageSearchResult[]> => {
      const scope = `${p}${normalizePrefix(options?.prefix ?? '')}`
      return storage.search!(query, { ...options, prefix: scope }).then((results) =>
        results
          .filter((result) => result.key.startsWith(scope))
          .map((result) => ({ ...result, key: result.key.slice(p.length) }))
      )
    }
  }
  return view
}

/**
 * Runs `strategy` over `storage`, scoped to `options.prefix`.
 *
 * Normalizes the prefix so a strategy that narrows its own scan or index and the filter below agree
 * on which keys it covers, and filters the results because a strategy written against
 * `search(query)` alone ignores the options it is handed.
 *
 * @internal
 * @param storage - The storage to search over, passed through to the strategy
 * @param strategy - The strategy to run
 * @param query - Natural-language search query
 * @param options - Narrows the search to a key prefix
 * @returns Matched keys, ranked best-first, with any outside the prefix dropped
 */
export async function searchWithStrategy<S extends Storage>(
  storage: S,
  strategy: SearchStrategy<S>,
  query: string,
  options?: StorageSearchOptions
): Promise<StorageSearchResult[]> {
  const prefix = normalizePrefix(options?.prefix ?? '')
  const results = await strategy.search(storage, query, options && { ...options, prefix })
  if (!prefix) return results
  return results.filter((result) => result.key.startsWith(prefix))
}

/**
 * Returns a namespaced view of `storage` under `prefix`, unless the storage is already namespaced.
 *
 * Consolidates the common pattern: if already marked with {@link NAMESPACED}, return as-is;
 * otherwise delegate to the storage's own `namespace()` method or the standalone `namespace` helper.
 *
 * @param storage - The storage to scope
 * @param prefix - Prefix to apply
 * @returns A namespaced Storage view (or the original if already namespaced)
 */
export function resolveNamespace(storage: Storage, prefix: string): Storage {
  if (NAMESPACED in storage) return storage
  if (storage.namespace) return storage.namespace(prefix)
  return namespace(storage, prefix)
}
