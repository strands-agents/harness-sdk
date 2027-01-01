import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

import { FileSessionRuntime, SessionRootCatalog } from '../../src/session/sessions.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

describe('session catalog', () => {
  it.each(['workspace', 'custom'])('lists and resolves %s sessions across registered workspaces', async (storage) => {
    const directory = await mkdtemp(join(tmpdir(), 'strands-session-catalog-'))
    const root = join(directory, 'cli', 'sessions')
    const firstWorkspace = join(directory, 'first-worktree')
    const secondWorkspace = join(directory, 'second-worktree')
    const firstSessions = join(firstWorkspace, '.agent', 'sessions')
    const secondSessions =
      storage === 'workspace' ? join(secondWorkspace, '.agent', 'sessions') : join(secondWorkspace, 'private-sessions')
    const catalog = await SessionRootCatalog.load(root)
    await mkdir(join(firstSessions, 'shared-name'), { recursive: true })
    await mkdir(join(secondSessions, 'shared-name'), { recursive: true })
    await catalog.register(firstSessions, firstWorkspace)
    const externalCatalog = await SessionRootCatalog.load(root)
    const sessions = new FileSessionRuntime(
      {
        sessionId: undefined,
        sessionDirectory: firstSessions,
      },
      firstSessions,
      { catalog, workspace: firstWorkspace }
    )

    try {
      await externalCatalog.register(secondSessions, secondWorkspace)
      const listed = await sessions.list()
      expect(listed).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'shared-name', workspace: firstWorkspace, reference: 'shared-name' }),
          expect.objectContaining({
            id: 'shared-name',
            workspace: secondWorkspace,
            reference: expect.not.stringMatching(/^shared-name$/),
          }),
        ])
      )

      const remote = listed.find((session) => session.workspace === secondWorkspace)!
      const updatedWorkspace = join(directory, 'updated-second-worktree')
      await externalCatalog.register(secondSessions, updatedWorkspace)
      await expect(sessions.resolve(remote.reference!)).resolves.toMatchObject({
        sessionDirectory: secondSessions,
        workspace: updatedWorkspace,
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.each([
    ['Please inspect the parser\nand keep the fix small.', 'Please inspect the parser and keep the fix small.'],
    ['a'.repeat(116) + '👩‍💻' + 'b'.repeat(10), 'a'.repeat(116) + '👩‍💻...'],
  ])('reads legacy roots, skips unreadable roots, and previews the latest prompt (%s)', async (prompt, preview) => {
    const directory = await mkdtemp(join(tmpdir(), 'strands-session-metadata-'))
    const root = join(directory, 'cli', 'sessions')
    const workspace = join(directory, 'workspace')
    const sessionsDirectory = join(workspace, '.agent', 'sessions')
    const snapshotDirectory = join(sessionsDirectory, 'saved-one', 'scopes', 'agent', 'agent-one', 'snapshots')
    const brokenRoot = join(directory, 'not-a-directory')
    await mkdir(snapshotDirectory, { recursive: true })
    await writeFile(
      join(snapshotDirectory, 'snapshot_latest.json'),
      JSON.stringify({
        scope: 'agent',
        schemaVersion: '1.0',
        createdAt: '2026-08-15T00:00:00.000Z',
        data: {
          messages: [
            { role: 'user', content: [{ text: prompt }] },
            { role: 'assistant', content: [{ text: 'Understood.' }] },
          ],
        },
        appData: {},
      })
    )
    await writeFile(brokenRoot, 'not a directory')
    const legacyRoots = [
      { directory: sessionsDirectory, workspace, lastSeenAt: '2026-08-15T00:00:00.000Z' },
      { directory: brokenRoot, workspace: join(directory, 'broken-workspace'), lastSeenAt: '2026-08-15T00:00:00.000Z' },
    ]
    await mkdir(join(directory, 'cli'), { recursive: true })
    await writeFile(join(directory, 'cli', 'session-roots.json'), JSON.stringify({ version: 1, roots: legacyRoots }))
    const catalog = await SessionRootCatalog.load(root)
    const currentDirectory = join(directory, 'current', '.agent', 'sessions')
    const sessions = new FileSessionRuntime(
      {
        sessionId: undefined,
        sessionDirectory: currentDirectory,
      },
      currentDirectory,
      { catalog, workspace: join(directory, 'current') }
    )

    try {
      await expect(sessions.list()).resolves.toEqual([
        expect.objectContaining({
          id: 'saved-one',
          messageCount: 2,
          preview,
          workspace,
        }),
      ])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('indexes workspace sessions while discovering sessions stored under both home roots', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'strands-session-root-migration-'))
    const root = join(directory, '.strands', 'sessions')
    const previousRoot = join(directory, '.strands', 'cli', 'sessions')
    const previousWorkspace = join(directory, 'previous-workspace')
    const currentWorkspace = join(directory, 'current-workspace')
    const previousSessions = join(previousRoot, 'previous-workspace-0123456789ab')
    const centralSessions = join(root, 'current-workspace-0123456789ab')
    const currentSessions = join(currentWorkspace, '.agent', 'sessions')
    const previousCatalog = await SessionRootCatalog.load(previousRoot)

    try {
      await previousCatalog.register(previousSessions, previousWorkspace)
      await mkdir(centralSessions, { recursive: true })
      await writeFile(
        join(centralSessions, 'workspace.json'),
        JSON.stringify({ version: 1, workspace: currentWorkspace, lastSeenAt: '2020-01-01T00:00:00.000Z' })
      )
      const catalog = await SessionRootCatalog.load(root, previousRoot)
      await catalog.register(currentSessions, currentWorkspace)

      expect(catalog.roots()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ directory: previousSessions, workspace: previousWorkspace }),
          expect.objectContaining({ directory: centralSessions, workspace: currentWorkspace }),
          expect.objectContaining({ directory: currentSessions, workspace: currentWorkspace }),
        ])
      )
      await expect(readdir(currentSessions)).rejects.toMatchObject({ code: 'ENOENT' })
      const reloaded = await SessionRootCatalog.load(root, previousRoot)
      expect(reloaded.roots()).toContainEqual(
        expect.objectContaining({ directory: currentSessions, workspace: currentWorkspace })
      )
      await writeFile(
        join(previousSessions, 'workspace.json'),
        JSON.stringify({ version: 1, workspace: previousWorkspace, lastSeenAt: '2020-01-01T00:00:00.000Z' })
      )
      await catalog.register(previousSessions, currentWorkspace)
      await catalog.refresh()
      expect(catalog.roots().find((entry) => entry.directory === previousSessions)?.workspace).toBe(currentWorkspace)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps both names when two processes rename the session and its agent at the same time', async () => {
    const directory = await temporaryDirectory()
    const session = join(directory, 'shared')
    const metadata = join(session, 'cli-session.json')
    await mkdir(session)
    await writeFile(metadata, JSON.stringify({ version: 1, name: 'Old session', agentName: 'Old agent' }))
    const fixture = fileURLToPath(new URL('../fixtures/rename-session-process.mjs', import.meta.url))
    const children = [
      ['renameCurrent', 'Release planning'],
      ['renameAgent', 'Reviewer'],
    ].map(([method, name]) => {
      const args = ['--import', 'tsx/esm', fixture, directory, 'shared', method!, name!]
      const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'inherit'] })
      const closed = new Promise<unknown[]>((resolve) => {
        child.once('error', (error) => resolve([error.message]))
        child.once('close', (...exit) => resolve(exit))
      })
      const failed = closed.then((exit) => {
        throw new Error(`The process of ${method} ended before it was ready: ${exit.join(', ')}`)
      })
      return { child, ready: Promise.race([once(child.stdout, 'data'), failed]), closed }
    })
    const kill = (): void => children.forEach(({ child }) => void child.kill('SIGKILL'))
    const deadline = setTimeout(kill, 15_000)
    try {
      await Promise.all(children.map(({ ready }) => ready))
      for (const { child } of children) child.stdin.write('rename\n')
      expect(await Promise.all(children.map(({ closed }) => closed))).toEqual([
        [0, null],
        [0, null],
      ])
      expect(JSON.parse(await readFile(metadata, 'utf8'))).toEqual({
        version: 1,
        name: 'Release planning',
        agentName: 'Reviewer',
      })
      expect(await readdir(session)).toEqual(['cli-session.json'])
    } finally {
      clearTimeout(deadline)
      kill()
      await Promise.all(children.map(({ closed }) => closed))
    }
  }, 30_000)

  it('renames a session whose lock was left by a process that is gone', async () => {
    const directory = await temporaryDirectory()
    const gone = spawn(process.execPath, ['--version'], { stdio: 'ignore' })
    await once(gone, 'close')
    const lock = join(directory, 'left', 'cli-session.json.lock')
    await mkdir(lock, { recursive: true })
    await writeFile(join(lock, `${gone.pid}-${randomUUID()}`), '')
    const host = { sessionId: 'left', sessionDirectory: directory }
    const sessions = new FileSessionRuntime(host, directory, { workspace: directory })

    await sessions.renameCurrent('Release planning')
    expect(await sessions.resolve('left')).toMatchObject({ name: 'Release planning' })
    expect(await readdir(join(directory, 'left'))).toEqual(['cli-session.json'])
  })

  it('registers directories concurrently without changing session storage or a malformed legacy catalog', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'strands-session-catalog-race-'))
    const root = join(directory, 'cli', 'sessions')
    const legacyPath = join(directory, 'cli', 'session-roots.json')
    const firstWorkspace = join(directory, 'first')
    const secondWorkspace = join(directory, 'second')
    const firstSessions = join(firstWorkspace, '.agent', 'sessions')
    const secondSessions = join(secondWorkspace, '.agent', 'sessions')
    const customSessions = join(firstWorkspace, 'custom-sessions')
    await mkdir(join(directory, 'cli'), { recursive: true })
    await writeFile(legacyPath, '{ invalid json')
    const [first, second] = await Promise.all([SessionRootCatalog.load(root), SessionRootCatalog.load(root)])

    try {
      await Promise.all([
        first.register(firstSessions, firstWorkspace),
        second.register(secondSessions, secondWorkspace),
        first.register(customSessions, firstWorkspace),
        second.register(customSessions, firstWorkspace),
      ])
      const referenceFiles = (await readdir(root)).filter((name) => /^external-[a-f0-9]{12}\.json$/.test(name))
      expect(referenceFiles).toHaveLength(3)
      const unrelatedDocument = JSON.stringify({
        version: 1,
        directory: join(directory, 'unrelated'),
        workspace: firstWorkspace,
        lastSeenAt: new Date().toISOString(),
      })
      await writeFile(join(root, 'unrelated.json'), unrelatedDocument)
      await writeFile(join(root, 'external-000000000000.json.tmp'), unrelatedDocument)
      await writeFile(join(root, 'external-111111111111.json'), '{}')
      const reloaded = await SessionRootCatalog.load(root)
      expect(reloaded.roots()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ directory: firstSessions, workspace: firstWorkspace }),
          expect.objectContaining({ directory: secondSessions, workspace: secondWorkspace }),
          expect.objectContaining({ directory: customSessions, workspace: firstWorkspace }),
        ])
      )
      expect(reloaded.roots()).toHaveLength(3)
      await expect(readdir(firstWorkspace)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(readFile(legacyPath, 'utf8')).resolves.toBe('{ invalid json')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('retries a locked catalog replacement and preserves the last document if the lock persists', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'strands-session-catalog-lock-'))
    const root = join(directory, 'catalog')
    const sessions = join(directory, 'sessions')
    const catalog = await SessionRootCatalog.load(root)
    const locked = Object.assign(new Error('File is locked'), { code: 'EPERM' })
    const rename = vi.spyOn(fs, 'rename')
    try {
      rename.mockRejectedValueOnce(locked)
      await catalog.register(sessions, directory)
      expect(rename).toHaveBeenCalledTimes(2)
      const [reference] = await readdir(root)
      const previous = await readFile(join(root, reference!), 'utf8')
      rename.mockRejectedValue(locked)
      await expect(catalog.register(sessions, directory)).rejects.toBe(locked)
      expect(await readdir(root)).toEqual([reference])
      expect(await readFile(join(root, reference!), 'utf8')).toBe(previous)
    } finally {
      rename.mockRestore()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
