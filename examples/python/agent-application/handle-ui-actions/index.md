Riley can see the order status, but the escalation button and form become untrusted input when they cross back into the server. Validate the action boundary before the agent or a support tool can act on it.

**In this lesson**

-   Allowlisted UI actions
-   Payload validation
-   Safe browser-to-agent round trips

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Encode browser interactions as an explicit UI-action message, parse only recognized action names, and require string values in a JSON object. A request-support action renders the pre-filled form; a valid create-support-case action reaches the deterministic tool and returns CASE-123.

```python
"""Lesson 9: validate the message produced by a form or button."""

from ui_actions import format_ui_action, parse_ui_action


if __name__ == "__main__":
    message = format_ui_action(
        "create_support_case",
        {"order_id": "ORD-123", "reason": "The package has not moved since Monday."},
    )
    action = parse_ui_action(message)
    print(message)
    print(f"validated action={action.name} order_id={action.values['order_id']}")
```

## Run and verify

```bash
python 09_handle_ui_actions.py
```

Run the offline action example, then use the browser to request support and submit a reason for ORD-123. Try an unknown action or malformed value and confirm it fails before reaching the model.

**Checkpoint:** A support form round-trips its action name and string values without accepting malformed payloads.

**Take it further:** Add a maximum length for the escalation reason and cover both the accepted boundary and rejection path with tests.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/09_handle_ui_actions.py)
