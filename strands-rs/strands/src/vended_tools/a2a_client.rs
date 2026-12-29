//! The `a2a_client` tool (feature `a2a`): lets a model discover and message remote A2A agents,
//! limited to the endpoints you allow.
//!
//! The tool makes network requests with the host's network access. Allow only endpoints you
//! trust; the allowlist is checked before any connection is made. An endpoint's requests, and its
//! headers, stay on the origin of its agent card: interfaces the card lists on another origin are
//! not used and redirects to another origin are refused. A non-A2A HTTP error reaches the model as
//! its status, without the response body.

use std::collections::BTreeMap;
use std::sync::Arc;

use futures::StreamExt;
use serde_json::json;

use super::input::InputReader;
use crate::a2a::types::TaskState;
use crate::a2a::{A2AAgent, A2AAgentConfig, A2AEventData, A2AStreamEvent, display_url, text_from_parts};
use crate::error::Result;
use crate::tools::{FunctionTool, ToolError};
use crate::types::{JsonSchema, JsonValue};

/// The tool description shown to the model; the permitted endpoints are appended to it
/// (`DEFAULT_A2A_CLIENT_DESCRIPTION`).
pub const DEFAULT_A2A_CLIENT_DESCRIPTION: &str = "Interacts with remote A2A (Agent-to-Agent) protocol agents. Use operation='discover' to fetch an agent card from an endpoint. Use operation='send_message' to send a message and receive a response. Only the listed endpoints are permitted.";

const OPERATIONS: [&str; 2] = ["discover", "send_message"];

/// Options for [`make_a2a_client`] (`MakeA2AClientOptions`).
#[derive(Debug, Clone, Default, bon::Builder)]
pub struct MakeA2AClientOptions {
    /// The tool name. Defaults to `a2a_client`.
    #[builder(into)]
    pub name: Option<String>,
    /// The tool description. Defaults to [`DEFAULT_A2A_CLIENT_DESCRIPTION`] with the permitted
    /// endpoints.
    #[builder(into)]
    pub description: Option<String>,
    /// The endpoints the tool may reach, each a base URL or an [`A2AAgentConfig`] with its own
    /// headers (the TS `[url, ClientFactory]` entry). Keyed by `url`.
    #[builder(setters(name = allowed_endpoint_configs))]
    pub allowed_endpoints: Vec<A2AAgentConfig>,
}

impl<S: make_a2_a_client_options_builder::State> MakeA2AClientOptionsBuilder<S> {
    /// Sets the permitted endpoints from URLs or [`A2AAgentConfig`]s.
    pub fn allowed_endpoints(
        self,
        endpoints: impl IntoIterator<Item = impl Into<A2AAgentConfig>>,
    ) -> MakeA2AClientOptionsBuilder<make_a2_a_client_options_builder::SetAllowedEndpoints<S>>
    where
        S::AllowedEndpoints: make_a2_a_client_options_builder::IsUnset,
    {
        self.allowed_endpoint_configs(endpoints.into_iter().map(Into::into).collect())
    }
}

/// Creates an A2A client tool (`makeA2AClient`) with two operations: `discover` returns an
/// endpoint's agent card, `send_message` sends text and returns the remote agent's answer as
/// `{"message": {"role": "assistant", "content": [...]}}`.
///
/// Every call builds a fresh [`A2AAgent`], so nothing carries over between calls.
///
/// ```
/// use strands::Agent;
/// use strands::vended_tools::a2a_client::{make_a2a_client, MakeA2AClientOptions};
/// # use strands::testing::MockModel;
///
/// let a2a = make_a2a_client(
///     MakeA2AClientOptions::builder().allowed_endpoints(["https://agent.example.com"]).build(),
/// )?;
/// let agent = Agent::builder().model(MockModel::new()).tools([a2a]).printer(false).build()?;
/// assert!(agent.tool_registry().get("a2a_client").is_some());
/// # Ok::<(), strands::Error>(())
/// ```
///
/// # Errors
///
/// `allowed_endpoints` is empty.
pub fn make_a2a_client(options: MakeA2AClientOptions) -> Result<FunctionTool> {
    if options.allowed_endpoints.is_empty() {
        return Err(crate::Error::other(
            "allowedEndpoints must contain at least one endpoint",
        ));
    }
    let endpoints: BTreeMap<String, A2AAgentConfig> = options
        .allowed_endpoints
        .into_iter()
        .map(|config| (config.url.clone(), config))
        .collect();
    let permitted = permitted(&endpoints);
    let description = options
        .description
        .unwrap_or_else(|| format!("{DEFAULT_A2A_CLIENT_DESCRIPTION} Permitted endpoints: {permitted}."));
    let endpoints = Arc::new(endpoints);
    Ok(
        FunctionTool::builder(options.name.unwrap_or_else(|| "a2a_client".to_owned()), description)
            .input_schema(input_schema())
            .callback(move |input, _context| {
                let endpoints = endpoints.clone();
                async move { run(&endpoints, &input).await }
            }),
    )
}

fn input_schema() -> JsonSchema {
    json!({
        "type": "object",
        "properties": {
            "operation": {
                "type": "string",
                "enum": OPERATIONS,
                "description": "Action to perform — 'discover' to fetch the agent card, or 'send_message' to send a message"
            },
            "endpoint": {
                "type": "string",
                "description": "Base URL of the target A2A agent. Must be one of the permitted endpoints."
            },
            "message": {
                "anyOf": [{"type": "string"}, {"type": "null"}],
                "description": "Text to send to the agent. Required when operation is 'send_message'; ignored otherwise."
            }
        },
        "required": ["operation", "endpoint"],
        "additionalProperties": false
    })
}

async fn run(
    endpoints: &BTreeMap<String, A2AAgentConfig>,
    input: &JsonValue,
) -> std::result::Result<JsonValue, ToolError> {
    let mut reader = InputReader::new(input);
    let operation = reader.one_of("operation", &OPERATIONS);
    let endpoint = reader.string("endpoint");
    let message = reader.nullable_string("message");
    reader.finish()?;
    let endpoint = endpoint.unwrap_or_default();
    let Some(config) = find_endpoint(endpoints, endpoint) else {
        return Err(ToolError::msg(format!(
            "Endpoint '{}' is not in the allowed endpoints list. Permitted endpoints: {}",
            display_url(endpoint),
            permitted(endpoints)
        )));
    };
    let agent = A2AAgent::new(config.clone());
    match operation {
        Some("discover") => discover(&agent).await,
        _ => match message.filter(|message| !message.is_empty()) {
            Some(message) => send_message(&agent, message).await,
            None => Err(ToolError::msg("'message' is required for send_message operation")),
        },
    }
}

/// The permitted endpoints as the model sees them, without URL credentials.
fn permitted(endpoints: &BTreeMap<String, A2AAgentConfig>) -> String {
    endpoints
        .keys()
        .map(|url| display_url(url))
        .collect::<Vec<_>>()
        .join(", ")
}

/// The endpoint named `endpoint`, or the only one shown to the model as `endpoint` once its URL
/// credentials are stripped.
fn find_endpoint<'a>(endpoints: &'a BTreeMap<String, A2AAgentConfig>, endpoint: &str) -> Option<&'a A2AAgentConfig> {
    endpoints.get(endpoint).or_else(|| {
        let mut shown = endpoints.iter().filter(|(url, _)| display_url(url) == endpoint);
        match (shown.next(), shown.next()) {
            (Some((_, config)), None) => Some(config),
            _ => None,
        }
    })
}

async fn discover(agent: &A2AAgent) -> std::result::Result<JsonValue, ToolError> {
    let card = agent.get_agent_card().await.map_err(|error| {
        ToolError::msg(format!(
            "Failed to discover agent card at '{}': {error}",
            display_url(agent.id())
        ))
    })?;
    serde_json::to_value(card).map_err(ToolError::new)
}

async fn send_message(agent: &A2AAgent, message: &str) -> std::result::Result<JsonValue, ToolError> {
    let failed = |error: crate::Error| {
        ToolError::msg(format!(
            "Failed to send message to '{}': {error}",
            display_url(agent.id())
        ))
    };
    let mut task_state = None;
    let mut status_text = String::new();
    let mut result = None;
    let mut stream = agent.stream(message);
    while let Some(event) = stream.next().await {
        match event.map_err(failed)? {
            A2AStreamEvent::A2AStreamUpdate(update) => {
                let status = match &update.event {
                    A2AEventData::Task(task) => &task.status,
                    A2AEventData::StatusUpdate(update) => &update.status,
                    _ => continue,
                };
                task_state = Some(status.state.clone());
                status_text = status
                    .message
                    .as_ref()
                    .map(|message| text_from_parts(&message.parts).replace('\n', " "))
                    .unwrap_or_default();
            }
            A2AStreamEvent::A2AResult(event) => result = Some(event.result),
        }
    }
    let result = result.ok_or_else(|| failed(crate::Error::other("A2A stream ended without a result")))?;
    if let Some(state) = task_state.filter(|state| *state != TaskState::Completed) {
        return Err(ToolError::msg(
            format!(
                "Remote agent at '{}' did not complete: task state is '{}'. {status_text}",
                display_url(agent.id()),
                state_name(&state)
            )
            .trim_end(),
        ));
    }
    Ok(json!({"message": {"role": "assistant", "content": result.last_message().content}}))
}

/// The state's name as the tool reports it: `TASK_STATE_INPUT_REQUIRED` as `input-required`.
fn state_name(state: &TaskState) -> String {
    serde_json::to_value(state)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_default()
        .trim_start_matches("TASK_STATE_")
        .to_lowercase()
        .replace('_', "-")
}

/// Ports `strands-ts/src/vended-tools/a2a-client/__tests__/a2a-client.test.ts`, against a scripted
/// A2A server on localhost.
#[cfg(test)]
mod tests;
