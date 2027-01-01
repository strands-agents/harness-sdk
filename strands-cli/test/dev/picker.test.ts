import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceFolderInUse } from '../../src/dev/errors.js'
import {
  chooseHarness,
  editHarnessName,
  harnessNameProblem,
  HarnessPicker,
  WorkspaceReplacementConfirmation,
} from '../../src/dev/picker.js'
import type { DiscoveredHarness } from '../../src/dev/search.js'
import * as terminal from '../../src/terminal/terminal.js'
import { StartupContentRows } from '../../src/ui/startup.js'
import { captureFrame, render, ttyInput, ttyOutput } from '../fixtures/terminal.js'

const harness = {
  name: 'Project harness',
  entrypoint: '/project/agent.py',
  root: '/project',
  language: 'python' as const,
}

afterEach(() => vi.restoreAllMocks())

type PickerProps = Parameters<typeof HarnessPicker>[0]

const cli = { name: 'Saved profile', path: '/home/test/.strands/cli.toml' }

/** Renders the picker with one found harness; `rows` are the rows the startup screen gives it. */
const mount = (
  props: Partial<PickerProps> = {},
  { columns = 100, height = 36, rows }: { columns?: number; height?: number; rows?: number } = {}
) => {
  const input = ttyInput()
  const output = ttyOutput(columns, height)
  const frame = captureFrame(output)
  const selected = vi.fn()
  const picker = (next: Partial<PickerProps> = {}) =>
    createElement(HarnessPicker, { harnesses: [harness], onSelect: selected, ...props, ...next })
  const instance = render(
    rows === undefined ? picker() : createElement(StartupContentRows, { value: rows }, picker()),
    { stdin: input, stdout: output }
  )
  const rerender = (next: Partial<PickerProps>): void => instance.rerender(picker(next))
  return { input, output, frame, text: () => frame().join('\n'), selected, instance, rerender }
}

describe('HarnessPicker', () => {
  it('shouldOfferCreationWhenOnlyTheBaseCliExists', async () => {
    const { input, text, selected } = mount({
      cli,
      harnesses: [],
    })
    await vi.waitFor(() => expect(text()).toContain('Create a new harness'))

    input.write('\u001b[B')
    await vi.waitFor(() => expect(text()).toContain('› Create a new harness'))
    input.write('\r')
    await vi.waitFor(() => expect(text()).toContain('Language: python'))
    input.write('\t')
    await vi.waitFor(() => expect(text()).toContain('Language: typescript'))
    input.write('\r')

    await vi.waitFor(() =>
      expect(selected).toHaveBeenCalledWith({ kind: 'create', name: 'new-harness', language: 'typescript' })
    )
  })

  it('shouldHideTheBaseCliAndWarnWhenNoCliOptionIsGiven', async () => {
    const { input, frame, selected } = mount({
      warning: 'When you select an agent, strands dev deletes your current agent.',
    })
    await vi.waitFor(() => expect(frame().join('\n')).toContain('Select a harness'))

    const text = frame().join('\n')
    expect(text).toContain('When you select an agent, strands dev deletes your current agent.')
    expect(text).not.toContain('Base CLI')
    expect(text).not.toContain('Global Harness')
    expect(text).toContain('1 / 2')
    expect(text).toContain('Source: /project/agent.py')
    input.write('\r')

    await vi.waitFor(() => expect(selected).toHaveBeenCalledWith({ kind: 'discovered', harness }))
  })

  const withFolder = (harnesses: (typeof harness)[] = [harness]) =>
    mount({ cli, harnesses, folderFor: () => ({ path: '/work/strands-dev', detected: false }) })

  it('shouldOpenTheDetectedWorkspaceWithoutAskingForAFolder', async () => {
    const { input, text, selected } = mount({
      cli,
      harnesses: [],
      folderFor: () => ({ path: '/home/test/.strands/strands-dev', detected: true }),
    })
    await vi.waitFor(() => expect(text()).toContain('Select a harness'))
    expect(text()).toContain('Enter open')

    input.write('\r')

    await vi.waitFor(() => expect(selected).toHaveBeenCalledWith({ kind: 'cli' }, '/home/test/.strands/strands-dev'))
    expect(text()).not.toContain('Create a workspace')
  })

  it('shouldSubmitTheEditedFolderWhenTheUserChangesIt', async () => {
    const { input, text, selected } = withFolder()
    await vi.waitFor(() => expect(text()).toContain('Select a harness'))
    input.write('\r')
    await vi.waitFor(() => expect(text()).toMatch(/Workspace folder: \/work▌?\s*$/m))

    input.write('/my-agents')
    await vi.waitFor(() => expect(text()).toContain('Workspace folder: /work/my-agents'))
    input.write('\r')

    await vi.waitFor(() => expect(selected).toHaveBeenCalledWith({ kind: 'cli' }, '/work/my-agents'))
  })

  it('shouldReturnToTheListWhenEscapeIsPressedInTheFolderStep', async () => {
    const { input, text, selected } = withFolder()
    await vi.waitFor(() => expect(text()).toContain('Select a harness'))
    input.write('\r')
    await vi.waitFor(() => expect(text()).toContain('Create a workspace'))

    input.write('\u001b')
    await vi.waitFor(() => expect(text()).toContain('Select a harness'))
    expect(selected).not.toHaveBeenCalled()
    input.write('\u001b')

    await vi.waitFor(() => expect(selected).toHaveBeenCalledWith(undefined))
  })

  it('shouldRequireAFolderBeforeContinuing', async () => {
    const { input, text, selected } = withFolder()
    await vi.waitFor(() => expect(text()).toContain('Select a harness'))
    input.write('\r')
    await vi.waitFor(() => expect(text()).toMatch(/Workspace folder: \/work▌?\s*$/m))

    input.write('\u0015')
    await vi.waitFor(() => expect(text()).not.toContain('Workspace folder: /work'))
    input.write('\r')

    await vi.waitFor(() => expect(text()).toContain('Enter a workspace folder.'))
    expect(selected).not.toHaveBeenCalled()
  })

  it('shouldReturnToTheListWhenEscapeIsPressedAfterTheNewHarnessForm', async () => {
    const { input, text, selected } = withFolder([])
    await vi.waitFor(() => expect(text()).toContain('Select a harness'))
    input.write('\u001b[B')
    await vi.waitFor(() => expect(text()).toContain('› Create a new harness'))
    input.write('\r')
    await vi.waitFor(() => expect(text()).toContain('Create a harness'))
    input.write('\r')
    await vi.waitFor(() => expect(text()).toContain('Create a workspace'))

    input.write('\u001b')

    await vi.waitFor(() => expect(text()).toContain('Select a harness'))
    expect(selected).not.toHaveBeenCalled()
  })

  const withOccupiedFolder = (selected: PickerProps['onSelect']) => {
    const { input, frame } = mount(
      {
        cli,
        harnesses: [],
        folderFor: () => ({
          path: '/home/test/.strands/strands-dev',
          detected: false,
          occupiedBy: 'Strands harness (/desk/agent.py)',
        }),
        onSelect: selected,
      },
      { height: 40 }
    )
    return { input, text: () => frame().join('\n').replace(/\s+/gu, ' ') }
  }
  const inUse = () => new WorkspaceFolderInUse('/home/test/.strands/strands-dev', 'Strands harness (/desk/agent.py)')

  it('shouldReplaceTheFolderOnlyAfterTheUserTypesDelete', async () => {
    const selected = vi.fn().mockRejectedValueOnce(inUse()).mockResolvedValueOnce(undefined)
    const { input, text } = withOccupiedFolder(selected)
    await vi.waitFor(() => expect(text()).toContain('Select a harness'))
    input.write('\r')
    await vi.waitFor(() => expect(text()).toContain('Create a workspace'))
    input.write('\r')

    await vi.waitFor(() => expect(text()).toContain('DELETE workspace and replace?'))
    expect(text()).toContain('Current workspace: Strands harness (/desk/agent.py)')
    expect(text()).toContain('Replacement: Base CLI · Saved profile')
    // The question is on screen before its input reads keys.
    await vi.waitFor(() => expect(text()).toContain('Type DELETE to confirm: ▏'))
    input.write('DELET')
    await vi.waitFor(() => expect(text()).toContain('Type DELETE to confirm: DELET▏'))
    input.write('\r')
    await vi.waitFor(() => expect(text()).toContain('Type DELETE exactly to confirm'))
    expect(selected).toHaveBeenCalledTimes(1)
    input.write('E')
    await vi.waitFor(() => expect(text()).toContain('Type DELETE to confirm: DELETE▏'))
    input.write('\r')

    await vi.waitFor(() =>
      expect(selected).toHaveBeenLastCalledWith({ kind: 'cli' }, '/home/test/.strands/strands-dev', true)
    )
    expect(selected).toHaveBeenNthCalledWith(1, { kind: 'cli' }, '/home/test/.strands/strands-dev')
  })

  it('shouldReturnToTheFolderStepWhenTheUserCancelsTheReplacement', async () => {
    const selected = vi.fn().mockRejectedValueOnce(inUse())
    const { input, text } = withOccupiedFolder(selected)
    await vi.waitFor(() => expect(text()).toContain('Select a harness'))
    input.write('\r')
    await vi.waitFor(() => expect(text()).toContain('Create a workspace'))
    input.write('\r')
    await vi.waitFor(() => expect(text()).toContain('DELETE workspace and replace?'))

    input.write('\u001b')

    await vi.waitFor(() => expect(text()).toContain('Create a workspace'))
    expect(text()).not.toContain('DELETE workspace and replace?')
    expect(selected).toHaveBeenCalledTimes(1)
  })

  const withPlacement = () => {
    const other = { ...harness, name: 'Other harness', entrypoint: '/other/agent.py', root: '/other' }
    const mounted = mount({
      cli,
      harnesses: [harness, other],
      folderFor: (choice) =>
        choice.kind === 'cli'
          ? { path: '/launch/strands-dev', detected: false }
          : choice.kind === 'discovered'
            ? { path: `${choice.harness.root}/strands-dev`, detected: false }
            : undefined,
      newProject: '/launch/strands-workspace',
    })
    return { ...mounted, other }
  }

  it('shouldCreateInTheLaunchFolderWithoutAFolderStepWhenTheNewHarnessHasNoFolder', async () => {
    const { input, text, selected } = withPlacement()
    await vi.waitFor(() => expect(text()).toContain('Select a harness'))
    input.write('\u001b[A')
    await vi.waitFor(() => expect(text()).toContain('Source: /launch/strands-workspace'))
    input.write('\r')
    await vi.waitFor(() => expect(text()).toContain('Folder: /launch/strands-workspace'))
    expect(text()).toContain('Enter create')
    input.write('\r')

    await vi.waitFor(() =>
      expect(selected).toHaveBeenCalledWith({ kind: 'create', name: 'new-harness', language: 'python' })
    )
    expect(text()).not.toContain('Create a workspace')
  })

  const createForm = async (props: Partial<PickerProps> = {}) => {
    const { input, text, selected, instance } = mount({ harnesses: [], ...props })
    await vi.waitFor(() => expect(text()).toContain('› Create a new harness'))
    input.write('\r')
    await vi.waitFor(() => expect(text()).toContain('› Name: new-harness'))
    const press = async (key: string): Promise<void> => {
      input.write(key)
      await instance.waitUntilRenderFlush()
    }
    return { input, press, text, selected }
  }

  it('shouldShowTheModelNoticeOnlyForTheLanguageThatCannotLoadTheModelModule', async () => {
    const notice = 'Python cannot load the model module custom.mjs.'
    const { input, text } = await createForm({
      modelNotice: (language) => (language === 'typescript' ? notice : undefined),
    })

    input.write('\u001b[B')
    await vi.waitFor(() => expect(text()).toContain('› Language: python'))
    expect(text()).not.toContain(notice)
    input.write('\u001b[C')

    await vi.waitFor(() => expect(text()).toContain('› Language: typescript'))
    await vi.waitFor(() => expect(text()).toContain(notice))
  })

  it('shouldEditTheNameOnlyWhenTheNameFieldIsSelected', async () => {
    const { input, text, selected } = await createForm()
    input.write('\u001b[B')
    await vi.waitFor(() => expect(text()).toContain('› Language: python'))

    input.write('x')
    input.write('\u001b[A')
    await vi.waitFor(() => expect(text()).toContain('› Name: new-harness'))
    input.write('y')
    await vi.waitFor(() => expect(text()).toContain('Name: new-harnessy'))
    input.write('\r')

    await vi.waitFor(() =>
      expect(selected).toHaveBeenCalledWith({ kind: 'create', name: 'new-harnessy', language: 'python' })
    )
  })

  it.each([
    ['an empty name', ['\u0015'], 'Enter a name.'],
    ['a dot', ['\u0015', '.'], 'Enter a name other than "." or "..".'],
    ['two dots', ['\u0015', '..'], 'Enter a name other than "." or "..".'],
  ])('shouldSayWhatTheNameNeedsWhenEnterIsPressedWith %s', async (_case, keys, message) => {
    const { press, text, selected } = await createForm()
    for (const key of keys) await press(key)

    await press('\r')

    await vi.waitFor(() => expect(text()).toContain(message))
    expect(selected).not.toHaveBeenCalled()
  })

  const manyProjects = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      ...harness,
      name: `Project ${index + 1}`,
      entrypoint: `/project-${index + 1}/agent.py`,
    }))

  it.each([10, 12, 16, 24])('shouldSeparateTheSectionsAndSourceWithin%sRows', async (rows) => {
    const { input, frame, text } = mount(
      {
        cli: { name: 'Saved profile' },
        harnesses: [],
        discovery: 'running',
      },
      { height: 50, rows }
    )
    const expectSpacing = (): void => {
      const lines = frame()
      const base = lines.findIndex((line) => line.includes('Base CLI'))
      const projects = lines.findIndex((line) => line.includes('Discovered Harnesses'))
      const searching = lines.findIndex((line) => line.includes('Searching for local harnesses'))
      const create = lines.findIndex((line) => line.includes('Create a new harness'))
      expect(projects).toBe(base + (rows >= 12 ? 2 : 1))
      expect(lines[base - 1]).toContain('Global Harness')
      expect(lines[create - 1]).toContain('New Harness')
      if (rows >= 12) {
        expect(lines[base + 1]?.trim()).toBe('')
        expect(lines[searching + 1]?.trim()).toBe('')
      }
      if (rows >= 16) expect(lines[create + 1]?.trim()).toBe('')
      expect(lines.length).toBeLessThanOrEqual(rows)
    }
    await vi.waitFor(() => expect(text()).toContain('› Base CLI'))
    expectSpacing()
    input.write('\u001b[B')
    await vi.waitFor(() => expect(text()).toContain('› Create a new harness'))
    expectSpacing()
  })

  it.each(['running', { failed: 'Search unavailable' }] as const)(
    'shouldNotCountDiscoveryStatusAsAProjectWhenDiscoveryIs%j',
    async (discovery) => {
      const { input, frame, text } = mount(
        {
          cli: { name: 'Saved profile' },
          harnesses: manyProjects(12),
          discovery,
        },
        { height: 50, rows: 12 }
      )
      await vi.waitFor(() => expect(text()).toContain('› Base CLI'))
      expect(text()).toMatch(/1–\d+ of 12/)
      expect(text()).toContain(discovery === 'running' ? 'Searching for local harnesses' : 'Search stopped')
      expect(frame().length).toBeLessThanOrEqual(12)
      input.write('\u001b[A')
      await vi.waitFor(() => expect(text()).toContain('› Create a new harness'))
      expect(text()).toMatch(/1–\d+ of 12/)
      input.write('\u001b[A')
      input.write('\u001b[D')
      await vi.waitFor(() => expect(text()).toContain('› Project 12 '))
      expect(text()).toMatch(/\d+–12 of 12/)
      expect(frame().length).toBeLessThanOrEqual(12)
    }
  )

  it('shouldAskForANewSearchWhenTheUserPressesR', async () => {
    const onRefresh = vi.fn()
    const { input, text } = mount({
      cli,
      discovery: 'done',
      onRefresh,
    })
    await vi.waitFor(() => expect(text()).toContain('r refresh'))

    input.write('r')

    await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1))
  })

  /** Opens the selector with `search`. `shown` lists the pickers it showed, and `close` cancels the selection. */
  const choosing = (search: NonNullable<Parameters<typeof chooseHarness>[0]['search']>) => {
    const show = vi.fn()
    const running = chooseHarness(
      { cli: { name: 'Saved profile' }, harnesses: [], search },
      { signal: new AbortController().signal, show },
      vi.fn()
    )
    const shown = () =>
      show.mock.calls
        .map(([content]) => content as { type: unknown; props: PickerProps } | undefined)
        .filter((content) => content?.type === HarnessPicker)
        .map((content) => content!.props)
    const close = async (): Promise<void> => {
      await shown().at(-1)!.onSelect(undefined)
      expect(await running).toBeUndefined()
    }
    return { shown, close }
  }

  it('shouldOpenTheSelectorBeforeTheSearchEndsAndAddHarnessesAsTheyAreFound', async () => {
    let report: (found: DiscoveredHarness) => void = () => undefined
    let finish: () => void = () => undefined
    let searchSignal: AbortSignal | undefined
    const { shown, close } = choosing((found, signal) => {
      report = found
      searchSignal = signal
      return new Promise((resolve) => {
        finish = () => resolve({ harnesses: [] })
      })
    })

    expect(shown()).toHaveLength(1)
    expect(shown()[0]).toMatchObject({ harnesses: [], discovery: 'running' })
    report(harness)
    await vi.waitFor(() => expect(shown().at(-1)?.harnesses).toEqual([harness]))
    expect(shown().at(-1)?.discovery).toBe('running')
    finish()
    await vi.waitFor(() => expect(shown().at(-1)?.discovery).toBe('done'))
    await close()

    expect(searchSignal?.aborted).toBe(true)
  })

  it('shouldSearchAgainAndShowOnlyTheHarnessesItFindsWhenThePickerAsksForARefresh', async () => {
    const edited = { ...harness, name: 'Edited harness' }
    const downloaded = { ...harness, name: 'Downloaded harness', entrypoint: '/downloads/agent.ts', root: '/downloads' }
    const results = [
      { harnesses: [harness, { ...harness, entrypoint: '/old/agent.py', root: '/old' }] },
      { harnesses: [edited, downloaded] },
    ]
    const search = vi.fn(async () => results.shift()!)
    const { shown, close } = choosing(search)
    await vi.waitFor(() => expect(shown().at(-1)?.discovery).toBe('done'))

    shown().at(-1)!.onRefresh!()

    expect(shown().at(-1)).toMatchObject({ harnesses: [], discovery: 'running' })
    await vi.waitFor(() => expect(shown().at(-1)?.discovery).toBe('done'))
    expect(shown().at(-1)?.harnesses).toEqual([edited, downloaded])
    expect(search).toHaveBeenCalledTimes(2)
    await close()
  })

  it('shouldStopTheRunningSearchAndIgnoreItsLateResultsWhenThePickerAsksForARefresh', async () => {
    const searches: { report: (found: DiscoveredHarness) => void; signal: AbortSignal; finish: () => void }[] = []
    const { shown, close } = choosing(
      (found, signal) =>
        new Promise((resolve) => {
          searches.push({ report: found, signal, finish: () => resolve({ harnesses: [] }) })
        })
    )
    await vi.waitFor(() => expect(searches).toHaveLength(1))

    shown().at(-1)!.onRefresh!()
    await vi.waitFor(() => expect(searches).toHaveLength(2))
    searches[0]!.report({ ...harness, name: 'Stale harness' })
    searches[0]!.finish()
    searches[1]!.report(harness)
    searches[1]!.finish()

    await vi.waitFor(() => expect(shown().at(-1)?.discovery).toBe('done'))
    expect(searches[0]!.signal.aborted).toBe(true)
    expect(searches[1]!.signal.aborted).toBe(false)
    expect(shown().at(-1)?.harnesses).toEqual([harness])
    await close()
    expect(searches[1]!.signal.aborted).toBe(true)
  })

  it('shouldShowWhyTheSearchStoppedWhenItFails', async () => {
    const { shown, close } = choosing(async () => {
      throw new Error('EACCES: permission denied, scandir /root')
    })

    await vi.waitFor(() =>
      expect(shown().at(-1)).toMatchObject({
        discovery: { failed: 'EACCES: permission denied, scandir /root' },
      })
    )
    await close()
  })
})

describe('WorkspaceReplacementConfirmation', () => {
  const confirmation = (replacement = 'Other agent · /agents/other/agent.ts') => {
    const input = ttyInput()
    const output = ttyOutput(120, 35)
    const frame = captureFrame(output)
    const confirm = vi.fn()
    const cancel = vi.fn()
    render(
      createElement(WorkspaceReplacementConfirmation, {
        directory: '/workspace/strands-dev',
        replacement,
        onConfirm: confirm,
        onCancel: cancel,
      }),
      { stdin: input, stdout: output }
    )
    return { input, text: () => frame().join('\n'), confirm, cancel }
  }

  it('shouldCopyTheConfirmationErrorWithoutTypingIntoTheApprovalWhenControlYIsPressed', async () => {
    const copy = vi.spyOn(terminal, 'copyTerminalText').mockResolvedValue(true)
    const { input, text } = confirmation()
    await vi.waitFor(() => expect(text()).toContain('This is a DELETE operation.'))
    input.write('DEL')
    await vi.waitFor(() => expect(text()).toContain('confirm: DEL▏'))
    input.write('\r')
    await vi.waitFor(() => expect(text()).toContain('Enter confirm · Ctrl+Y copy error · Esc back'))

    input.write('\u0019')

    await vi.waitFor(() => expect(copy).toHaveBeenCalledOnce())
    expect(copy.mock.calls[0]![0]).toBe('Type DELETE exactly to confirm, or press Esc to select a different agent.')
    expect(text()).toContain('confirm: DEL▏')
    copy.mockRestore()
  })
})

const allowedCharacters = 'Use letters, digits, ".", "_", and "-".'
const atEnd = (value: string) => ({ value, cursor: value.length })

describe('editHarnessName', () => {
  it.each([
    [' ', 'name', 'space'],
    ['/', 'name', '"/"'],
    [' /x', 'namex', 'space and "/"'],
    ['support agent/v2', 'namesupportagentv2', 'space and "/"'],
    ['a\tb', 'nameab', 'tab'],
    ['bot\n', 'namebot', 'line break'],
    ['café', 'namecaf', '"é"'],
    ['a b c#', 'nameabc', 'space and "#"'],
    ['a\u0000b', 'nameab', 'control character'],
    ['a\u200bb', 'nameab', 'invisible character'],
  ])('shouldKeepTheAllowedCharactersAndNameTheRemovedOnesWhenTheInputIs %j', (input, value, removed) => {
    expect(editHarnessName(atEnd('name'), input, {})).toEqual({
      ...atEnd(value),
      notice: `Removed ${removed}. ${allowedCharacters}`,
    })
  })

  it('shouldCutTheInputAtTheLimitWhenTheNameWouldBeTooLong', () => {
    const field = atEnd('a'.repeat(60))

    const edited = editHarnessName(field, 'bcdefgh', {})

    expect(edited).toEqual({ ...atEnd(`${'a'.repeat(60)}bcde`), notice: 'A name can have at most 64 characters.' })
  })

  it.each([
    ['left', { leftArrow: true }, '', 2, { value: 'name', cursor: 1 }],
    ['right', { rightArrow: true }, '', 1, { value: 'name', cursor: 2 }],
    ['backspace', { backspace: true }, '', 2, { value: 'nme', cursor: 1 }],
    ['delete character', {}, '\u007f', 2, { value: 'nme', cursor: 1 }],
    ['control U', { ctrl: true }, 'u', 2, { value: 'me', cursor: 0 }],
  ])('shouldEditWithoutANoticeWhenTheKeyIs %s', (_case, key, input, cursor, expected) => {
    const field = { value: 'name', cursor, notice: `Removed space. ${allowedCharacters}` }

    expect(editHarnessName(field, input, key)).toEqual(expected)
  })
})

describe('harnessNameProblem', () => {
  it.each([
    ['', 'Enter a name.'],
    ['.', 'Enter a name other than "." or "..".'],
    ['..', 'Enter a name other than "." or "..".'],
  ])('shouldSayWhatTheNameNeedsWhenTheNameIs %j', (name, problem) => {
    expect(harnessNameProblem(name)).toBe(problem)
  })
})
