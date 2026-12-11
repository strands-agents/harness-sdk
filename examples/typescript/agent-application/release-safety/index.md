A successful smoke test permits promotion, but a safe release also needs a known rollback target and an owner for temporary resources. Encode those decisions before the first production incident.

**In this lesson**

-   Immutable release identifiers
-   Promotion and rollback gates
-   Cleanup ownership

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Evaluate a candidate release against deterministic health, readiness, and smoke-test results. Then select a deployment profile: portable Docker or Kubernetes, Amazon Bedrock AgentCore through the /ping and /invocations adapter, or a language-appropriate target such as ECS, App Runner, EKS, EC2, Lambda, or Vercel. Promote only when every required signal passes and the session state is suitable for the target’s scaling model.

```typescript
import { pathToFileURL } from "node:url";

export interface ReleaseDecision {
  action: "promote" | "rollback";
  reason: string;
  cleanup: string[];
}

export function decideRelease(
  imageTag: string,
  smokeChecksPassed: boolean,
): ReleaseDecision {
  if (
    !/^[a-z0-9][a-z0-9./_-]{0,127}:[a-z0-9][a-z0-9._-]{0,127}$/i.test(
      imageTag,
    )
  ) {
    throw new Error("Use an explicit, immutable image tag.");
  }

  return smokeChecksPassed
    ? {
        action: "promote",
        reason: `Smoke checks passed for ${imageTag}.`,
        cleanup: ["Remove the superseded image after the rollback window."],
      }
    : {
        action: "rollback",
        reason: `Smoke checks failed for ${imageTag}.`,
        cleanup: [
          "Restore the previous image tag.",
          "Keep failed logs and traces for investigation.",
          "Delete temporary session and smoke-test data.",
        ],
      };
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const imageTag = process.env.IMAGE_TAG ?? "support-app:workshop";
  const passed = process.env.SMOKE_CHECKS_PASSED !== "0";
  console.log(JSON.stringify(decideRelease(imageTag, passed), null, 2));
}
```

## Run and verify

```bash
npm run lesson:15
```

Run the passing release fixture, then fail one signal and inspect the rollback decision. Choose one deployment profile and confirm its port, probes, identity, secrets, scaling, and session-storage requirements are explicit.

**Checkpoint:** The release plan promotes only verified artifacts and always includes rollback and cleanup actions.

**Take it further:** Add a target-specific gate without coupling the core release policy to one provider, and reject a multi-replica rollout when the session store is local.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/15_release_safety.ts)
