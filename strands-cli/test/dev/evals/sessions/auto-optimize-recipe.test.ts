import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  autoOptimizeDecidedFlags,
  autoOptimizeRecipeFile,
  readAutoOptimizeRecipe,
  writeAutoOptimizeRecipe,
} from '../../../../src/dev/evals/sessions/auto-optimize-recipe.js'
import { temporaryDirectory } from '../../../fixtures/tempdir.js'

const AT = new Date('2026-12-01T15:00:00.000Z')
const FLAGS = ['--tune', 'tools', '--max-iterations', '2']
const accept = (): void => undefined

describe('the auto-optimize recipe', () => {
  it('shouldSaveTheRecipeInTheStrandsDevFolderAndReadItBack', async () => {
    const directory = await temporaryDirectory()

    await writeAutoOptimizeRecipe(directory, FLAGS, { validate: accept, now: () => AT })

    expect(autoOptimizeRecipeFile(directory)).toBe(join(directory, 'auto-optimize.json'))
    expect(JSON.parse(await readFile(autoOptimizeRecipeFile(directory), 'utf8'))).toEqual({
      version: 1,
      flags: FLAGS,
      approvedAt: AT.toISOString(),
    })
    expect(await readAutoOptimizeRecipe(directory)).toEqual({ version: 1, flags: FLAGS, approvedAt: AT.toISOString() })
  })

  it('shouldReadNoRecipeWhenTheFileIsMissing', async () => {
    expect(await readAutoOptimizeRecipe(await temporaryDirectory())).toBeUndefined()
  })

  it.each([
    ['not json', '{'],
    ['another version', JSON.stringify({ version: 2, flags: [], approvedAt: AT.toISOString() })],
    ['flags that are not text', JSON.stringify({ version: 1, flags: [3], approvedAt: AT.toISOString() })],
    ['no approval time', JSON.stringify({ version: 1, flags: [] })],
  ])('shouldReadNoRecipeWhenTheFileHas%s', async (_name, content) => {
    const directory = await temporaryDirectory()
    await mkdir(directory, { recursive: true })
    await writeFile(autoOptimizeRecipeFile(directory), content)

    expect(await readAutoOptimizeRecipe(directory)).toBeUndefined()
  })

  it('shouldRejectFlagsThatTheOptimizerWouldRejectAndSaveNothing', async () => {
    const directory = await temporaryDirectory()
    const validate = (flags: readonly string[]): void => {
      if (flags.includes('nope')) throw new Error('--tune nope is not a knob that strands dev tunes.')
    }

    await expect(writeAutoOptimizeRecipe(directory, ['--tune', 'nope'], { validate })).rejects.toThrow(
      '--tune nope is not a knob that strands dev tunes.'
    )
    expect(await readAutoOptimizeRecipe(directory)).toBeUndefined()
  })
})

describe('the parts that the agent decides for each run', () => {
  it('shouldSaveAndReadThePartsTheAgentDecides', async () => {
    const directory = await temporaryDirectory()

    await writeAutoOptimizeRecipe(directory, ['--max-iterations', '1'], {
      validate: accept,
      now: () => AT,
      decide: ['knobs', 'objective'],
    })

    expect(await readAutoOptimizeRecipe(directory)).toEqual({
      version: 1,
      flags: ['--max-iterations', '1'],
      decide: ['knobs', 'objective'],
      approvedAt: AT.toISOString(),
    })
  })

  it.each([
    ['a part it does not know', ['knobs', 'weather']],
    ['a part twice', ['knobs', 'knobs']],
  ])('shouldReadNoRecipeWhenItDecides%s', async (_case, decide) => {
    const directory = await temporaryDirectory()
    await writeFile(
      autoOptimizeRecipeFile(directory),
      JSON.stringify({ version: 1, flags: [], decide, approvedAt: AT.toISOString() })
    )

    expect(await readAutoOptimizeRecipe(directory)).toBeUndefined()
  })

  it('shouldRejectARecipeThatFixesAPartItAlsoLetsTheAgentDecide', async () => {
    const directory = await temporaryDirectory()

    await expect(
      writeAutoOptimizeRecipe(directory, ['--tune', 'tools'], { validate: accept, decide: ['knobs'] })
    ).rejects.toThrow('--tune sets the knobs, which the agent decides for each run. Leave it out of the flags.')
  })

  it('shouldTakeTheFlagsOfThePartsTheAgentDecides', () => {
    const decided = autoOptimizeDecidedFlags(
      ['--tune', 'tools', '--objective', 'Minimize(tokens, scale=1000)', '--max-rollouts=200'],
      ['knobs', 'objective', 'budget']
    )

    expect(decided).toEqual(['--tune', 'tools', '--objective', 'Minimize(tokens, scale=1000)', '--max-rollouts=200'])
  })

  it.each([
    [['--tune', 'tools'], ['objective'], '--tune sets the knobs, which the recipe fixes.'],
    [['--constraint', 'tokens<=4000'], ['knobs'], '--constraint sets the constraints, which the recipe fixes.'],
    [['--seed', '3'], ['budget'], 'The agent cannot set --seed.'],
    [['tools'], ['knobs'], 'tools is not a flag.'],
  ])('shouldRejectFlagsOfTheAgentOutsideThePartsItDecides %j', (flags, decide, message) => {
    expect(() => autoOptimizeDecidedFlags(flags, decide as never)).toThrow(message)
  })
})
