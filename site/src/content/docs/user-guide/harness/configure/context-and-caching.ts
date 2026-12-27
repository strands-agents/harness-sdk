import { Agent } from '@strands-agents/sdk'

function sdkContext() {
  // --8<-- [start:sdk_context]
  const agent = new Agent({ contextManager: 'auto' })
  // --8<-- [end:sdk_context]
}
