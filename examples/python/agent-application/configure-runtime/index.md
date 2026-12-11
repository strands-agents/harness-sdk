The image can run anywhere, but each environment supplies a different host, port, model, storage path, and credential source. Turn those values into a validated runtime contract instead of reading environment variables throughout the application.

**In this lesson**

-   Typed runtime configuration
-   Secret injection and redaction
-   Fail-fast startup validation

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Load the service host, port, model identifier, and session directory into one validated configuration object. Reject invalid ports and missing required values at startup, keep provider credentials in the deployment environment, and avoid printing secret contents in diagnostics.

```python
"""Lesson 12: load runtime configuration without exposing secrets."""

import json

from production_support import RuntimeConfig

config = RuntimeConfig.from_environment()
print(json.dumps(config.safe_summary(), indent=2))

if config.support_api_key is None:
    print("Set SUPPORT_API_KEY through your deployment secret store before public access.")
```

## Run and verify

```bash
python 12_configure_runtime.py
```

Run the lesson with the default development settings, then supply an invalid port and inspect the startup error. Add a temporary secret value and confirm the diagnostic output reports only whether it is configured.

**Checkpoint:** The application accepts valid runtime settings, rejects invalid input, and does not expose secret values.

**Take it further:** Add an allowlisted environment name and reject configuration intended for a different deployment stage.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/12_configure_runtime.py)
