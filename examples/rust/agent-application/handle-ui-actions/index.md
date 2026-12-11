Riley can see the order status, but the escalation button and form become untrusted input when they cross back into the server. Validate the action boundary before the agent or a support tool can act on it.

**In this lesson**

-   Allowlisted UI actions
-   Payload validation
-   Safe browser-to-agent round trips

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Encode browser interactions as an explicit UI-action message, parse only recognized action names, and require string values in a JSON object. A request-support action renders the pre-filled form; a valid create-support-case action reaches the deterministic tool and returns CASE-123.

```rust
use std::collections::BTreeMap;

use strands_rust_agent_application::application::{
    escalation_form, format_ui_action, parse_ui_action,
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let values = BTreeMap::from([
        ("order_id".to_owned(), "ORD-123".to_owned()),
        (
            "reason".to_owned(),
            "The package has not moved since Monday.".to_owned(),
        ),
    ]);
    let message = format_ui_action("create_support_case", &values)?;
    let action = parse_ui_action(&message)?.expect("the example is a UI action");

    println!("{message}");
    println!(
        "validated action={} order_id={}",
        action.name, action.values["order_id"]
    );
    println!("\nForm the agent can render:");
    println!(
        "{}",
        serde_json::to_string_pretty(&escalation_form("ORD-123"))?
    );
    Ok(())
}
```

## Run and verify

```bash
cargo run --example handle_ui_actions
```

Run the offline action example, then use the browser to request support and submit a reason for ORD-123. Try an unknown action or malformed value and confirm it fails before reaching the model.

**Checkpoint:** A support form round-trips its action name and string values without accepting malformed payloads.

**Take it further:** Add a maximum length for the escalation reason and cover both the accepted boundary and rejection path with tests.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/handle_ui_actions.rs)
