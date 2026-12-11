A scheduler can start the support service, but it still cannot tell whether the process is alive, ready for traffic, or draining. Add explicit runtime signals before putting Riley’s requests behind a load balancer.

**In this lesson**

-   Liveness and readiness probes
-   Dependency-aware startup state
-   Graceful shutdown

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Expose separate health and readiness checks around the support API. Health reports that the process is running, while readiness reports that validated configuration and required application state are available. Handle the termination signal by stopping new work before the process exits.

```python
"""Lesson 13: separate process health from dependency readiness."""

from production_support import ServiceHealth

health = ServiceHealth()
print("live:", health.liveness())
print("ready:", health.readiness())

health.dependencies_ready = False
print("dependency unavailable:", health.readiness())

health.dependencies_ready = True
health.shutting_down = True
print("live during shutdown:", health.liveness())
print("during shutdown:", health.readiness())
```

## Run and verify

```bash
python 13_health_and_readiness.py
```

Run the readiness-state lesson and inspect the starting, ready, dependency-failure, and draining states. Then start the service, request both probes, and send a termination signal to exercise its graceful-shutdown path.

**Checkpoint:** The service reports distinct health and readiness states and stops accepting new work during shutdown.

**Take it further:** Add a readiness dependency that becomes unavailable and verify the health endpoint remains successful while readiness fails.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/13_health_and_readiness.py)
