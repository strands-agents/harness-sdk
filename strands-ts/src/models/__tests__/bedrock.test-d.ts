import { describe, it, expectTypeOf } from 'vitest'
import {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
  type ConverseStreamOutput,
} from '@aws-sdk/client-bedrock-runtime'
import {
  BEDROCK_CONTEXT_WINDOW_OVERFLOW_MESSAGES,
  BedrockModel,
  isBedrockContextWindowOverflow,
  type BedrockClient,
  type BedrockModelOptions,
} from '../bedrock.js'

describe('BedrockModel client and overflow export types', () => {
  it('accepts BedrockRuntimeClient as BedrockClient', () => {
    const runtimeClient = new BedrockRuntimeClient({ region: 'us-west-2' })
    expectTypeOf(runtimeClient).toMatchTypeOf<BedrockClient>()
    new BedrockModel({ client: runtimeClient })
  })

  it('accepts contextually typed custom clients and stream-only gateway clients', () => {
    const contextualClient: BedrockClient = {
      async send(command, options) {
        if (command instanceof ConverseStreamCommand) {
          void options?.abortSignal
          return {
            stream: (async function* (): AsyncGenerator<ConverseStreamOutput> {
              yield { messageStart: { role: 'assistant' } }
            })(),
          }
        }
        if (command instanceof ConverseCommand) {
          return {
            output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
            stopReason: 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          }
        }
        return { inputTokens: 1 }
      },
    }

    const streamOnlyClient = {
      async send(command: ConverseStreamCommand, options?: { abortSignal?: AbortSignal }) {
        void command.input
        void options?.abortSignal
        return {
          stream: (async function* (): AsyncGenerator<ConverseStreamOutput> {
            yield { messageStart: { role: 'assistant' } }
          })(),
        }
      },
    }

    expectTypeOf(contextualClient).toMatchTypeOf<NonNullable<BedrockModelOptions['client']>>()
    expectTypeOf(streamOnlyClient).toMatchTypeOf<BedrockClient>()
    new BedrockModel({ modelId: 'global.anthropic.claude-sonnet-4-6', client: streamOnlyClient })
  })

  it('types BEDROCK_CONTEXT_WINDOW_OVERFLOW_MESSAGES as readonly and isBedrockContextWindowOverflow as predicate', () => {
    expectTypeOf(BEDROCK_CONTEXT_WINDOW_OVERFLOW_MESSAGES).toEqualTypeOf<readonly string[]>()
    // @ts-expect-error BEDROCK_CONTEXT_WINDOW_OVERFLOW_MESSAGES is immutable
    BEDROCK_CONTEXT_WINDOW_OVERFLOW_MESSAGES.push('extra')
    expectTypeOf(isBedrockContextWindowOverflow).toEqualTypeOf<(error: unknown) => boolean>()
  })
})
