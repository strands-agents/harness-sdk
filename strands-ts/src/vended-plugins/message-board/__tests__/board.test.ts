import { describe, expect, it } from 'vitest'
import { Board, renderEntries, renderIndex } from '../board.js'
import { InMemoryStorage } from '../../../storage/in-memory-storage.js'

function createBoard(): Board {
  return new Board({ storage: new InMemoryStorage(), key: 'board' })
}

describe('Board', () => {
  describe('post', () => {
    it('assigns sequential ids and keeps the author it was given', async () => {
      const board = createBoard()

      expect(await board.post({ author: 'researcher', subject: 'src/auth.ts', claim: 'no token expiry' })).toEqual({
        id: 'note-1',
        author: 'researcher',
        subject: 'src/auth.ts',
        claim: 'no token expiry',
      })
      expect((await board.post({ author: 'reviewer', subject: 'src/api.ts', claim: 'retries are unbounded' })).id).toBe(
        'note-2'
      )
    })

    it('rejects an empty subject and an empty claim', async () => {
      const board = createBoard()

      await expect(board.post({ author: 'researcher', subject: ' ', claim: 'something' })).rejects.toThrow(
        'subject | must be a non-empty string'
      )
      await expect(board.post({ author: 'researcher', subject: 'src/auth.ts', claim: '  ' })).rejects.toThrow(
        'claim | must be a non-empty string'
      )
    })

    it('keeps concurrent posts from overwriting each other', async () => {
      const board = createBoard()

      await Promise.all([
        board.post({ author: 'one', subject: 'src/a.ts', claim: 'first' }),
        board.post({ author: 'two', subject: 'src/b.ts', claim: 'second' }),
        board.post({ author: 'three', subject: 'src/c.ts', claim: 'third' }),
      ])

      expect(await board.entries()).toMatchObject([
        { id: 'note-1', author: 'one' },
        { id: 'note-2', author: 'two' },
        { id: 'note-3', author: 'three' },
      ])
    })

    it('leaves the board usable after a rejected post', async () => {
      const board = createBoard()
      await board.post({ author: 'one', subject: 'src/a.ts', claim: 'first' })

      await expect(board.post({ author: 'two', subject: '', claim: 'second' })).rejects.toThrow('subject')

      expect((await board.post({ author: 'two', subject: 'src/b.ts', claim: 'second' })).id).toBe('note-2')
    })
  })

  describe('read', () => {
    it('narrows by subject case-insensitively, by author, and to the most recent', async () => {
      const board = createBoard()
      await board.post({ author: 'one', subject: 'src/auth.ts', claim: 'no token expiry' })
      await board.post({ author: 'two', subject: 'src/api.ts', claim: 'retries are unbounded' })
      await board.post({ author: 'one', subject: 'src/AUTH.ts', claim: 'also no refresh' })

      expect(await board.read({ subject: 'auth' })).toMatchObject([{ id: 'note-1' }, { id: 'note-3' }])
      expect(await board.read({ author: 'two' })).toMatchObject([{ id: 'note-2' }])
      expect(await board.read({ limit: 2 })).toMatchObject([{ id: 'note-2' }, { id: 'note-3' }])
    })

    it('reads the whole board when nothing narrows it', async () => {
      const board = createBoard()
      await board.post({ author: 'one', subject: 'src/a.ts', claim: 'first' })

      expect(await board.read()).toHaveLength(1)
    })

    it('is non-destructive, unlike a mailbox', async () => {
      const board = createBoard()
      await board.post({ author: 'one', subject: 'src/a.ts', claim: 'first' })

      await board.read()

      expect(await board.read()).toHaveLength(1)
    })
  })

  describe('render', () => {
    it('indexes an entry by subject, author, and claim, leaving the body out', async () => {
      const board = createBoard()
      await board.post({
        author: 'researcher',
        subject: 'src/auth.ts',
        claim: 'no token expiry',
        body: 'The verify path never checks exp.',
      })

      expect(await board.render()).toBe('  note-1 [src/auth.ts] @researcher: no token expiry')
    })

    it('says so when nothing has been posted', async () => {
      expect(await createBoard().render()).toBe('Nothing has been posted to the board yet.')
    })

    it('keeps only the most recent entries in the index', async () => {
      const board = createBoard()
      for (const index of [1, 2, 3]) {
        await board.post({ author: 'one', subject: `src/${index}.ts`, claim: `claim ${index}` })
      }

      expect(await board.render(2)).toBe('  note-2 [src/2.ts] @one: claim 2\n  note-3 [src/3.ts] @one: claim 3')
    })
  })

  describe('renderEntries', () => {
    it('indents a body under its index line', () => {
      const rendered = renderEntries([
        { id: 'note-1', author: 'researcher', subject: 'src/auth.ts', claim: 'no token expiry', body: 'Line.\nTwo.' },
      ])

      expect(rendered).toBe('  note-1 [src/auth.ts] @researcher: no token expiry\n    Line.\n    Two.')
    })

    it('leaves an entry with no body as its index line', () => {
      const entries = [{ id: 'note-1', author: 'one', subject: 'src/a.ts', claim: 'first' }]

      expect(renderEntries(entries)).toBe(renderIndex(entries))
    })
  })

  describe('stored data', () => {
    it('fills in the fields a stored board is missing', async () => {
      const storage = new InMemoryStorage()
      const partial = [{ subject: 'src/a.ts', claim: 'first' }]
      await storage.write('board', new TextEncoder().encode(JSON.stringify(partial)))

      expect(await new Board({ storage, key: 'board' }).entries()).toEqual([
        { id: 'note-1', author: 'unknown', subject: 'src/a.ts', claim: 'first' },
      ])
    })
  })
})
