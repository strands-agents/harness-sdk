The tested agent can produce reliable data, but Riley should not have to parse a paragraph to find the delivery date or next action. Define the small visual vocabulary the support application is willing to render.

**In this lesson**

-   Discriminated component schemas
-   Generated JSON Schema
-   UI contracts as trust boundaries

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Model text, status, form, and button components as a tagged union and generate the schema shared with the agent. Each component exposes only the fields the browser renderer understands, so unsupported UI cannot silently cross the application boundary.

```typescript
import { z } from "zod";

import { componentList } from "./ui.js";

console.log(JSON.stringify(z.toJSONSchema(componentList), null, 2));
```

## Run and verify

```bash
npm run lesson:6
```

Print the component schema and locate the discriminator for each supported type. Create a sample status component, then try an unknown type and confirm validation rejects it.

**Checkpoint:** The component catalog produces a schema that accepts the supported UI and rejects unknown component types.

**Take it further:** Add a `priority` field with a constrained set of values to the status component and update its sample payload.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/06_define_ui_contract.ts)
