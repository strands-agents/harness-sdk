import { describe, expect, it } from 'vitest'
import { TaskList } from '../task-list.js'
import { InMemoryStorage } from '../../../storage/in-memory-storage.js'

function createList(shared = true): TaskList {
  return new TaskList({ storage: new InMemoryStorage(), key: 'tasks', shared })
}

describe('TaskList', () => {
  describe('create', () => {
    it('assigns sequential ids and defaults to unassigned and pending', async () => {
      const list = createList()

      expect(await list.create({ content: 'Review auth' })).toEqual({
        id: 'task-1',
        content: 'Review auth',
        status: 'pending',
        dependsOn: [],
      })
      expect(await list.create({ content: 'Review api', assignee: 'reviewer' })).toEqual({
        id: 'task-2',
        content: 'Review api',
        status: 'pending',
        assignee: 'reviewer',
        dependsOn: [],
      })
    })

    it('rejects empty content and an unknown dependency', async () => {
      const list = createList()

      await expect(list.create({ content: '  ' })).rejects.toThrow('must be a non-empty string')
      await expect(list.create({ content: 'Ship', dependsOn: ['task-9'] })).rejects.toThrow('depends_on=<task-9>')
    })

    it('continues the ids a stored list already used', async () => {
      const storage = new InMemoryStorage()
      await new TaskList({ storage, key: 'tasks' }).create({ content: 'Review auth' })

      const reopened = await new TaskList({ storage, key: 'tasks' }).create({ content: 'Ship' })

      expect(reopened.id).toBe('task-2')
    })
  })

  describe('dependencies', () => {
    it('reports a task blocked until every dependency completes', async () => {
      const list = createList()
      const first = await list.create({ content: 'Write parser' })
      const second = await list.create({ content: 'Write printer' })
      await list.create({ content: 'Ship', dependsOn: [first.id, second.id] })

      await list.update(first.id, { status: 'completed' })
      expect(await list.render()).toContain('task-3 [blocked] unassigned Ship (waiting on task-2)')

      await list.update(second.id, { status: 'completed' })
      expect(await list.render()).toContain('task-3 [pending] unassigned Ship')
    })

    it('refuses to start a blocked task', async () => {
      const list = createList()
      const first = await list.create({ content: 'Write parser' })
      const ship = await list.create({ content: 'Ship', dependsOn: [first.id] })

      await expect(list.update(ship.id, { status: 'in_progress' })).rejects.toThrow('cannot start a blocked task')

      await list.update(first.id, { status: 'completed' })
      expect((await list.update(ship.id, { status: 'in_progress' })).status).toBe('in_progress')
    })
  })

  describe('update', () => {
    it('changes status and assignee independently', async () => {
      const list = createList()
      const task = await list.create({ content: 'Review auth' })

      expect(await list.update(task.id, { assignee: 'reviewer' })).toMatchObject({
        assignee: 'reviewer',
        status: 'pending',
      })
      expect(await list.update(task.id, { status: 'completed' })).toMatchObject({
        assignee: 'reviewer',
        status: 'completed',
      })
    })

    it('rejects an unknown id', async () => {
      await expect(createList().update('task-9', { status: 'completed' })).rejects.toThrow('task_id=<task-9>')
    })

    it('keeps concurrent updates from overwriting each other', async () => {
      const list = createList()
      const first = await list.create({ content: 'Write parser' })
      const second = await list.create({ content: 'Write printer' })

      await Promise.all([
        list.update(first.id, { status: 'completed' }),
        list.update(second.id, { assignee: 'printer-owner' }),
      ])

      expect(await list.list()).toMatchObject([
        { id: 'task-1', status: 'completed' },
        { id: 'task-2', assignee: 'printer-owner' },
      ])
    })

    it('leaves the list usable after a rejected change', async () => {
      const list = createList()
      await list.create({ content: 'Review auth' })

      await expect(list.update('task-9', { status: 'completed' })).rejects.toThrow('task_id=<task-9>')

      expect(await list.create({ content: 'Ship' })).toMatchObject({ id: 'task-2' })
    })
  })

  describe('expectations', () => {
    it('applies the change when the task is still as the caller read it', async () => {
      const list = createList()
      const task = await list.create({ content: 'Review auth' })

      const claimed = await list.update(
        task.id,
        { status: 'in_progress', assignee: 'reviewer' },
        {
          status: 'pending',
          assignee: null,
        }
      )

      expect(claimed).toMatchObject({ status: 'in_progress', assignee: 'reviewer' })
    })

    it('refuses a claim on a task someone else already took, naming both owners', async () => {
      const list = createList()
      const task = await list.create({ content: 'Review auth' })
      await list.update(task.id, { status: 'in_progress', assignee: 'first' })

      await expect(
        list.update(task.id, { status: 'in_progress', assignee: 'second' }, { assignee: null })
      ).rejects.toThrow(
        'task_id=<task-1> | it is held by @first, not unassigned | the list has moved on since you read it'
      )

      expect(await list.list()).toMatchObject([{ assignee: 'first' }])
    })

    it('refuses a change to a task whose status has moved on', async () => {
      const list = createList()
      const task = await list.create({ content: 'Review auth' })
      await list.update(task.id, { status: 'completed' })

      await expect(list.update(task.id, { status: 'in_progress' }, { status: 'pending' })).rejects.toThrow(
        'it is completed, not pending'
      )
    })

    it('asserts the derived blocked state the list renders, not the status it stores', async () => {
      const list = createList()
      const first = await list.create({ content: 'Write parser' })
      const ship = await list.create({ content: 'Ship', dependsOn: [first.id] })

      await expect(list.update(ship.id, { assignee: 'shipper' }, { status: 'pending' })).rejects.toThrow(
        'it is blocked, not pending'
      )
      expect(await list.update(ship.id, { assignee: 'shipper' }, { status: 'blocked' })).toMatchObject({
        assignee: 'shipper',
      })
    })

    it('lets only one of two members claim the same task', async () => {
      const list = createList()
      const task = await list.create({ content: 'Review auth' })

      const claims = await Promise.allSettled([
        list.update(task.id, { status: 'in_progress', assignee: 'first' }, { assignee: null }),
        list.update(task.id, { status: 'in_progress', assignee: 'second' }, { assignee: null }),
      ])

      expect(claims.map((claim) => claim.status)).toEqual(['fulfilled', 'rejected'])
      expect(await list.list()).toMatchObject([{ assignee: 'first', status: 'in_progress' }])
    })
  })

  describe('replace', () => {
    it('writes the list whole, renumbering from the first task', async () => {
      const list = createList()
      await list.create({ content: 'Review auth' })

      await list.replace([
        { content: 'Write tests', status: 'in_progress' },
        { content: 'Ship', status: 'pending' },
      ])

      expect(await list.list()).toMatchObject([
        { id: 'task-1', content: 'Write tests' },
        { id: 'task-2', content: 'Ship' },
      ])
    })
  })

  describe('clear', () => {
    it('empties the list and removes it from the backend', async () => {
      const storage = new InMemoryStorage()
      const list = new TaskList({ storage, key: 'tasks' })
      await list.create({ content: 'Review auth' })

      await list.clear()

      expect(await list.list()).toEqual([])
      expect(await storage.read('tasks')).toBeNull()
    })
  })

  describe('render', () => {
    it('shows derived blocked state, owner, and blockers', async () => {
      const list = createList()
      const first = await list.create({ content: 'Write parser', assignee: 'parser-owner' })
      await list.create({ content: 'Ship', dependsOn: [first.id] })
      await list.update(first.id, { status: 'in_progress' })

      expect(await list.render()).toBe(
        '  task-1 [in_progress] @parser-owner Write parser\n  task-2 [blocked] unassigned Ship (waiting on task-1)'
      )
    })

    it('leaves out the id and owner on a list with one owner', async () => {
      const list = createList(false)
      await list.create({ content: 'Ship', status: 'in_progress', activeForm: 'Shipping' })

      expect(await list.render()).toBe('  [in_progress] Shipping')
    })

    it('says so when the list is empty', async () => {
      expect(await createList().render()).toBe('The task list is empty.')
    })
  })

  describe('stored data', () => {
    it('fills in the fields a stored list is missing', async () => {
      const storage = new InMemoryStorage()
      const partial = [{ content: 'Ship', activeForm: 'Shipping', status: 'in_progress' }]
      await storage.write('tasks', new TextEncoder().encode(JSON.stringify(partial)))

      expect(await new TaskList({ storage, key: 'tasks' }).list()).toEqual([
        { id: 'task-1', content: 'Ship', activeForm: 'Shipping', status: 'in_progress', dependsOn: [] },
      ])
    })
  })
})
