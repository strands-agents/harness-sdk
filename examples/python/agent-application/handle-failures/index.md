A model endpoint can fail briefly, while invalid input and denied operations should fail immediately. Bound model retries so a transient outage does not turn into an unending request.

**In this lesson**

-   Transient and terminal failures
-   Bounded backoff
-   Safe retry boundaries

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Apply a bounded retry policy to transient model failures. Stop immediately for validation and authorization errors, and keep write-capable tools outside any application retry loop unless the operation has its own idempotency contract. This focused lesson demonstrates the policy in isolation; attach it to the server’s model client before deployment.

```python
"""Lesson 18: configure bounded retries for transient model failures."""

from strands import ModelRetryStrategy

from agent_factory import build_agent
from agent_tools import get_order_status

retry_strategy = ModelRetryStrategy(
    max_attempts=3,
    initial_delay=1,
    max_delay=4,
)

agent = build_agent(
    instructions="Use the order-status tool before discussing an order.",
    tools=[get_order_status],
    retry_strategy=retry_strategy,
)

try:
    result = agent("Check ORD-123 and explain the next action.")
except Exception as error:
    print(f"request failed after the retry policy finished: {type(error).__name__}")
    raise
else:
    print(result)
```

## Run and verify

```bash
python 18_handle_failures.py
```

Run the normal request, then point the model configuration at an unavailable target and inspect the exhausted retry budget. Confirm the script surfaces the final error instead of retrying forever.

**Checkpoint:** Transient model work has a finite recovery budget, while terminal and unsafe operations are not retried blindly.

**Take it further:** Add deterministic jitter and expose retry exhaustion through the metric contract from the previous lesson.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/18_handle_failures.py)
