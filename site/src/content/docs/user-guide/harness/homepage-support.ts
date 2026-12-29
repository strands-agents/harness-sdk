import { createHarness } from '@strands-agents/harness'
import { tool } from '@strands-agents/sdk'
import { z } from 'zod'

const lookupRefundPolicy = tool({
  name: 'lookup_refund_policy',
  description: 'Read the sample refund policy.',
  inputSchema: z.object({}),
  callback: () => 'Orders can be refunded within 30 days of purchase.',
})

const issueRefund = tool({
  name: 'issue_refund',
  description: 'Simulate a customer refund.',
  inputSchema: z.object({ orderId: z.string(), amount: z.number() }),
  callback: ({ orderId, amount }) => {
    return `Simulated $${amount.toFixed(2)} refund for ${orderId}`
  },
})

const agent = await createHarness({
  instructions: 'Use the refund policy tool to answer support questions.',
  tools: [lookupRefundPolicy, issueRefund],
  interventions: 'Ask before issuing any refund.',
})

await agent.invoke('Can you refund $40 for order A1234, placed 10 days ago?')
