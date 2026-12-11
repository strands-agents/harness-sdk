Approval protects one sensitive operation, but the service still needs a consistent rule for which role may read an order or create a support case. Enforce that rule before tool calling crosses the application boundary.

**In this lesson**

-   Role and tool context
-   Tool allowlists
-   Deny-by-default policy

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Evaluate the current role and requested tool through one deterministic policy function. Allow order lookup for read-only roles, reserve case creation for the support role, and deny every unknown tool before business logic runs. Carry authenticated actor context into the tool boundary, including before optional Shell or Box execution.

```typescript
import { pathToFileURL } from "node:url";

import {
  InterventionActions,
  InterventionHandler,
  type BeforeToolCallEvent,
} from "@strands-agents/sdk";

import { createWorkshopAgent } from "./agent-factory.js";
import { createSupportCase, getOrderStatus } from "./tools.js";

export type SupportRole = "viewer" | "support-agent";

export function isToolAllowed(role: SupportRole, toolName: string): boolean {
  if (toolName === "get_order_status") {
    return true;
  }
  return role === "support-agent" && toolName === "create_support_case";
}

class RoleAuthorization extends InterventionHandler {
  readonly name = "workshop:role-authorization";

  constructor(private readonly role: SupportRole) {
    super();
  }

  override beforeToolCall(event: BeforeToolCallEvent) {
    if (!isToolAllowed(this.role, event.toolUse.name)) {
      return InterventionActions.deny(
        `${this.role} cannot use ${event.toolUse.name}`,
      );
    }
    return InterventionActions.proceed();
  }
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const role = process.env.SUPPORT_ROLE === "support-agent"
    ? "support-agent"
    : "viewer";
  const agent = await createWorkshopAgent({
    tools: [getOrderStatus, createSupportCase],
    interventions: [new RoleAuthorization(role)],
    printer: false,
  });

  const result = await agent.invoke(
    "Check ORD-123 and create a support case because it is late.",
  );
  console.log(`Role: ${role}`);
  console.log(result.toString());
}
```

## Run and verify

```bash
npm run lesson:20
```

Run the viewer and support-role paths. Confirm the viewer can look up ORD-123 but cannot create a case, while the support role can perform both operations.

**Checkpoint:** Each actor receives the minimum tool access required for the support task.

**Take it further:** Add tenant context and audit every denied tool call.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/20_authorize_tools.ts)
