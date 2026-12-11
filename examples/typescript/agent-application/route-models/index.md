The support service should not depend on one model endpoint remaining available forever. Put multiple configured candidates behind one model router while keeping the support tools and application contract unchanged.

**In this lesson**

-   Named model candidates
-   Routing strategies
-   Bounded failover

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Create named primary and fallback model candidates, choose a routing strategy, and limit how many times one invocation may switch models. Give the router to the same support agent so tools and response handling remain independent of the selected provider. Use Decider only for bounded choices inside an allowed route set.

```typescript
import {
  FallbackStrategy,
  ModelRouter,
  RoutingCandidate,
} from "@strands-agents/sdk";

import {
  createWorkshopAgent,
  createWorkshopModel,
  workshopModelSettings,
} from "./agent-factory.js";

const defaultModelId = workshopModelSettings().modelId;
const primary = new RoutingCandidate({
  name: "primary",
  description: "The preferred support model.",
  model: createWorkshopModel(
    workshopModelSettings(
      process.env,
      process.env.PRIMARY_MODEL_ID ??
      process.env.MODEL_ID ??
      defaultModelId,
    ),
  ),
});
const fallback = new RoutingCandidate({
  name: "fallback",
  description: "A second model used when the primary model fails.",
  model: createWorkshopModel(
    workshopModelSettings(
      process.env,
      process.env.FALLBACK_MODEL_ID ??
      process.env.MODEL_ID ??
      defaultModelId,
    ),
  ),
});
const router = new ModelRouter([primary, fallback], {
  strategy: new FallbackStrategy(),
  maxSwitches: 1,
});
const agent = await createWorkshopAgent({
  model: router,
  printer: false,
});

const result = await agent.invoke(
  "Give Riley a concise explanation of what support can do for a late order.",
);
console.log(result.toString());
```

## Run and verify

```bash
npm run lesson:24
```

Run the request with both candidates configured, then point the primary at an unavailable model and inspect the bounded fallback behavior.

**Checkpoint:** The support agent uses a model router with named candidates and a bounded fallback path.

**Take it further:** Add another candidate and exclude models unavailable in the selected region.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/24_route_models.ts)
