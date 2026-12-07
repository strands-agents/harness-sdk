// --8<-- [start:harness_landing]
import { createHarness } from '@strands-agents/harness'

const agent = await createHarness()
await agent.invoke('Summarize what this repository does.')
// --8<-- [end:harness_landing]
