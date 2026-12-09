// --8<-- [start:bedrock_guardrail]
import { Agent, BedrockModel } from '@strands-agents/sdk'

const model = new BedrockModel({
  modelId: 'global.anthropic.claude-sonnet-5-5',
  guardrailConfig: {
    guardrailIdentifier: 'your-guardrail-id',
    guardrailVersion: 'DRAFT',
    trace: 'enabled',
    streamProcessingMode: 'sync',
    redaction: {
      input: true,
      inputMessage: 'Blocked input',
      output: true,
      outputMessage: 'Blocked output',
    },
    guardLatestUserMessage: true,
  },
})

const agent = new Agent({ model })
const result = await agent.invoke('Tell me about financial planning.')
console.log(result.stopReason)
// --8<-- [end:bedrock_guardrail]
