The deployment reports success, but Riley still needs proof that the running service can accept a real support request. Add a smoke test that checks the public contract instead of trusting the deployment status alone.

**In this lesson**

-   Bounded endpoint probes
-   Representative support requests
-   Schema-focused deployment verification

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Probe health and readiness with short timeouts, then send one representative order-support request. Validate the HTTP status and response shape without asserting model wording, so the smoke test detects broken deployments without treating normal model variation as failure.

```python
"""Lesson 14: verify a deployed support service through its public contract."""

from __future__ import annotations

import json
import os
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from production_support import SmokeResult, release_decision


def request_json(
    base_url: str,
    path: str,
    *,
    method: str = "GET",
    payload: dict[str, str] | None = None,
    api_key: str | None = None,
) -> tuple[int, dict]:
    body = None if payload is None else json.dumps(payload).encode("utf-8")
    headers = {"content-type": "application/json"}
    if api_key is not None:
        headers["authorization"] = f"Bearer {api_key}"
    request = Request(
        f"{base_url.rstrip('/')}{path}",
        data=body,
        method=method,
        headers=headers,
    )
    with urlopen(request, timeout=30) as response:
        return response.status, json.load(response)


def main() -> None:
    base_url = os.getenv("APP_URL", "http://127.0.0.1:8000")
    api_key = os.getenv("SUPPORT_API_KEY")
    checks: list[SmokeResult] = []

    try:
        status, body = request_json(base_url, "/health")
        checks.append(SmokeResult("liveness", status == 200 and body.get("status") == "ok", str(body)))

        status, body = request_json(base_url, "/ready")
        checks.append(SmokeResult("readiness", status == 200 and body.get("status") == "ready", str(body)))

        status, body = request_json(base_url, "/ping")
        checks.append(
            SmokeResult(
                "AgentCore health contract",
                status == 200 and body.get("status") == "Healthy",
                str(body),
            )
        )

        status, body = request_json(
            base_url,
            "/api/chat",
            method="POST",
            payload={"chat": "smoke-test", "message": "Briefly explain how you can help with an order."},
            api_key=api_key,
        )
        checks.append(SmokeResult("chat contract", status == 200 and "text" in body and "ui" in body, str(body)))
    except (HTTPError, URLError, TimeoutError, json.JSONDecodeError) as error:
        checks.append(SmokeResult("service request", False, str(error)))

    for check in checks:
        print(f"{'PASS' if check.passed else 'FAIL'} {check.name}: {check.detail}")

    decision = release_decision(checks)
    print(f"release decision: {decision}")
    if decision != "promote":
        raise SystemExit(1)


if __name__ == "__main__":
    main()
```

## Run and verify

```bash
python 14_smoke_test.py
```

Run the smoke test against the local service, then point it at an unused port and inspect the actionable failure. Change the response schema temporarily and confirm the contract check catches it.

**Checkpoint:** The smoke test confirms the service probes and support response contract within a fixed timeout.

**Take it further:** Emit a machine-readable result that a deployment pipeline can attach to the release record.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/14_smoke_test.py)
