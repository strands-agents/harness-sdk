A model endpoint can fail briefly, while invalid input and denied operations should fail immediately. Bound model retries so a transient outage does not turn into an unending request.

**In this lesson**

-   Transient and terminal failures
-   Bounded backoff
-   Safe retry boundaries

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Apply a bounded retry policy to transient model failures. Stop immediately for validation and authorization errors, and keep write-capable tools outside any application retry loop unless the operation has its own idempotency contract. This focused lesson demonstrates the policy in isolation; attach it to the server’s model client before deployment.

```typescript
import { ConstantBackoff, DefaultModelRetryStrategy } from "@strands-agents/sdk";

import { createWorkshopAgent } from "./agent-factory.js";
import { getOrderStatus } from "./tools.js";

const retryStrategy = new DefaultModelRetryStrategy({
  maxAttempts: 3,
  backoff: new ConstantBackoff({ delayMs: 250 }),
});

const agent = await createWorkshopAgent({
  tools: [getOrderStatus],
  retryStrategy,
  printer: false,
});

try {
  const result = await agent.invoke("Check ORD-123 using trusted order data.");
  console.log(result.toString());
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  console.error(`The request failed after the retry budget: ${reason}`);
  process.exitCode = 1;
}
```

## Run and verify

```bash
npm run lesson:18
```

Run the normal request, then point the model configuration at an unavailable target and inspect the exhausted retry budget. Confirm the script surfaces the final error instead of retrying forever.

**Checkpoint:** Transient model work has a finite recovery budget, while terminal and unsafe operations are not retried blindly.

**Take it further:** Add deterministic jitter and expose retry exhaustion through the metric contract from the previous lesson.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/18_handle_failures.ts)
