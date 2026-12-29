import { describe, expect, it, beforeEach } from 'vitest'
import { StorageError } from '../../errors.js'
import { InMemoryStorage } from '../in-memory-storage.js'
import { NAMESPACED, namespace, resolveNamespace } from '../storage.js'
import type { Storage, StorageSearchOptions, StorageSearchResult } from '../storage.js'

// Preserve relative keys and search hits with trailing slashes: https://github.com/strands-agents/harness-sdk/issues/5685
describe.each(['prefix', 'prefix/', '/prefix//'])('namespace(%j)', (prefix) => {
  let backend: InMemoryStorage
  let namespaced: Storage

  beforeEach(() => {
    backend = new InMemoryStorage()
    namespaced = namespace(backend, prefix)
  })

  it('prepends namespace to write keys', async () => {
    await namespaced.write('key', new Uint8Array([1, 2, 3]))

    const result = await backend.read('prefix/key')
    expect(result).toEqual(new Uint8Array([1, 2, 3]))
  })

  it('prepends namespace to read keys', async () => {
    await backend.write('prefix/key', new Uint8Array([4, 5]))

    const result = await namespaced.read('key')
    expect(result).toEqual(new Uint8Array([4, 5]))
  })

  it('returns null for missing keys', async () => {
    const result = await namespaced.read('nonexistent')
    expect(result).toBeNull()
  })

  it('prepends namespace to delete keys', async () => {
    await backend.write('prefix/key', new Uint8Array([1]))

    await namespaced.delete('key')

    expect(await backend.read('prefix/key')).toBeNull()
  })

  it('lists keys with namespace stripped', async () => {
    await backend.write('prefix/a', new Uint8Array([1]))
    await backend.write('prefix/b', new Uint8Array([2]))
    await backend.write('other/c', new Uint8Array([3]))

    const keys = await namespaced.list('')
    expect(keys).toEqual(['a', 'b'])
  })

  it('lists keys with sub-prefix', async () => {
    await backend.write('prefix/session/abc', new Uint8Array([1]))
    await backend.write('prefix/session/def', new Uint8Array([2]))
    await backend.write('prefix/offloader/xyz', new Uint8Array([3]))

    const keys = await namespaced.list('session/')
    expect(keys).toEqual(['session/abc', 'session/def'])
  })

  it('composes nested namespaces', async () => {
    const nested = namespaced.namespace!('sub/')
    await nested.write('key', new Uint8Array([9]))

    const result = await backend.read('prefix/sub/key')
    expect(result).toEqual(new Uint8Array([9]))
    expect(await nested.list('')).toEqual(['key'])
  })

  it.each(['', '/', '///'])('handles %j as no-op prefix', async (emptyPrefix) => {
    const empty = namespace(backend, emptyPrefix)
    await empty.write('key', new Uint8Array([7]))

    const result = await backend.read('key')
    expect(result).toEqual(new Uint8Array([7]))
    expect(await empty.list('')).toEqual(['key'])
  })

  it('searches within the namespace and returns relative keys', async () => {
    const data = new TextEncoder().encode('dragonfruit')
    await namespaced.write('note.txt', data)
    await backend.write('prefix-other/note.txt', data)

    expect(await namespaced.search!('dragonfruit')).toEqual([{ key: 'note.txt', score: 1, data }])
  })

  describe('search scoping', () => {
    const recording = (
      hits: StorageSearchResult[] = [{ key: 'prefix/hit.md', score: 1 }]
    ): { storage: Storage; calls: Array<[string, StorageSearchOptions | undefined]> } => {
      const calls: Array<[string, StorageSearchOptions | undefined]> = []
      return {
        calls,
        storage: {
          write: (key, data) => backend.write(key, data),
          read: (key) => backend.read(key),
          delete: (key) => backend.delete(key),
          list: (query: string) => backend.list(query),
          search: async (query: string, options?: StorageSearchOptions) => {
            calls.push([query, options])
            return hits
          },
        },
      }
    }

    it('pushes the namespace down as a prefix', async () => {
      const { storage, calls } = recording()

      const results = await namespace(storage, prefix).search!('query')

      expect(calls).toStrictEqual([['query', { prefix: 'prefix/' }]])
      expect(results).toStrictEqual([{ key: 'hit.md', score: 1 }])
    })

    // Normalized like `list()` normalizes its own prefix, so the backend's scan and the filter below
    // cannot disagree on which keys the prefix covers.
    it.each(['notes/', '/notes/', 'notes//'])('appends a caller prefix (%j) to the namespace', async (caller) => {
      const { storage, calls } = recording([{ key: 'prefix/notes/a.md', score: 1 }])

      const results = await namespace(storage, prefix).search!('query', { prefix: caller })

      expect(calls).toStrictEqual([['query', { prefix: 'prefix/notes/' }]])
      expect(results).toStrictEqual([{ key: 'notes/a.md', score: 1 }])
    })

    it('drops results outside the namespace from a backend that ignores the prefix', async () => {
      const { storage } = recording([
        { key: 'prefix/notes.md', score: 1 },
        { key: 'other/secrets.md', score: 1 },
      ])

      expect(await namespace(storage, prefix).search!('query')).toStrictEqual([{ key: 'notes.md', score: 1 }])
    })

    it('drops results outside a caller prefix from a backend that ignores it', async () => {
      const { storage } = recording([
        { key: 'prefix/notes/a.md', score: 1 },
        { key: 'prefix/logs/b.md', score: 1 },
      ])

      expect(await namespace(storage, prefix).search!('query', { prefix: 'notes/' })).toStrictEqual([
        { key: 'notes/a.md', score: 1 },
      ])
    })
  })

  it('sets NAMESPACED symbol on returned view', () => {
    expect(NAMESPACED in namespaced).toBe(true)
  })

  it('does not have NAMESPACED symbol on raw storage', () => {
    expect(NAMESPACED in backend).toBe(false)
  })
})

describe('namespace key validation', () => {
  // Custom Storage without namespace() that stores keys verbatim, so only the view validates them.
  const mapStorage = (entries: [string, Uint8Array][] = []): Storage & { data: Map<string, Uint8Array> } => {
    const data = new Map(entries)
    return {
      data,
      write: async (key, value) => void data.set(key, value),
      read: async (key) => data.get(key) ?? null,
      delete: async (key) => void data.delete(key),
      list: async (query) => [...data.keys()].filter((key) => key.startsWith(query)).sort(),
    }
  }

  it.each(['', '/', '///'])('rejects empty key %j on read, write, and delete without touching parent', async (key) => {
    const base = mapStorage([['prefix', new Uint8Array([1])]])
    const view = resolveNamespace(base, 'prefix')

    await expect(view.read(key)).rejects.toThrow(StorageError)
    await expect(view.read(key)).rejects.toThrow('Storage key must not be empty')
    await expect(view.write(key, new Uint8Array([9]))).rejects.toThrow(StorageError)
    await expect(view.write(key, new Uint8Array([9]))).rejects.toThrow('Storage key must not be empty')
    await expect(view.delete(key)).rejects.toThrow(StorageError)
    await expect(view.delete(key)).rejects.toThrow('Storage key must not be empty')

    expect([...base.data]).toEqual([['prefix', new Uint8Array([1])]])
  })

  it('supports valid keys, empty list prefix, and nested namespaces on custom storage', async () => {
    const base = mapStorage([
      ['prefix', new Uint8Array([1])],
      ['prefix/sub', new Uint8Array([2])],
    ])
    const view = resolveNamespace(base, 'prefix')

    await view.write('child', new Uint8Array([3]))
    expect(await view.read('child')).toEqual(new Uint8Array([3]))
    expect(await view.list('')).toEqual(['child', 'sub'])
    await view.delete('child')
    expect(await view.read('child')).toBeNull()

    await view.write('a//b/', new Uint8Array([4]))
    expect(base.data.get('prefix/a//b/')).toEqual(new Uint8Array([4]))
    base.data.delete('prefix/a//b/')

    const nested = view.namespace!('sub')
    for (const key of ['', '/', '///']) {
      await expect(nested.read(key)).rejects.toThrow('Storage key must not be empty')
      await expect(nested.write(key, new Uint8Array([9]))).rejects.toThrow('Storage key must not be empty')
      await expect(nested.delete(key)).rejects.toThrow('Storage key must not be empty')
    }

    expect([...base.data.keys()]).toEqual(['prefix', 'prefix/sub'])
  })
})
