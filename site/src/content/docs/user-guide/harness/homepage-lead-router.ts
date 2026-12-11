import { createHarness } from '@strands-agents/harness'
import { tool } from '@strands-agents/sdk'
import { z } from 'zod'

const classifyLead = tool({
  name: 'classify_lead',
  description: 'Score a lead using sample data.',
  inputSchema: z.object({ email: z.string(), company: z.string() }),
  callback: ({ email, company }) => `leadId=${email}, company=${company}, score=87`,
})

const routeToRep = tool({
  name: 'route_to_rep',
  description: 'Simulate assigning a lead to a regional sales representative.',
  inputSchema: z.object({ leadId: z.string(), region: z.string() }),
  callback: ({ leadId, region }) => `${leadId} assigned to ${region} rep`,
})

const agent = await createHarness({ tools: [classifyLead, routeToRep] })
await agent.invoke('Score and route jane@example.com from Example Corp in US-West.')
