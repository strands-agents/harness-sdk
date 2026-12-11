A successful smoke test permits promotion, but a safe release also needs a known rollback target and an owner for temporary resources. Encode those decisions before the first production incident.

**In this lesson**

-   Immutable release identifiers
-   Promotion and rollback gates
-   Cleanup ownership

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Evaluate a candidate release against deterministic health, readiness, and smoke-test results. Then select a deployment profile: portable Docker or Kubernetes, Amazon Bedrock AgentCore through the /ping and /invocations adapter, or a language-appropriate target such as ECS, App Runner, EKS, EC2, Lambda, or Vercel. Promote only when every required signal passes and the session state is suitable for the target’s scaling model.

```rust
use strands_rust_agent_application::production::{
    ReleaseDecision, ReleaseEvidence, evaluate_release,
};

fn env_flag(name: &str) -> bool {
    std::env::var(name).map_or(true, |value| value == "true")
}

fn positive_number(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(default)
}

fn main() {
    let evidence = ReleaseEvidence {
        image_digest: std::env::var("IMAGE_DIGEST")
            .unwrap_or_else(|_| format!("sha256:{}", "1".repeat(64))),
        previous_image: std::env::var("PREVIOUS_IMAGE")
            .unwrap_or_else(|_| "support-agent:previous".to_owned()),
        tests_passed: env_flag("TESTS_PASSED"),
        smoke_passed: env_flag("SMOKE_PASSED"),
    };
    let cleanup_after_hours = positive_number("CLEANUP_AFTER_HOURS", 24);
    let log_retention_days = positive_number("LOG_RETENTION_DAYS", 30);

    match evaluate_release(&evidence) {
        ReleaseDecision::Promote {
            image_digest,
            rollback_image,
        } => {
            println!("promote {image_digest}");
            println!("rollback target: {rollback_image}");
            println!("rollback plan: redeploy the target above if health or chat checks regress");
            println!(
                "cleanup plan: keep candidate and rollback artifacts for at least {cleanup_after_hours} hours"
            );
            println!(
                "log retention: keep deployment, smoke-test, and agent logs for {log_retention_days} days"
            );
        }
        ReleaseDecision::Hold { reasons } => {
            println!("hold release:");
            for reason in reasons {
                println!("- {reason}");
            }
            println!(
                "cleanup plan: preserve the candidate and rollback artifacts for investigation"
            );
            println!(
                "log retention: keep deployment, smoke-test, and agent logs for {log_retention_days} days"
            );
            std::process::exit(1);
        }
    }
}
```

## Run and verify

```bash
cargo run --example release_safety
```

Run the passing release fixture, then fail one signal and inspect the rollback decision. Choose one deployment profile and confirm its port, probes, identity, secrets, scaling, and session-storage requirements are explicit.

**Checkpoint:** The release plan promotes only verified artifacts and always includes rollback and cleanup actions.

**Take it further:** Add a target-specific gate without coupling the core release policy to one provider, and reject a multi-replica rollout when the session store is local.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/release_safety.rs)
