Riley can request escalation, but some support cases carry account or fulfillment impact that requires a person to approve the action. Add a resumable approval point before the sensitive tool runs.

**In this lesson**

-   Interrupts and resumable work
-   Approval payload validation
-   Deny-by-default behavior

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Pause before the support-case operation, return a compact approval request, and resume only after receiving a validated approve or deny decision. Treat missing, malformed, and expired decisions as denials. This focused lesson does not add an approval endpoint to the HTTP server; production integration must persist the interrupt and authenticate the reviewer who resumes it.

```python
"""Lesson 19: pause a sensitive tool call for human approval."""

import os
from typing import Any

from strands import InterventionHandler
from strands.hooks import BeforeToolCallEvent
from strands.interventions import Confirm, Proceed

from agent_factory import build_agent
from agent_tools import create_support_case, get_order_status


class SupportCaseApproval(InterventionHandler):
    name = "support-case-approval"

    def before_tool_call(
        self,
        event: BeforeToolCallEvent,
        **kwargs: Any,
    ) -> Confirm | Proceed:
        if event.tool_use["name"] != "create_support_case":
            return Proceed()
        return Confirm(
            prompt="Approve creating a support case for Riley?",
            reason="Support-case creation changes external state.",
            response=True if os.getenv("AUTO_APPROVE_SUPPORT") == "1" else None,
        )


agent = build_agent(
    instructions=(
        "Use the order-status tool, then create a support case for ORD-123 "
        "because the package has not moved."
    ),
    tools=[get_order_status, create_support_case],
    interventions=[SupportCaseApproval()],
)

result = agent("Open the support case.")
if result.interrupts:
    approval = input("Approve the support case? [y/N] ").strip().lower()
    responses = [
        {
            "interruptResponse": {
                "interruptId": interrupt.id,
                "response": approval in {"y", "yes"},
            }
        }
        for interrupt in result.interrupts
    ]
    result = agent(responses)

print(result)
```

## Run and verify

```bash
python 19_require_approval.py
```

Run the denied path, then provide an explicit approval and resume the same invocation. Confirm the tool runs only after the approval response is supplied.

**Checkpoint:** Sensitive support work runs only after an explicit, validated approval decision.

**Take it further:** Add an approval expiry and require the reviewer identity in the resume payload.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/19_require_approval.py)
