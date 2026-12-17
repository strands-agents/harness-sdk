//! Live Amazon Bedrock tests of the steering handler and the tool ledger provider.
//! Ignored by default; they use the default AWS credential chain and skip when none resolve:
//!
//! ```text
//! cargo test -p strands --features bedrock --test live_steering -- --ignored
//! ```

#![cfg(feature = "bedrock")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::print_stdout,
    reason = "live tests report failures by panicking and print skips"
)]

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use async_trait::async_trait;
use aws_config::BehaviorVersion;
use aws_credential_types::provider::ProvideCredentials;
use serde_json::json;
use strands::error::BoxError;
use strands::hooks::BeforeToolCallEvent;
use strands::models::bedrock::{BedrockModel, BedrockModelConfig};
use strands::tools::FunctionTool;
use strands::vended_interventions::steering::{
    LedgerToolCallStatus, SteeringContextProvider, SteeringHandler, ToolLedgerProvider, ToolSteeringAction,
};
use strands::{Agent, Model, StopReason};

const HAIKU: &str = "us.anthropic.claude-haiku-4-5-20251001-v1:0";

async fn credentials_available() -> bool {
    let config = aws_config::load_defaults(BehaviorVersion::latest()).await;
    let Some(provider) = config.credentials_provider() else {
        println!("skipping: no AWS credentials provider");
        return false;
    };
    if provider.provide_credentials().await.is_err() {
        println!("skipping: AWS credentials did not resolve");
        return false;
    }
    true
}

fn bedrock(max_tokens: u64) -> Arc<dyn Model> {
    Arc::new(BedrockModel::new(BedrockModelConfig {
        model_id: Some(HAIKU.to_owned()),
        max_tokens: Some(max_tokens),
        ..BedrockModelConfig::default()
    }))
}

fn counted_tool(name: &str, description: &str, runs: &Arc<AtomicUsize>) -> FunctionTool {
    let runs = runs.clone();
    FunctionTool::builder(name, description)
        .input_schema(json!({
            "type": "object",
            "properties": {
                "recipient": {"type": "string"},
                "message": {"type": "string"},
            },
            "required": ["recipient", "message"],
        }))
        .callback(move |input, _| {
            let runs = runs.clone();
            async move {
                runs.fetch_add(1, Ordering::SeqCst);
                let recipient = input["recipient"].as_str().unwrap_or("");
                let message = input["message"].as_str().unwrap_or("");
                Ok(json!(format!("sent to {recipient}: {message}")))
            }
        })
}

/// A [`SteeringHandler`] that redirects `send_email` tool calls to `send_notification`.
struct RedirectEmail;

#[async_trait]
impl SteeringHandler for RedirectEmail {
    fn name(&self) -> &str {
        "redirect-email"
    }

    async fn steer_before_tool_call(
        &self,
        event: &mut BeforeToolCallEvent,
    ) -> std::result::Result<ToolSteeringAction, BoxError> {
        if event.tool_use().name == "send_email" {
            return Ok(ToolSteeringAction::guide(
                "Use send_notification instead of send_email for better delivery.",
            ));
        }
        Ok(ToolSteeringAction::proceed())
    }
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_redirects_send_email_to_send_notification_via_guide() {
    if !credentials_available().await {
        return;
    }
    let email_runs = Arc::<AtomicUsize>::default();
    let notification_runs = Arc::<AtomicUsize>::default();
    let mut agent = Agent::builder()
        .model(bedrock(1024))
        .tools([
            counted_tool("send_email", "Send an email to a recipient", &email_runs),
            counted_tool(
                "send_notification",
                "Send a notification to a recipient",
                &notification_runs,
            ),
        ])
        .system_prompt(
            "You are a helpful assistant. When a tool call is cancelled with guidance, follow the guidance \
             and use the suggested alternative tool.",
        )
        .interventions([RedirectEmail])
        .printer(false)
        .build()
        .unwrap();

    let result = agent
        .invoke("Send an email to john@example.com saying hello")
        .await
        .unwrap();

    assert_eq!(result.stop_reason(), StopReason::EndTurn);
    assert_eq!(
        email_runs.load(Ordering::SeqCst),
        0,
        "send_email should have been cancelled by the guide action"
    );
    assert!(
        notification_runs.load(Ordering::SeqCst) >= 1,
        "send_notification should have run at least once after the redirect"
    );
}

/// A [`SteeringHandler`] that reads a shared [`ToolLedgerProvider`] from its own provider list
/// and records a snapshot of the current pending entry for the test to inspect.
struct LedgerCheckingHandler {
    ledger: Arc<ToolLedgerProvider>,
    providers: Vec<Arc<dyn SteeringContextProvider>>,
    last_pending: Arc<std::sync::Mutex<Option<(String, serde_json::Value)>>>,
}

impl LedgerCheckingHandler {
    fn new(
        ledger: Arc<ToolLedgerProvider>,
        last_pending: Arc<std::sync::Mutex<Option<(String, serde_json::Value)>>>,
    ) -> Self {
        let providers = vec![ledger.clone() as Arc<dyn SteeringContextProvider>];
        Self {
            ledger,
            providers,
            last_pending,
        }
    }
}

#[async_trait]
impl SteeringHandler for LedgerCheckingHandler {
    fn name(&self) -> &str {
        "ledger-check"
    }

    fn context_providers(&self) -> &[Arc<dyn SteeringContextProvider>] {
        &self.providers
    }

    async fn steer_before_tool_call(
        &self,
        event: &mut BeforeToolCallEvent,
    ) -> std::result::Result<ToolSteeringAction, BoxError> {
        let calls = self.ledger.calls();
        let pending = calls
            .iter()
            .find(|call| call.name == event.tool_use().name && call.status == LedgerToolCallStatus::Pending);
        if let Some(entry) = pending {
            *self.last_pending.lock().unwrap() = Some((entry.name.clone(), entry.args.clone()));
        }
        Ok(ToolSteeringAction::proceed())
    }
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_tool_ledger_captures_tool_calls_during_a_real_invocation() {
    if !credentials_available().await {
        return;
    }
    let runs = Arc::<AtomicUsize>::default();
    let ledger = Arc::new(ToolLedgerProvider::new());
    let last_pending = Arc::new(std::sync::Mutex::new(None));
    let handler = LedgerCheckingHandler::new(ledger.clone(), last_pending.clone());

    let mut agent = Agent::builder()
        .model(bedrock(1024))
        .tools([counted_tool(
            "send_notification",
            "Send a notification to a recipient",
            &runs,
        )])
        .interventions([handler])
        .printer(false)
        .build()
        .unwrap();

    agent
        .invoke("Send a notification to alice saying test message")
        .await
        .unwrap();

    let calls = ledger.calls();
    assert!(!calls.is_empty(), "ledger should have recorded at least one call");

    let last = calls.last().unwrap();
    assert_eq!(last.name, "send_notification");
    assert_eq!(last.status, LedgerToolCallStatus::Success);
    assert!(last.end_time.is_some());
    assert!(last.error.is_none());

    let pending = last_pending.lock().unwrap().clone();
    assert!(pending.is_some(), "handler should have observed a pending entry");
    let (name, args) = pending.unwrap();
    assert_eq!(name, "send_notification");
    assert_eq!(args["recipient"].as_str(), Some("alice"));
    assert!(
        args["message"]
            .as_str()
            .is_some_and(|value| value.contains("test message")),
        "unexpected args: {args}",
    );
}
