import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import { FileStorage } from '../storage.js'
import { TestSandbox } from '../../../__fixtures__/test-sandbox.node.js'
import { NotASandboxLocalEnvironment } from '../../../sandbox/not-a-sandbox-local-environment.js'
import { StorageError } from '../../../errors.js'

const TEST_DIR = '/tmp/strands-test-file-storage-sandbox'

describe.skipIf(process.platform === 'win32')('FileStorage with sandbox', () => {
  let sandbox: TestSandbox
  let storage: FileStorage

  beforeEach(() => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true })
    fs.mkdirSync(TEST_DIR, { recursive: true })
    sandbox = new TestSandbox(TEST_DIR)
    storage = new FileStorage({ sandbox })
  })

  afterEach(() => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true })
  })

  it('stores and retrieves text content', async () => {
    const reference = await storage.store('test-key', new TextEncoder().encode('hello offloaded'), 'text/plain')
    const retrieved = await storage.retrieve(reference)
    expect(new TextDecoder().decode(retrieved.content)).toBe('hello offloaded')
    expect(retrieved.contentType).toBe('text/plain')
  })

  it('stores and retrieves JSON content', async () => {
    const json = JSON.stringify({ key: 'value' })
    const reference = await storage.store('json-key', new TextEncoder().encode(json), 'application/json')
    const retrieved = await storage.retrieve(reference)
    expect(new TextDecoder().decode(retrieved.content)).toBe(json)
    expect(retrieved.contentType).toBe('application/json')
  })

  it('stores and retrieves binary content', async () => {
    const bytes = new Uint8Array([0, 1, 2, 127, 128, 254, 255])
    const reference = await storage.store('binary-key', bytes, 'application/octet-stream')
    const retrieved = await storage.retrieve(reference)
    expect(Array.from(retrieved.content)).toStrictEqual(Array.from(bytes))
  })

  it('creates files under the artifact directory with a type-derived extension', async () => {
    const reference = await storage.store('my-key', new TextEncoder().encode('test'), 'text/plain')
    expect(reference).not.toContain('/')
    expect(reference).toContain('my-key')
    expect(reference.endsWith('.txt')).toBe(true)
  })

  it('uses a custom artifact directory', async () => {
    const custom = new FileStorage({ artifactDir: 'custom-artifacts', sandbox })
    const reference = await custom.store('key', new TextEncoder().encode('custom path'), 'text/plain')
    expect(reference).not.toContain('/')
    expect(new TextDecoder().decode((await custom.retrieve(reference)).content)).toBe('custom path')
  })

  it('retrieves older full paths and bare stems', async () => {
    const reference = await storage.store('legacy', new TextEncoder().encode('saved'), 'text/plain')
    for (const oldReference of [`./artifacts/${reference}`, reference.slice(0, -4)]) {
      const result = await storage.retrieve(oldReference)
      expect(new TextDecoder().decode(result.content)).toBe('saved')
      expect(result.contentType).toBe('text/plain')
    }
  })

  it('retrieves full paths without metadata and refuses unknown stems', async () => {
    const reference = await storage.store('legacy', new TextEncoder().encode('saved'), 'text/plain')
    fs.rmSync(`${TEST_DIR}/artifacts/.metadata.json`)
    const reopened = new FileStorage({ sandbox })
    expect(new TextDecoder().decode((await reopened.retrieve(`./artifacts/${reference}`)).content)).toBe('saved')
    await expect(reopened.retrieve(reference.slice(0, -4))).rejects.toThrow('Reference not found')
  })

  it('persists content types across instances via .metadata.json', async () => {
    const reference = await storage.store('persist', new TextEncoder().encode('{}'), 'application/json')

    const reopened = new FileStorage({ sandbox })
    expect((await reopened.retrieve(reference)).contentType).toBe('application/json')
  })

  it('throws on retrieve with an out-of-bounds reference', async () => {
    await expect(storage.retrieve('nonexistent/path.txt')).rejects.toThrow('Reference not found')
  })

  it('throws on path traversal in a reference', async () => {
    await expect(storage.retrieve('./artifacts/../escape.txt')).rejects.toThrow('Reference not found')
  })

  it('retrieves a stored key ending in a dot without allowing traversal', async () => {
    const ref = await storage.store('Summary.', new TextEncoder().encode('saved'), 'text/plain')
    expect(ref).toContain('..txt')
    expect(new TextDecoder().decode((await storage.retrieve(ref)).content)).toBe('saved')
    await expect(storage.retrieve('./artifacts/../escape.txt')).rejects.toThrow('Reference not found')
  })

  it('produces unique references for repeated keys', async () => {
    const ref1 = await storage.store('key', new TextEncoder().encode('first'), 'text/plain')
    const ref2 = await storage.store('key', new TextEncoder().encode('second'), 'text/plain')
    expect(ref1).not.toBe(ref2)
    expect(new TextDecoder().decode((await storage.retrieve(ref1)).content)).toBe('first')
    expect(new TextDecoder().decode((await storage.retrieve(ref2)).content)).toBe('second')
  })

  it.each([
    ['TestSandbox', () => new TestSandbox(TEST_DIR)],
    ['NotASandboxLocalEnvironment', () => new NotASandboxLocalEnvironment()],
  ])('refuses .metadata.json that is a symbolic link through %s', async (_name, makeSandbox) => {
    const target = `${TEST_DIR}/target.txt`
    fs.writeFileSync(target, 'original')
    const artifactDir = `${TEST_DIR}/artifacts`
    const metadataPath = `${artifactDir}/.metadata.json`
    fs.mkdirSync(artifactDir)
    fs.symlinkSync(target, metadataPath)
    const linkedSandbox = makeSandbox()

    // First use loads (reads) the sidecar.
    const fresh = new FileStorage({ artifactDir, sandbox: linkedSandbox })
    await expect(fresh.retrieve('missing')).rejects.toThrow(StorageError)

    // A link that appears after the sidecar was loaded is refused on write.
    fs.unlinkSync(metadataPath)
    const loaded = new FileStorage({ artifactDir, sandbox: linkedSandbox })
    await loaded.store('key1', new TextEncoder().encode('a'), 'text/plain')
    fs.rmSync(metadataPath)
    fs.symlinkSync(target, metadataPath)
    await expect(loaded.store('key2', new TextEncoder().encode('b'), 'text/plain')).rejects.toThrow(/symbolic link/)
    expect(fs.readFileSync(target, 'utf-8')).toBe('original')

    // The instance recovers once the link is gone, and the refused entry is not persisted.
    fs.unlinkSync(metadataPath)
    await loaded.store('key3', new TextEncoder().encode('c'), 'text/plain')
    expect(fs.readFileSync(metadataPath, 'utf-8')).not.toContain('key2')
  })

  it('skips the symbolic link check when the sandbox cannot run it', async () => {
    const execute = sandbox.execute.bind(sandbox)
    sandbox.execute = async (command, options) => {
      if (command.startsWith('test -L')) throw new Error('not supported')
      return execute(command, options)
    }
    const reference = await storage.store('key1', new TextEncoder().encode('a'), 'text/plain')
    expect((await storage.retrieve(reference)).contentType).toBe('text/plain')
  })
})
