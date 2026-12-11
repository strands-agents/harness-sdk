The image can run anywhere, but each environment supplies a different host, port, model, storage path, and credential source. Turn those values into a validated runtime contract instead of reading environment variables throughout the application.

**In this lesson**

-   Typed runtime configuration
-   Secret injection and redaction
-   Fail-fast startup validation

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Load the service host, port, model identifier, and session directory into one validated configuration object. Reject invalid ports and missing required values at startup, keep provider credentials in the deployment environment, and avoid printing secret contents in diagnostics.

```rust
use strands_rust_agent_application::production::RuntimeConfig;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let config = RuntimeConfig::from_env()?;

    println!("Validated runtime configuration:");
    println!("{}", serde_json::to_string_pretty(&config)?);
    println!("\nThe process will listen on http://{}", config.address());
    println!(
        "Provider credentials stay in their environment or credential chain and are not printed."
    );
    Ok(())
}
```

## Run and verify

```bash
cargo run --example configure_runtime
```

Run the lesson with the default development settings, then supply an invalid port and inspect the startup error. Add a temporary secret value and confirm the diagnostic output reports only whether it is configured.

**Checkpoint:** The application accepts valid runtime settings, rejects invalid input, and does not expose secret values.

**Take it further:** Add an allowlisted environment name and reject configuration intended for a different deployment stage.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/configure_runtime.rs)
