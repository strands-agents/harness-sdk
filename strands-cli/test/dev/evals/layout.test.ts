import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { listEvalsOptimizations, listEvaluationRuns, evalsStampTime } from '../../../src/dev/evals/layout.js'
import { temporaryDirectory } from '../../fixtures/tempdir.js'

const STAMP = '20261111-150405'

const makeFolders = (folders: readonly string[]): Promise<unknown> =>
  Promise.all(folders.map((folder) => mkdir(folder, { recursive: true })))

describe('run stamps', () => {
  it.each(['.venv', 'notes', '20261111-1504', `${STAMP}-refunds`])('shouldReadNoTimeWhen%sIsNotAStamp', (name) => {
    expect(evalsStampTime(name)).toBeUndefined()
  })
})

describe('run lists', () => {
  it.each([
    { label: 'TestRuns', kind: 'runs', other: 'optimizations', list: listEvaluationRuns },
    { label: 'Optimizations', kind: 'optimizations', other: 'runs', list: listEvalsOptimizations },
  ])('shouldListEveryHomeOldestFirstWhenTheWorkspaceHas$label', async ({ kind, other, list }) => {
    const directory = await temporaryDirectory()
    const refunds = join(directory, 'experiments/refunds')
    const billing = join(directory, 'experiments/billing')
    const outside = join(directory, 'tmp/.state/outside-experiments/legacy')
    await makeFolders([
      join(refunds, kind, `${STAMP}-10`),
      join(refunds, kind, `${STAMP}-2`),
      join(refunds, kind, STAMP),
      join(refunds, kind, 'notes'),
      join(refunds, other, '20261111-100000'),
      join(billing, kind, '20261111-120000'),
      join(outside, kind, '20261110-090000'),
    ])

    const listed = await list(directory)

    expect(listed.map(({ folder }) => folder)).toEqual([
      join(outside, kind, '20261110-090000'),
      join(billing, kind, '20261111-120000'),
      join(refunds, kind, STAMP),
      join(refunds, kind, `${STAMP}-2`),
      join(refunds, kind, `${STAMP}-10`),
    ])
    expect(listed[0]).toEqual({
      home: outside,
      name: 'legacy',
      folder: join(outside, kind, '20261110-090000'),
      stamp: '20261110-090000',
    })
  })
})
