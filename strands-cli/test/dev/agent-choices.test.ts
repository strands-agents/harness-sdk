import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { saveAgentChoices } from '../../src/dev/agent-choices.js'
import { AgentOptionConflict, AgentOptionsNotEditable } from '../../src/dev/agent-options.js'
import { effectiveOptions } from '../fixtures/effective-options.js'
import { pythonExecutable } from '../fixtures/python-runtime.js'
import { temporaryDirectory } from '../fixtures/tempdir.js'

const SONNET = 'us.anthropic.claude-sonnet-4-5-20250929-v1:0'

const agent = async (language: 'typescript' | 'python', source: string) => {
  const root = await temporaryDirectory()
  const entrypoint = join(root, language === 'python' ? 'agent.py' : 'agent.ts')
  await writeFile(entrypoint, source)
  return { root, entrypoint, config: { language } }
}

const typescriptAgent = (model: string, prelude = '') => `import { createHarness } from '@strands-agents/harness'
import { BedrockModel } from '@strands-agents/sdk/models/bedrock'
${prelude}
export const agent = await createHarness({
  name: 'Demo',
  ${model},
})
`

afterEach(() => vi.unstubAllEnvs())

describe('saving effort into a TypeScript agent', () => {
  it('shouldWriteTheEffortOptionWhenTheModelIsAnIdString', async () => {
    const workspace = await agent('typescript', typescriptAgent(`model: 'bedrock/${SONNET}'`))

    expect(await saveAgentChoices(workspace, { effort: 'low' })).toBe(true)

    expect(await readFile(workspace.entrypoint, 'utf8')).toBe(
      typescriptAgent(`model: 'bedrock/${SONNET}',\n  effort: 'low'`)
    )
  })

  it('shouldAddTheReasoningFieldsToTheModelObjectWhenTheModelIsBuiltInline', async () => {
    const workspace = await agent(
      'typescript',
      typescriptAgent(`model: new BedrockModel({ modelId: '${SONNET}', region: 'us-west-2' })`)
    )

    await saveAgentChoices(workspace, { effort: 'low' })

    expect(await readFile(workspace.entrypoint, 'utf8')).toBe(
      typescriptAgent(
        `model: new BedrockModel({ modelId: '${SONNET}', region: 'us-west-2', additionalRequestFields: { thinking: { type: 'enabled', budget_tokens: 2048 } } })`
      )
    )
  })

  it('shouldReplaceOnlyTheReasoningFieldsWhenTheModelObjectIsAVariable', async () => {
    const prelude = `
const model = new BedrockModel({
  modelId: '${SONNET}',
  additionalRequestFields: { thinking: { type: 'enabled', budget_tokens: 2048 }, anthropic_beta: ['beta'] },
})
`
    const workspace = await agent('typescript', typescriptAgent('model', prelude))

    await saveAgentChoices(workspace, { effort: 'medium' }, { effort: 'low' })

    const source = await readFile(workspace.entrypoint, 'utf8')
    expect(source).toContain(`modelId: '${SONNET}',\n  additionalRequestFields: {\n    anthropic_beta: ['beta'],`)
    expect(source).toContain('budget_tokens: 8192')
    expect(source).not.toContain('effort:')
  })

  it('shouldRemoveTheReasoningFieldsWhenTheEffortIsOff', async () => {
    const prelude = `
const model = new BedrockModel({
  modelId: '${SONNET}',
  additionalRequestFields: { thinking: { type: 'enabled', budget_tokens: 2048 } },
  region: 'us-west-2',
})
`
    const workspace = await agent('typescript', typescriptAgent('model', prelude))

    await saveAgentChoices(workspace, { effort: 'off' })

    expect(await readFile(workspace.entrypoint, 'utf8')).toBe(
      typescriptAgent(
        'model',
        `
const model = new BedrockModel({
  modelId: '${SONNET}',
  region: 'us-west-2',
})
`
      )
    )
  })

  it('shouldRefuseWhenTheModelRunsAtAnotherEffortThanExpected', async () => {
    const workspace = await agent('typescript', typescriptAgent(`model: new BedrockModel({ modelId: '${SONNET}' })`))

    await expect(saveAgentChoices(workspace, { effort: 'high' }, { effort: 'low' })).rejects.toThrow(
      new AgentOptionConflict('agent.ts now runs its model at effort "off", not "low". Review the change again.')
    )
  })

  it.each([
    [
      'a model from a loaded module',
      `model: extensions['model']`,
      'agent.ts builds its model in code that strands dev cannot read. Set effort on that model yourself.',
    ],
    [
      'an unsupported model class',
      `model: new OllamaModel({ modelId: 'llama3' })`,
      'agent.ts: strands dev can set effort only on BedrockModel, AnthropicModel, OpenAIModel objects, not on OllamaModel. Set effort on that model yourself.',
    ],
    [
      'a spread that may replace the model object',
      `model: new BedrockModel({ modelId: '${SONNET}' }),\n  ...shared`,
      'agent.ts builds its model in code that strands dev cannot read. Set effort on that model yourself.',
    ],
    [
      'reasoning fields set in code',
      `model: new BedrockModel({ modelId: '${SONNET}', additionalRequestFields: fields })`,
      'agent.ts sets the BedrockModel additionalRequestFields in code. Set effort on that model yourself.',
    ],
  ])('shouldExplainWhyTheEffortCannotBeSavedWhenTheAgentUses %s', async (_case, model, message) => {
    const source = typescriptAgent(model)
    const workspace = await agent('typescript', source)

    await expect(saveAgentChoices(workspace, { effort: 'low' })).rejects.toThrow(new AgentOptionsNotEditable(message))
    expect(await readFile(workspace.entrypoint, 'utf8')).toBe(source)
  })
})

const pythonAgent = (model: string, prelude = '') => `from strands.models import BedrockModel
from strands_harness import create_harness
${prelude}
agent = create_harness(
    name="Demo",
    ${model},
)
`

describe('saving effort into a Python agent without a usable interpreter', () => {
  it('shouldReportThatTheEffortCannotBeSavedWhenThePythonPathCannotStartAProcess', async () => {
    const file = join(await temporaryDirectory(), 'notes.txt')
    await writeFile(file, '')
    vi.stubEnv('PYTHON', join(file, 'python'))
    const workspace = await agent('python', pythonAgent(`model=BedrockModel(model_id="${SONNET}")`))

    await expect(saveAgentChoices(workspace, { effort: 'low' })).rejects.toThrow(AgentOptionsNotEditable)
  })
})

describe.skipIf(!existsSync(pythonExecutable))('saving effort into a Python agent', () => {
  beforeEach(() => {
    vi.stubEnv('PYTHON', pythonExecutable)
  })

  it('shouldAddTheReasoningFieldsToTheModelObjectWhenTheModelIsBuiltInline', async () => {
    const workspace = await agent('python', pythonAgent(`model=BedrockModel(model_id="${SONNET}")`))

    await saveAgentChoices(workspace, { effort: 'low' })

    expect(await readFile(workspace.entrypoint, 'utf8')).toBe(
      pythonAgent(
        `model=BedrockModel(model_id="${SONNET}", additional_request_fields={"thinking": {"type": "enabled", "budget_tokens": 2048}})`
      )
    )
  })

  it('shouldReplaceTheReasoningFieldsWhenTheModelObjectIsAModuleVariable', async () => {
    const prelude = `
model = BedrockModel(
    model_id="${SONNET}",
    additional_request_fields={"thinking": {"type": "enabled", "budget_tokens": 2048}},
    max_tokens=4096,
)
`
    const workspace = await agent('python', pythonAgent('model=model', prelude))

    await saveAgentChoices(workspace, { effort: 'high' }, { effort: 'low' })

    const source = await readFile(workspace.entrypoint, 'utf8')
    expect(source).toContain('"budget_tokens": 4095')
    expect(source).toContain('max_tokens=4096,')
  })

  it('shouldRemoveTheReasoningFieldsWhenTheEffortIsOff', async () => {
    const prelude = `
model = BedrockModel(
    model_id="${SONNET}",
    additional_request_fields={"thinking": {"type": "enabled", "budget_tokens": 2048}},
)
`
    const workspace = await agent('python', pythonAgent('model=model', prelude))

    await saveAgentChoices(workspace, { effort: 'off' })

    expect(await readFile(workspace.entrypoint, 'utf8')).toBe(
      pythonAgent('model=model', `\nmodel = BedrockModel(\n    model_id="${SONNET}",\n)\n`)
    )
  })

  it('shouldRefuseTheChatCompletionsModelWhenThePythonAgentBuildsAnOpenAIModel', async () => {
    const source = pythonAgent('model=OpenAIModel(model_id="gpt-5")')
    const workspace = await agent('python', source)

    await expect(saveAgentChoices(workspace, { effort: 'low' })).rejects.toThrow(
      new AgentOptionsNotEditable(
        'agent.py: strands dev can set effort only on BedrockModel, AnthropicModel, OpenAIResponsesModel objects, not on OpenAIModel. Set effort on that model yourself.'
      )
    )
    expect(await readFile(workspace.entrypoint, 'utf8')).toBe(source)
  })

  it('shouldRefuseEvenTheDefaultEffortWhenTheModelObjectTakesSettingsFromADictionary', async () => {
    const workspace = await agent('python', pythonAgent(`model=BedrockModel(model_id="${SONNET}", **settings)`))

    await expect(saveAgentChoices(workspace, { effort: 'off' })).rejects.toThrow(
      'agent.py passes BedrockModel settings that strands dev cannot extend. Set effort on that model yourself.'
    )
  })

  it('shouldWriteTheEffortOptionWhenTheModelIsAnIdString', async () => {
    const workspace = await agent('python', pythonAgent(`model="bedrock/${SONNET}"`))

    await saveAgentChoices(workspace, { effort: 'low' })

    expect(await readFile(workspace.entrypoint, 'utf8')).toBe(
      pythonAgent(`model="bedrock/${SONNET}",\n    effort="low"`)
    )
  })
})

describe('saving effort when other code may choose the model', () => {
  const SHARED = `const shared = { model: { prebuilt: true } }\n`

  it.each([
    ['only a spread may set it', `{ ...shared }`],
    ['a later spread may replace its id', `{ model: 'bedrock/${SONNET}', ...shared }`],
    ['a later computed key may replace its id', `{ model: 'bedrock/${SONNET}', ['model']: shared.model }`],
  ])('shouldRefuseWhen %s', async (_case, options) => {
    const source = `${SHARED}export const agent = await createHarness(${options})\n`
    const workspace = await agent('typescript', source)

    for (const effort of ['auto', 'low'] as const)
      await expect(saveAgentChoices(workspace, { effort })).rejects.toThrow(
        'agent.ts builds its model in code that strands dev cannot read. Set effort on that model yourself.'
      )

    expect(await readFile(workspace.entrypoint, 'utf8')).toBe(source)
    expect(await effectiveOptions(workspace.entrypoint)).toEqual({ model: { prebuilt: true } })
  })

  it.each([
    ['NothingElseSetsTheModel', `{}`, { effort: 'low' }, {}],
    [
      'TheIdComesAfterTheSpread',
      `{ ...shared, model: 'bedrock/model' }`,
      { effort: 'low' },
      { model: 'bedrock/model' },
    ],
    ['TheModelIsSavedWithIt', `{ ...shared }`, { model: 'bedrock/model', effort: 'low' }, { model: 'bedrock/model' }],
  ] as const)('shouldReachTheAgentWhen%s', async (_case, options, change, model) => {
    const workspace = await agent('typescript', `${SHARED}export const agent = await createHarness(${options})\n`)

    expect(await saveAgentChoices(workspace, change)).toBe(true)

    expect(await effectiveOptions(workspace.entrypoint)).toEqual({ ...model, effort: 'low' })
  })

  it.skipIf(!existsSync(pythonExecutable))('shouldRefuseWhenAPythonDictionaryMaySetTheModel', async () => {
    vi.stubEnv('PYTHON', pythonExecutable)
    const source = `shared = {"model": build()}\nagent = create_harness(effort="high", **shared)\n`
    const workspace = await agent('python', source)

    await expect(saveAgentChoices(workspace, { effort: 'low' })).rejects.toThrow(
      'agent.py builds its model in code that strands dev cannot read. Set effort on that model yourself.'
    )

    expect(await readFile(workspace.entrypoint, 'utf8')).toBe(source)
  })
})

describe('saving effort when the harness call does not build the agent', () => {
  it.each([
    [
      'agent.ts',
      'typescript',
      `import { build } from './actual.js'\nconst unused = () => createHarness({ model: new BedrockModel({ modelId: '${SONNET}' }) })\nexport const agent = await build()\n`,
    ],
    [
      'agent.py',
      'python',
      `from actual import build\ndef unused():\n    return create_harness(model=BedrockModel(model_id="${SONNET}"))\nagent = build()\n`,
    ],
  ] as const)('shouldKeepTheModelObjectIn %s', async (_file, language, source) => {
    vi.stubEnv('PYTHON', pythonExecutable)
    const workspace = await agent(language, source)

    await expect(saveAgentChoices(workspace, { effort: 'low' })).rejects.toThrow(AgentOptionsNotEditable)

    expect(await readFile(workspace.entrypoint, 'utf8')).toBe(source)
  })
})

describe('replacing the effort that an agent sets as an option', () => {
  it.each([
    {
      form: 'TypeScriptSingleQuotes',
      source: (level: string) =>
        `export const agent = await createHarness({ model: 'bedrock/model', effort: '${level}' })\n`,
    },
    {
      form: 'SpacedDoubleQuotes',
      source: (level: string) =>
        `export const agent = await createHarness({ model: 'bedrock/model', effort : "${level}" })\n`,
    },
  ])('shouldReplaceOnlyTheEffortWhenTheEntrypointUses$form', async ({ source }) => {
    const workspace = await agent('typescript', source('auto'))

    await saveAgentChoices(workspace, { effort: 'high' }, { effort: 'auto' })

    expect(await readFile(workspace.entrypoint, 'utf8')).toBe(source('high').replace('"high"', "'high'"))
  })

  it('shouldReplaceTheCodeEffortWhenATypeScriptCommentAlsoMentionsIt', async () => {
    const source = (level: string) =>
      `// effort: 'auto' was slow\nexport const agent = createHarness({ effort: '${level}' })\n`
    const workspace = await agent('typescript', source('auto'))

    await saveAgentChoices(workspace, { effort: 'high' }, { effort: 'auto' })

    expect(await readFile(workspace.entrypoint, 'utf8')).toBe(source('high'))
  })

  it('shouldNameTheProblemWhenTheEffortIsSetInCode', async () => {
    const source = 'export const agent = await createHarness({ effort: EFFORT })\n'
    const workspace = await agent('typescript', source)

    await expect(saveAgentChoices(workspace, { effort: 'high' }, { effort: 'auto' })).rejects.toThrow(
      'agent.ts sets effort in code. Set it to "high" there yourself.'
    )
    expect(await readFile(workspace.entrypoint, 'utf8')).toBe(source)
  })

  describe.skipIf(!existsSync(pythonExecutable))('in a Python agent', () => {
    beforeEach(() => {
      vi.stubEnv('PYTHON', pythonExecutable)
    })

    it.each([
      { form: 'PythonDoubleQuotes', setting: (level: string) => `effort="${level}"` },
      { form: 'PythonSingleQuotes', setting: (level: string) => `effort='${level}'` },
    ])('shouldReplaceOnlyTheEffortWhenTheEntrypointUses$form', async ({ setting }) => {
      const source = (level: string) =>
        `agent = create_harness(model="bedrock/model", reasoning_effort="auto", ${setting(level)})\n`
      const workspace = await agent('python', source('auto'))

      await saveAgentChoices(workspace, { effort: 'high' }, { effort: 'auto' })

      expect(await readFile(workspace.entrypoint, 'utf8')).toBe(
        'agent = create_harness(model="bedrock/model", reasoning_effort="auto", effort="high")\n'
      )
    })

    it('shouldReplaceTheCodeEffortWhenAPythonCommentAlsoMentionsIt', async () => {
      const source = (level: string) => `# effort="auto" was slow\nagent = create_harness(effort="${level}")\n`
      const workspace = await agent('python', source('auto'))

      await saveAgentChoices(workspace, { effort: 'high' }, { effort: 'auto' })

      expect(await readFile(workspace.entrypoint, 'utf8')).toBe(source('high'))
    })
  })
})
