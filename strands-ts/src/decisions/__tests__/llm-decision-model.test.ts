import { describe, expect, it } from 'vitest'

import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'
import { TestModelProvider } from '../../__fixtures__/model-test-helpers.js'
import { Agent } from '../../agent/agent.js'
import { createAuxiliaryInvocationContext, InvocationContextImpl } from '../../agent/invocation-context.js'
import { AfterAuxiliaryModelCallEvent, BeforeAuxiliaryModelCallEvent } from '../../hooks/events.js'
import { BedrockModel } from '../../models/bedrock.js'
import { Model } from '../../models/model.js'
import { STRUCTURED_OUTPUT_TOOL_NAME } from '../../tools/structured-output-tool.js'
import { InjectedBlock, Message, TextBlock } from '../../types/messages.js'
import { LLMDecisionModel } from '../llm-decision-model.js'
import { Uncertain } from '../types.js'
import type { StreamOptions } from '../../models/model.js'
import type { ModelStreamEvent, Usage } from '../../models/streaming.js'
import type { Question } from '../../decisions/types.js'

const DEFAULT_USAGE: Usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5 }

class RecordingModel extends TestModelProvider {
  readonly requests: Message[][] = []
  readonly options: (StreamOptions | undefined)[] = []

  override async *stream(messages: Message[], options?: StreamOptions): AsyncGenerator<ModelStreamEvent> {
    this.requests.push(messages)
    this.options.push(options)
    yield* super.stream(messages, options)
  }
}

/**
 * Build a {@link RecordingModel} that replays a single tool-use turn plus a
 * metadata event carrying usage and latency.
 *
 * `input` entries may be bare strings (shorthand for `{ answer }`) or
 * full `{ answer, reason? }` objects.
 */
function toolUseModel(
  input: Record<string, string | { answer: string; reason?: string }>,
  options: { usage?: Usage | null; latencyMs?: number | null } = {}
): RecordingModel {
  const normalized = Object.fromEntries(
    Object.entries(input).map(([id, value]) => [id, typeof value === 'string' ? { answer: value } : value])
  )
  const usage = options.usage === undefined ? DEFAULT_USAGE : options.usage
  const latencyMs = options.latencyMs === undefined ? 42 : options.latencyMs

  const model = new RecordingModel()
  model.setEventGenerator(async function* () {
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    yield {
      type: 'modelContentBlockStartEvent',
      start: { type: 'toolUseStart', name: STRUCTURED_OUTPUT_TOOL_NAME, toolUseId: 'decision-1' },
    }
    yield {
      type: 'modelContentBlockDeltaEvent',
      delta: { type: 'toolUseInputDelta', input: JSON.stringify(normalized) },
    }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' }

    const metadata: ModelStreamEvent = { type: 'modelMetadataEvent' }
    if (usage !== null) metadata.usage = usage
    if (latencyMs !== null) metadata.metrics = { latencyMs }
    if (usage !== null || latencyMs !== null) yield metadata
  })
  return model
}

/** A model that returns a plain text message instead of a tool call. */
function textModel(text: string): RecordingModel {
  const model = new RecordingModel()
  model.setEventGenerator(async function* () {
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    yield { type: 'modelContentBlockStartEvent' }
    yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text } }
    yield { type: 'modelContentBlockStopEvent' }
    yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' }
    yield { type: 'modelMetadataEvent', usage: DEFAULT_USAGE, metrics: { latencyMs: 1 } }
  })
  return model
}

describe('LLMDecisionModel', () => {
  describe('ask', () => {
    it('narrows string and bool answers from a successful tool call', async () => {
      const model = toolUseModel({ color: 'red', isFruit: 'true' })
      const decision = new LLMDecisionModel({ model })

      const result = await decision.ask('The fruit is an apple', {
        color: { question: 'What color is the fruit?', choices: ['red', 'green', 'blue'] },
        isFruit: {
          question: 'Is the thing talked about a fruit?',
          choices: 'boolean',
          uncertainty: false,
        },
      })

      expect(Object.keys(result.answers)).toEqual(['color', 'isFruit'])
      expect(result.answers.color).toEqual('red')
      expect(result.answers.isFruit).toEqual(true)
      expect(result.usage).toEqual(DEFAULT_USAGE)
      expect(result.metadata.latencyMs).toBe(42)
    })

    it('falls back to wall-clock latency when the provider omits latency metrics', async () => {
      const model = toolUseModel({ q: 'true' }, { latencyMs: null })
      const decision = new LLMDecisionModel({ model })

      const result = await decision.ask('x', { q: { question: 'ok?', choices: 'boolean' } })

      expect(result.metadata.latencyMs).toBeGreaterThanOrEqual(0)
    })

    it('returns Uncertain when the model picks the uncertain option', async () => {
      const model = toolUseModel({ color: 'uncertain' })
      const decision = new LLMDecisionModel({ model })

      const result = await decision.ask('ambiguous', {
        color: { question: 'color?', choices: ['red', 'green'] },
      })

      expect(result.answers.color).toBeInstanceOf(Uncertain)
    })

    it('returns Uncertain carrying the model-supplied reason', async () => {
      const model = toolUseModel({ color: { answer: 'uncertain', reason: 'the input mentioned no color' } })
      const decision = new LLMDecisionModel({ model })

      const result = await decision.ask('ambiguous', {
        color: { question: 'color?', choices: ['red', 'green'] },
      })

      const answer = result.answers.color
      expect(answer).toBeInstanceOf(Uncertain)
      expect((answer as Uncertain).reason).toBe('the input mentioned no color')
    })

    it('omits uncertain from the enum and offers no reason when a question opts out', async () => {
      const model = toolUseModel({ q: 'yes' })
      const decision = new LLMDecisionModel({ model })

      await decision.ask('state', {
        q: { question: 'ok?', choices: ['yes', 'no'], uncertainty: false },
      })

      const toolSpec = model.options[0]?.toolSpecs?.[0]
      const schema = toolSpec?.inputSchema as {
        properties?: Record<string, { properties?: { answer?: { enum?: string[] } } }>
      }
      const answerSchema = schema.properties?.['q']?.properties
      expect({ fields: Object.keys(answerSchema ?? {}), choices: answerSchema?.answer?.enum }).toEqual({
        fields: ['answer'],
        choices: ['yes', 'no'],
      })
    })

    it('appends uncertain to the enum and offers a reason by default', async () => {
      const model = toolUseModel({ q: 'uncertain' })
      const decision = new LLMDecisionModel({ model })

      await decision.ask('state', { q: { question: 'ok?', choices: ['yes', 'no'] } })

      const toolSpec = model.options[0]?.toolSpecs?.[0]
      const schema = toolSpec?.inputSchema as {
        properties?: Record<string, { properties?: { answer?: { enum?: string[] } } }>
      }
      const answerSchema = schema.properties?.['q']?.properties
      expect({ fields: Object.keys(answerSchema ?? {}), choices: answerSchema?.answer?.enum }).toEqual({
        fields: ['answer', 'reason'],
        choices: ['yes', 'no', 'uncertain'],
      })
    })

    it('forces the structured-output tool', async () => {
      const model = toolUseModel({ q: 'true' })
      const decision = new LLMDecisionModel({ model })

      await decision.ask('x', { q: { question: 'ok?', choices: 'boolean' } })

      expect(model.options[0]?.toolChoice).toEqual({ tool: { name: STRUCTURED_OUTPUT_TOOL_NAME } })
      expect(model.options[0]).not.toHaveProperty('cancelSignal')
    })

    it('forwards the cancel signal to the model call', async () => {
      const model = toolUseModel({ q: 'true' })
      const decision = new LLMDecisionModel({ model })
      const controller = new AbortController()

      await decision.ask('x', { q: { question: 'ok?', choices: 'boolean' } }, { cancelSignal: controller.signal })

      expect(model.options[0]?.cancelSignal).toBe(controller.signal)
    })

    it('wraps a plain string state as a single user message', async () => {
      const model = toolUseModel({ q: 'true' })
      const decision = new LLMDecisionModel({ model })

      await decision.ask('the state', { q: { question: 'is this a string?', choices: 'boolean' } })

      const sent = model.requests[0]!
      expect(sent).toHaveLength(1)
      expect(sent[0]?.role).toBe('user')
      expect(sent[0]?.content[0]).toBeInstanceOf(TextBlock)
    })

    it('wraps a content array as a single user message', async () => {
      const model = toolUseModel({ q: 'true' })
      const decision = new LLMDecisionModel({ model })

      await decision.ask([new TextBlock('hello')], { q: { question: 'greeting?', choices: 'boolean' } })

      const sent = model.requests[0]!
      expect(sent).toHaveLength(1)
      expect(sent[0]?.role).toBe('user')
    })

    it('passes a message history straight through', async () => {
      const model = toolUseModel({ q: 'true' })
      const decision = new LLMDecisionModel({ model })

      const history: Message[] = [
        new Message({ role: 'user', content: [new TextBlock('earlier')] }),
        new Message({ role: 'assistant', content: [new TextBlock('ack')] }),
        new Message({ role: 'user', content: [new TextBlock('the real question')] }),
      ]

      await decision.ask(history, { q: { question: 'conversation?', choices: 'boolean' } })

      expect(model.requests[0]).toBe(history)
    })

    it('sends injected blocks in a message history the way the agent does', async () => {
      const model = toolUseModel({ q: 'true' })
      const history = [
        new Message({
          role: 'user',
          content: [new TextBlock('earlier'), new InjectedBlock({ text: 'cwd: /repo', source: 'env' })],
          trackingId: 'msg-1',
        }),
      ]

      await new LLMDecisionModel({ model }).ask(history, { q: { question: 'in a repo?', choices: 'boolean' } })

      expect(model.requests[0]).toEqual([
        new Message({
          role: 'user',
          content: [new TextBlock('earlier'), new TextBlock('\n\ncwd: /repo')],
          trackingId: 'msg-1',
        }),
      ])
    })

    it('includes the untrusted-state defense in the system prompt', async () => {
      const model = toolUseModel({ q: 'true' })
      const decision = new LLMDecisionModel({ model })

      await decision.ask('x', { q: { question: 'ok?', choices: 'boolean' } })

      expect(model.options[0]?.systemPrompt).toContain('MANDATORY RULES')
    })

    it('throws when the model returns a non-tool-use stop', async () => {
      const model = textModel('I refuse')
      const decision = new LLMDecisionModel({ model })

      await expect(decision.ask('x', { q: { question: 'bool?', choices: 'boolean' } })).rejects.toThrow(
        /no structured answers/
      )
    })

    it('rejects an empty question map before calling the model', async () => {
      const model = toolUseModel({})
      const decision = new LLMDecisionModel({ model })

      await expect(decision.ask('x', {} as Record<string, Question>)).rejects.toThrow(/at least one question/)
      expect(model.requests).toHaveLength(0)
    })

    it('rejects a missing or empty question text', async () => {
      const model = toolUseModel({})
      const decision = new LLMDecisionModel({ model })

      await expect(decision.ask('x', { q: { question: '   ', choices: 'boolean' } })).rejects.toThrow(
        /question must be a non-empty string/
      )
      await expect(decision.ask('x', { q: { choices: 'boolean' } as unknown as Question })).rejects.toThrow(
        /question must be a non-empty string/
      )
      expect(model.requests).toHaveLength(0)
    })

    it('rejects an uncertainty value that is neither boolean nor object', async () => {
      const model = toolUseModel({})
      const decision = new LLMDecisionModel({ model })

      await expect(
        decision.ask('x', {
          q: {
            question: 'ok?',
            choices: 'boolean',
            uncertainty: 'false' as unknown as boolean,
          },
        })
      ).rejects.toThrow(/uncertainty must be a boolean or { minConfidence\? } object/)
      expect(model.requests).toHaveLength(0)
    })

    it('rejects out-of-range minConfidence', async () => {
      const model = toolUseModel({})
      const decision = new LLMDecisionModel({ model })

      await expect(
        decision.ask('x', {
          q: { question: 'bool?', choices: 'boolean', uncertainty: { minConfidence: 1.5 } },
        })
      ).rejects.toThrow(/uncertainty.minConfidence must be in \[0.0, 1.0\]/)
      expect(model.requests).toHaveLength(0)
    })

    it("rejects a choice literally named 'uncertain'", async () => {
      const model = toolUseModel({})
      const decision = new LLMDecisionModel({ model })

      await expect(decision.ask('x', { q: { question: 'pick', choices: ['certain', 'uncertain'] } })).rejects.toThrow(
        /reserved for the Uncertain answer/
      )
      expect(model.requests).toHaveLength(0)
    })

    it('rejects duplicate option values', async () => {
      const model = toolUseModel({})
      const decision = new LLMDecisionModel({ model })

      await expect(decision.ask('x', { q: { question: 'pick', choices: ['a', 'a'] } })).rejects.toThrow(/unique/)
      expect(model.requests).toHaveLength(0)
    })

    it('returns a result without usage when the provider omits it', async () => {
      const model = toolUseModel({ q: 'true' }, { usage: null })
      const decision = new LLMDecisionModel({ model })

      const result = await decision.ask('x', { q: { question: 'ok?', choices: 'boolean' } })

      expect(result.answers.q).toBe(true)
      expect(result.usage).toBeUndefined()
      expect(result.metadata.latencyMs).toBeGreaterThanOrEqual(0)
    })

    it('preserves prototype-named question ids', async () => {
      const ids = ['__proto__', 'constructor', 'toString']
      const model = toolUseModel(Object.fromEntries(ids.map((id) => [id, 'true'])))
      const decision = new LLMDecisionModel({ model })
      const questions = Object.fromEntries(
        ids.map((id) => [id, { question: 'ok?', choices: 'boolean' } satisfies Question])
      )

      const result = await decision.ask('x', questions)

      expect(result.answers).toEqual(Object.fromEntries(ids.map((id) => [id, true])))
      expect(Object.keys(result.answers)).toEqual(ids)
      expect(Object.getPrototypeOf(result.answers)).toBe(Object.prototype)
      const inputSchema = model.options[0]?.toolSpecs?.[0]?.inputSchema as { properties: object; required: string[] }
      expect(Object.keys(inputSchema.properties)).toEqual(ids)
      expect(inputSchema.required).toEqual(ids)
    })

    it.each(['__proto__', 'constructor', 'toString'])('rejects a missing own answer for %s', async (id) => {
      const model = toolUseModel({ other: 'true' })
      const decision = new LLMDecisionModel({ model })
      const questions = Object.fromEntries([[id, { question: 'ok?', choices: 'boolean' } satisfies Question]])

      await expect(decision.ask('x', questions)).rejects.toThrow(`omitted answer for question id=<${id}>`)
    })

    it('throws when the model returns an unknown option', async () => {
      const model = toolUseModel({ color: 'purple' })
      const decision = new LLMDecisionModel({ model })

      await expect(decision.ask('x', { color: { question: 'c?', choices: ['red', 'green'] } })).rejects.toThrow(
        /invalid answer set/
      )
    })

    it('reports an auxiliary decision and lets a failing hook fail it as itself', async () => {
      const host = new Agent({ model: new MockMessageModel(), printer: false })
      const events: Array<BeforeAuxiliaryModelCallEvent | AfterAuxiliaryModelCallEvent> = []
      const failure = new Error('hook failed')
      host.addHook(BeforeAuxiliaryModelCallEvent, (event) => void events.push(event))
      host.addHook(AfterAuxiliaryModelCallEvent, (event) => {
        events.push(event)
        throw failure
      })
      const model = toolUseModel({ q: 'true' })
      const decision = new LLMDecisionModel({ model })
      const invocationContext = createAuxiliaryInvocationContext(new InvocationContextImpl(), 'routing', host)!

      await expect(
        decision.ask('x', { q: { question: 'ok?', choices: 'boolean' } }, { invocationContext })
      ).rejects.toBe(failure)

      expect(events.map((event) => [event.constructor, event.source, event.model])).toEqual([
        [BeforeAuxiliaryModelCallEvent, 'routing', model],
        [AfterAuxiliaryModelCallEvent, 'routing', model],
      ])
      expect((events[1] as AfterAuxiliaryModelCallEvent).usage).toEqual(DEFAULT_USAGE)
    })
  })

  describe('construction', () => {
    it('rejects a non-Model argument', () => {
      expect(() => new LLMDecisionModel({ model: {} as unknown as Model })).toThrow(TypeError)
    })

    it('defaults to a strict BedrockModel', () => {
      const model = (new LLMDecisionModel() as unknown as { _model: BedrockModel })._model
      expect(model).toBeInstanceOf(BedrockModel)
      expect(model.getConfig().strictTools).toBe(true)
    })
  })
})
