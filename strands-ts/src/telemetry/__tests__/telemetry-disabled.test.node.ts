import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { context, metrics as otelMetrics, trace } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node'
import { Agent } from '../../agent/agent.js'
import { MockMessageModel } from '../../__fixtures__/mock-message-model.js'
import { createMockTool } from '../../__fixtures__/tool-helpers.js'
import { DecisionModel } from '../../decisions/decision-model.js'
import type { DecisionCallOptions, DecisionInput, DecisionResult, Question } from '../../decisions/types.js'
import { Meter } from '../meter.js'

/** Minimal decision model that answers `true` to every question without a model call. */
class StubDecisionModel extends DecisionModel {
  protected async _ask<const Q extends Record<string, Question>>(
    _state: DecisionInput,
    questions: Q,
    _options: DecisionCallOptions
  ): Promise<DecisionResult<Q>> {
    const answers = Object.fromEntries(Object.keys(questions).map((id) => [id, true]))
    return { answers: answers as DecisionResult<Q>['answers'], metadata: { latencyMs: 1 } }
  }
}

describe('telemetry disable env vars', () => {
  let exporter: InMemorySpanExporter
  let provider: NodeTracerProvider

  beforeAll(() => {
    // Host-owned OpenTelemetry setup: a real provider registered globally.
    exporter = new InMemorySpanExporter()
    provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
  })

  beforeEach(() => {
    exporter.reset()
    vi.stubEnv('OTEL_SDK_DISABLED', '')
    vi.stubEnv('STRANDS_OTEL_DISABLED', '')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  afterAll(async () => {
    await provider.forceFlush()
    await provider.shutdown()
    trace.disable()
  })

  it('exports Strands spans to the host-owned provider when no disable var is set', async () => {
    const model = new MockMessageModel().addTurn({ type: 'textBlock', text: 'done' })
    const agent = new Agent({ model })

    await agent.invoke('go')

    const spanNames = exporter.getFinishedSpans().map((span) => span.name)
    expect(spanNames.some((name) => name.startsWith('invoke_agent'))).toBe(true)
  })

  it.each(['OTEL_SDK_DISABLED', 'STRANDS_OTEL_DISABLED'])(
    'keeps host spans parented and exports no Strands spans when %s is set',
    async (disableVar) => {
      vi.stubEnv(disableVar, 'true')
      const hostTracer = trace.getTracer('host')
      const hostWork = createMockTool('hostWork', () => {
        // A span the host application opens while Strands is executing the tool.
        hostTracer.startSpan('host.inner').end()
        return 'done'
      })
      const model = new MockMessageModel()
        .addTurn({ type: 'toolUseBlock', name: 'hostWork', toolUseId: 'tool-1', input: {} })
        .addTurn({ type: 'textBlock', text: 'finished' })
      const agent = new Agent({ model, tools: [hostWork] })

      const outerSpan = hostTracer.startSpan('host.request')
      const result = await context.with(trace.setSpan(context.active(), outerSpan), () => agent.invoke('go'))
      outerSpan.end()

      const spans = Object.fromEntries(exporter.getFinishedSpans().map((span) => [span.name, span]))
      expect(Object.keys(spans).sort()).toEqual(['host.inner', 'host.request'])
      const inner = spans['host.inner']!
      const outer = spans['host.request']!
      expect(inner.spanContext().traceId).toBe(outer.spanContext().traceId)
      expect(inner.parentSpanContext?.spanId).toBe(outer.spanContext().spanId)
      expect(result.traces?.length).toBeGreaterThan(0)
    }
  )

  it('exports no decision span when STRANDS_OTEL_DISABLED is set', async () => {
    vi.stubEnv('STRANDS_OTEL_DISABLED', 'true')

    await new StubDecisionModel().ask('state', { ok: { question: 'Is it ok?', choices: 'boolean' } })

    expect(exporter.getFinishedSpans()).toEqual([])
  })

  it('builds meter instruments without consulting the global meter provider when disabled', () => {
    vi.stubEnv('STRANDS_OTEL_DISABLED', 'true')
    const getMeterSpy = vi.spyOn(otelMetrics, 'getMeter')

    new Meter()

    expect(getMeterSpy).not.toHaveBeenCalled()
  })

  it('consults the global meter provider when no disable var is set', () => {
    vi.stubEnv('OTEL_SERVICE_NAME', '')
    const getMeterSpy = vi.spyOn(otelMetrics, 'getMeter')

    new Meter()

    expect(getMeterSpy).toHaveBeenCalledWith('strands-agents')
  })
})
