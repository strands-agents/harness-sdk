Riley can request escalation, but some support cases carry account or fulfillment impact that requires a person to approve the action. Add a resumable approval point before the sensitive tool runs.

**In this lesson**

-   Interrupts and resumable work
-   Approval payload validation
-   Deny-by-default behavior

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Pause before the support-case operation, return a compact approval request, and resume only after receiving a validated approve or deny decision. Treat missing, malformed, and expired decisions as denials. This focused lesson does not add an approval endpoint to the HTTP server; production integration must persist the interrupt and authenticate the reviewer who resumes it.

```typescript
import { HumanInTheLoop } from "@strands-agents/sdk/vended-interventions/hitl";

import { createWorkshopAgent } from "./agent-factory.js";
import { createSupportCase, getOrderStatus } from "./tools.js";

const approval = new HumanInTheLoop({
  allowedTools: ["get_order_status"],
  ask: async (prompt) => {
    console.log(`Approval requested:\n${prompt}`);
    return process.env.APPROVE_SUPPORT_CASE === "1" ? "yes" : "no";
  },
});

const agent = await createWorkshopAgent({
  tools: [getOrderStatus, createSupportCase],
  interventions: [approval],
  printer: false,
});

const result = await agent.invoke(
  "Check ORD-123, then create a support case because the package is late.",
);

console.log(result.toString());
console.log(
  process.env.APPROVE_SUPPORT_CASE === "1"
    ? "The operator approved the write action."
    : "The operator denied the write action. Set APPROVE_SUPPORT_CASE=1 to approve it.",
);
```

## Run and verify

```bash
npm run lesson:19
```

Run the denied path, then provide an explicit approval and resume the same invocation. Confirm the tool runs only after the approval response is supplied.

**Checkpoint:** Sensitive support work runs only after an explicit, validated approval decision.

**Take it further:** Add an approval expiry and require the reviewer identity in the resume payload.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/19_require_approval.ts)
