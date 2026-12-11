A scheduler can start the support service, but it still cannot tell whether the process is alive, ready for traffic, or draining. Add explicit runtime signals before putting Riley’s requests behind a load balancer.

**In this lesson**

-   Liveness and readiness probes
-   Dependency-aware startup state
-   Graceful shutdown

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Expose separate health and readiness checks around the support API. Health reports that the process is running, while readiness reports that validated configuration and required application state are available. Handle the termination signal by stopping new work before the process exits.

```typescript
import { pathToFileURL } from "node:url";

import type { Express } from "express";

export type ServicePhase = "starting" | "ready" | "draining";

export class ReadinessGate {
  private phase: ServicePhase = "starting";

  markReady(): void {
    if (this.phase !== "draining") {
      this.phase = "ready";
    }
  }

  beginDrain(): void {
    this.phase = "draining";
  }

  health(): { status: "ok" } {
    return { status: "ok" };
  }

  agentCoreHealth(): { status: "Healthy" } {
    return { status: "Healthy" };
  }

  readiness(): { status: ServicePhase; ready: boolean } {
    return {
      status: this.phase,
      ready: this.phase === "ready",
    };
  }
}

export function registerHealthRoutes(
  app: Express,
  gate: ReadinessGate,
): void {
  app.get("/health", (_request, response) => {
    response.json(gate.health());
  });

  app.get("/ready", (_request, response) => {
    const readiness = gate.readiness();
    response.status(readiness.ready ? 200 : 503).json(readiness);
  });
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const gate = new ReadinessGate();
  console.log("Starting:", gate.readiness());
  gate.markReady();
  console.log("Ready:", gate.readiness());
  gate.beginDrain();
  console.log("Draining:", gate.readiness());
}
```

## Run and verify

```bash
npm run lesson:13
```

Run the readiness-state lesson and inspect the starting, ready, dependency-failure, and draining states. Then start the service, request both probes, and send a termination signal to exercise its graceful-shutdown path.

**Checkpoint:** The service reports distinct health and readiness states and stops accepting new work during shutdown.

**Take it further:** Add a readiness dependency that becomes unavailable and verify the health endpoint remains successful while readiness fails.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/13_health_and_readiness.ts)
