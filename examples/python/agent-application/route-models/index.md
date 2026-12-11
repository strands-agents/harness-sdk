The support service should not depend on one model endpoint remaining available forever. Put multiple configured candidates behind one model router while keeping the support tools and application contract unchanged.

**In this lesson**

-   Named model candidates
-   Routing strategies
-   Bounded failover

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Create named primary and fallback model candidates, choose a routing strategy, and limit how many times one invocation may switch models. Give the router to the same support agent so tools and response handling remain independent of the selected provider. Use Decider only for bounded choices inside an allowed route set.

```python
"""Lesson 24: route between configured models with ordered failover."""

import os

from strands.models import ModelRouter, RoutingCandidate

from agent_factory import build_agent, build_sdk_model, default_model_id, load_model_settings
from agent_tools import get_order_status

fast_model = build_sdk_model(
    load_model_settings(model_id=os.getenv("FAST_MODEL_ID", default_model_id("fast")))
)
quality_model = build_sdk_model(
    load_model_settings(model_id=os.getenv("QUALITY_MODEL_ID", default_model_id("quality")))
)

router = ModelRouter(
    [
        RoutingCandidate(
            model=fast_model,
            name="fast",
            description="Short order-status responses.",
        ),
        RoutingCandidate(
            model=quality_model,
            name="quality",
            description="Detailed support reasoning and fallback.",
        ),
    ],
    max_switches=1,
)

agent = build_agent(
    model=router,
    instructions="Use the order-status tool before discussing an order.",
    tools=[get_order_status],
)

print(agent("Give Riley a concise status update for ORD-123."))
```

## Run and verify

```bash
python 24_route_models.py
```

Run the request with both candidates configured, then point the primary at an unavailable model and inspect the bounded fallback behavior.

**Checkpoint:** The support agent uses a model router with named candidates and a bounded fallback path.

**Take it further:** Add another candidate and exclude models unavailable in the selected region.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/24_route_models.py)
