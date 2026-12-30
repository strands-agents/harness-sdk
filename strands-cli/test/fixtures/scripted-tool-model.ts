import { Model, type Message, type ModelStreamEvent } from '@strands-agents/sdk'

interface ScriptedCall {
  tool: string
  input?: object
}

/** Makes the tool calls that the user's message lists as JSON, then answers "done". Other text gets an echo. */
export class ScriptedToolModel extends Model {
  private _calls = 0

  constructor(private readonly _onRequest: (messages: readonly Message[]) => void = () => {}) {
    super()
  }

  getConfig(): { modelId: string; contextWindowLimit: number } {
    return { modelId: 'scripted-tools', contextWindowLimit: 10_000 }
  }

  updateConfig(): void {}

  async *stream(messages: readonly Message[]): AsyncIterable<ModelStreamEvent> {
    this._onRequest(messages)
    const last = messages.at(-1)!
    const texts = last.content.flatMap((block) => (block.type === 'textBlock' ? [block.text] : []))
    const script = texts.find((text) => text.startsWith('['))
    const finished = last.content.some((block) => block.type === 'toolResultBlock')
    const calls: ScriptedCall[] = !finished && script ? JSON.parse(script) : []
    yield { type: 'modelMessageStartEvent', role: 'assistant' }
    for (const { tool, input = {} } of calls) {
      yield {
        type: 'modelContentBlockStartEvent',
        start: { type: 'toolUseStart', name: tool, toolUseId: `call-${++this._calls}` },
      }
      yield {
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'toolUseInputDelta', input: JSON.stringify(input) },
      }
      yield { type: 'modelContentBlockStopEvent' }
    }
    if (calls.length === 0) {
      yield { type: 'modelContentBlockStartEvent' }
      yield {
        type: 'modelContentBlockDeltaEvent',
        delta: { type: 'textDelta', text: finished ? 'done' : `echo ${texts.join('')}` },
      }
      yield { type: 'modelContentBlockStopEvent' }
    }
    yield { type: 'modelMessageStopEvent', stopReason: calls.length > 0 ? 'toolUse' : 'endTurn' }
  }
}
