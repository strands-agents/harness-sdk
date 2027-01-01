import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { devFailedTurnRecord } from '../../src/dev/failed-turns.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

describe('devFailedTurnRecord', () => {
  it.each([
    ['NotJson', 'not json'],
    ['NoList', '{"prompt":"a","error":"b"}'],
  ])('shouldGiveNoTurnsWhenTheFileHas%s', async (_name, contents) => {
    const directory = await temporaryDirectory()
    const folder = join(directory, '.strands', 'state', 'failed-turns')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'session-1.json'), contents)

    expect((await devFailedTurnRecord(directory, 'session-1')).saved).toEqual([])
  })

  it('shouldDropEntriesThatAreNotTurnsAndRemoveTerminalControls', async () => {
    const directory = await temporaryDirectory()
    const folder = join(directory, '.strands', 'state', 'failed-turns')
    await mkdir(folder, { recursive: true })
    await writeFile(
      join(folder, 'session-1.json'),
      JSON.stringify([{ prompt: 'ok\u001b[31m', error: 'boom' }, { prompt: 1 }, 'text'])
    )

    expect((await devFailedTurnRecord(directory, 'session-1')).saved).toEqual([{ prompt: 'ok', error: 'boom' }])
  })
})
