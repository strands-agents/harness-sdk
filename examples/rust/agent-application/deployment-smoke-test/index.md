The deployment reports success, but Riley still needs proof that the running service can accept a real support request. Add a smoke test that checks the public contract instead of trusting the deployment status alone.

**In this lesson**

-   Bounded endpoint probes
-   Representative support requests
-   Schema-focused deployment verification

## Application code

This lesson sits outside agent assembly, so its application, deployment, or operational code is shared. Any model-backed path still defaults to Harness.

## Build it

Probe health and readiness with short timeouts, then send one representative order-support request. Validate the HTTP status and response shape without asserting model wording, so the smoke test detects broken deployments without treating normal model variation as failure.

```rust
use std::time::Duration;

use reqwest::header::CONTENT_TYPE;
use reqwest::{Client, Method, Url};

use strands_rust_agent_application::production::{
    validate_agentcore_ping_response, validate_chat_response, validate_health_response,
    validate_readiness_response,
};

struct HttpResponse {
    status_line: String,
    body: String,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let base_url = std::env::var("BASE_URL").unwrap_or_else(|_| "http://127.0.0.1:8000".to_owned());
    let timeout_seconds = std::env::var("SMOKE_TIMEOUT_SECONDS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|seconds| (1..=120).contains(seconds))
        .unwrap_or(30);
    let client = Client::builder()
        .timeout(Duration::from_secs(timeout_seconds))
        .build()?;

    let health = request(&client, &base_url, Method::GET, "/health", None, &[]).await?;
    validate_health_response(&health.status_line, &health.body)?;
    println!("passed: GET {base_url}/health");

    let readiness = request(&client, &base_url, Method::GET, "/ready", None, &[]).await?;
    validate_readiness_response(&readiness.status_line, &readiness.body)?;
    println!("passed: GET {base_url}/ready");

    let ping = request(&client, &base_url, Method::GET, "/ping", None, &[]).await?;
    validate_agentcore_ping_response(&ping.status_line, &ping.body)?;
    println!("passed: GET {base_url}/ping returned the AgentCore health contract");

    let chat_body = serde_json::json!({
        "chat": "release-smoke-check",
        "message": "Reply with one short sentence confirming that the support agent can answer."
    })
    .to_string();
    let chat = request(
        &client,
        &base_url,
        Method::POST,
        "/api/chat",
        Some(&chat_body),
        &[],
    )
    .await?;
    validate_chat_response(&chat.status_line, &chat.body)?;
    println!("passed: POST {base_url}/api/chat returned the shared {{text, ui}} contract");

    let invocation_body = serde_json::json!({
        "prompt": "Reply with one short sentence confirming that the support agent can answer."
    })
    .to_string();
    let agentcore_headers = [(
        "X-Amzn-Bedrock-AgentCore-Runtime-Session-Id",
        "agentcore-release-smoke-00000000000000000001",
    )];
    let invocation = request(
        &client,
        &base_url,
        Method::POST,
        "/invocations",
        Some(&invocation_body),
        &agentcore_headers,
    )
    .await?;
    validate_chat_response(&invocation.status_line, &invocation.body)?;
    println!(
        "passed: POST {base_url}/invocations returned the AgentCore-compatible {{text, ui}} contract"
    );
    println!("Model-dependent wording was intentionally not asserted.");
    Ok(())
}

async fn request(
    client: &Client,
    base_url: &str,
    method: Method,
    path: &str,
    body: Option<&str>,
    headers: &[(&str, &str)],
) -> Result<HttpResponse, Box<dyn std::error::Error>> {
    let mut request = client.request(method, endpoint(base_url, path)?);
    if let Some(body) = body {
        request = request
            .header(CONTENT_TYPE, "application/json")
            .body(body.to_owned());
    }
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let response = request.send().await?;
    let status_line = format!("HTTP/1.1 {}", response.status());
    let body = response.text().await?;
    Ok(HttpResponse { status_line, body })
}

fn endpoint(base_url: &str, path: &str) -> Result<Url, Box<dyn std::error::Error>> {
    let mut base = Url::parse(base_url)?;
    if !matches!(base.scheme(), "http" | "https") {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "BASE_URL must use http:// or https://",
        )
        .into());
    }
    if base.query().is_some() || base.fragment().is_some() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "BASE_URL must not include a query string or fragment",
        )
        .into());
    }
    if !base.path().ends_with('/') {
        let path = format!("{}/", base.path());
        base.set_path(&path);
    }
    Ok(base.join(path.trim_start_matches('/'))?)
}

#[cfg(test)]
mod tests {
    use super::endpoint;

    #[test]
    fn builds_http_and_https_endpoints() {
        assert_eq!(
            endpoint("http://127.0.0.1:8000", "/health")
                .unwrap()
                .as_str(),
            "http://127.0.0.1:8000/health"
        );
        assert_eq!(
            endpoint("https://support.example.com/runtime", "/ready")
                .unwrap()
                .as_str(),
            "https://support.example.com/runtime/ready"
        );
    }

    #[test]
    fn rejects_unsupported_or_ambiguous_base_urls() {
        assert!(endpoint("ftp://support.example.com", "/health").is_err());
        assert!(endpoint("https://support.example.com?stage=test", "/health").is_err());
    }
}
```

## Run and verify

```bash
cargo run --example smoke_test
```

Run the smoke test against the local service, then point it at an unused port and inspect the actionable failure. Change the response schema temporarily and confirm the contract check catches it.

**Checkpoint:** The smoke test confirms the service probes and support response contract within a fixed timeout.

**Take it further:** Emit a machine-readable result that a deployment pipeline can attach to the release record.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/rust/01-learn/01-agent-application/examples/smoke_test.rs)
