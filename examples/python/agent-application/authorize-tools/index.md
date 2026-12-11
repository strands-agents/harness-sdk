Approval protects one sensitive operation, but the service still needs a consistent rule for which role may read an order or create a support case. Enforce that rule before tool calling crosses the application boundary.

**In this lesson**

-   Role and tool context
-   Tool allowlists
-   Deny-by-default policy

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Evaluate the current role and requested tool through one deterministic policy function. Allow order lookup for read-only roles, reserve case creation for the support role, and deny every unknown tool before business logic runs. Carry authenticated actor context into the tool boundary, including before optional Shell or Box execution.

```python
"""Lesson 20: enforce tool authorization before business logic runs."""

import os
from typing import Any

from strands import InterventionHandler
from strands.hooks import BeforeToolCallEvent
from strands.interventions import Deny, Proceed

from agent_factory import build_agent
from agent_tools import create_support_case, get_order_status
from production_support import authorize_tool


class RoleAuthorization(InterventionHandler):
    name = "role-authorization"

    def __init__(self, role: str) -> None:
        self.role = role

    def before_tool_call(
        self,
        event: BeforeToolCallEvent,
        **kwargs: Any,
    ) -> Deny | Proceed:
        tool_name = event.tool_use["name"]
        if authorize_tool(self.role, tool_name):
            return Proceed(reason=f"{self.role} may use {tool_name}")
        return Deny(reason=f"Role {self.role} may not use {tool_name}.")


role = os.getenv("SUPPORT_ROLE", "viewer")
agent = build_agent(
    instructions=(
        "Check ORD-123, then create a support case because the package has not moved. "
        "Respect any authorization error returned by a tool."
    ),
    tools=[get_order_status, create_support_case],
    interventions=[RoleAuthorization(role)],
)

print(f"role: {role}")
print(agent("Help Riley with the delayed order."))
```

## Run and verify

```bash
python 20_authorize_tools.py
```

Run the viewer and support-role paths. Confirm the viewer can look up ORD-123 but cannot create a case, while the support role can perform both operations.

**Checkpoint:** Each actor receives the minimum tool access required for the support task.

**Take it further:** Add tenant context and audit every denied tool call.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/20_authorize_tools.py)
