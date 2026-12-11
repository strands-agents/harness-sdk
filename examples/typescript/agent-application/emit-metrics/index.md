A lifecycle trace explains one request, but the support team also needs stable measurements it can aggregate across many requests. Inspect the metrics that the SDK records for the same support turn.

**In this lesson**

-   Invocation cycles and token usage
-   Tool and trace measurements
-   Structured metric snapshots

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Read the invocation metrics returned with the agent result and print a structured snapshot of cycles, usage, traces, and tool measurements that the selected SDK exposes. Leave the final transport to an OpenTelemetry collector or the platform’s metric client. This focused lesson does not add an exporter to the HTTP server; connect the chosen transport before treating the service as observable.

```typescript
import { createWorkshopAgent } from "./agent-factory.js";
import { getOrderStatus } from "./tools.js";

const agent = await createWorkshopAgent({
  tools: [getOrderStatus],
  printer: false,
});

const result = await agent.invoke("Check ORD-123 and give the next action.");

console.log("Response:", result.toString());
console.log(
  "Metrics:",
  JSON.stringify(result.metrics?.toJSON() ?? {}, null, 2),
);
console.log(
  "Traces:",
  JSON.stringify(result.traces?.map((trace) => trace.toJSON()) ?? [], null, 2),
);
```

## Run and verify

```bash
npm run lesson:17
```

Run a known-order request and inspect the available counters and traces. Confirm that order IDs, messages, and other high-cardinality values do not become metric labels.

**Checkpoint:** The lesson exposes a bounded operational metric snapshot for one support turn.

**Take it further:** Add a percentile calculation for recent invocation latency and alert when the sample crosses a fixed objective.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/17_emit_metrics.ts)
