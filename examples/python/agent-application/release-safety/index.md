A successful smoke test permits promotion, but a safe release also needs a known rollback target and an owner for temporary resources. Encode those decisions before the first production incident.

**In this lesson**

-   Immutable release identifiers
-   Promotion and rollback gates
-   Cleanup ownership

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Evaluate a candidate release against deterministic health, readiness, and smoke-test results. Then select a deployment profile: portable Docker or Kubernetes, Amazon Bedrock AgentCore through the /ping and /invocations adapter, or a language-appropriate target such as ECS, App Runner, EKS, EC2, Lambda, or Vercel. Promote only when every required signal passes and the session state is suitable for the target’s scaling model.

```python
"""Lesson 15: make promotion, rollback, and cleanup explicit."""

from dataclasses import asdict
from pathlib import Path

from production_support import SmokeResult, release_decision

checks = [
    SmokeResult("liveness", True, "GET /health returned 200"),
    SmokeResult("readiness", True, "GET /ready returned 200"),
    SmokeResult("AgentCore health contract", True, "GET /ping returned Healthy"),
    SmokeResult("chat contract", True, "POST /api/chat returned text and ui"),
]

print({"checks": [asdict(check) for check in checks]})
print({"decision": release_decision(checks)})
print(
    {
        "rollback": "restore the previous immutable image tag",
        "cleanup": [
            str(Path(".workshop-sessions")),
            str(Path(".workshop-memory")),
            "the failed image tag after rollback verification",
        ],
    }
)
```

## Run and verify

```bash
python 15_release_safety.py
```

Run the passing release fixture, then fail one signal and inspect the rollback decision. Choose one deployment profile and confirm its port, probes, identity, secrets, scaling, and session-storage requirements are explicit.

**Checkpoint:** The release plan promotes only verified artifacts and always includes rollback and cleanup actions.

**Take it further:** Add a target-specific gate without coupling the core release policy to one provider, and reject a multi-replica rollout when the session store is local.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/15_release_safety.py)
