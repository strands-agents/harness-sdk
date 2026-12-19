//! [`A2AAgent`]: a remote A2A agent called like a local one.

use std::collections::BTreeMap;
use std::fmt;

use std::sync::Arc;

use ::a2a_client::jsonrpc::JsonRpcTransportFactory;
use ::a2a_client::rest::RestTransportFactory;
use ::a2a_client::{A2AClient, A2AClientFactory, Transport};
use futures::StreamExt;
use indexmap::IndexMap;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use tokio::sync::OnceCell;

use super::events::{A2AResultEvent, A2AStreamEvent, A2AStreamUpdateEvent};
use super::types::{
    AgentCard, Message as A2AMessage, Part, Role as A2ARole, SendMessageRequest, SendMessageResponse,
    TRANSPORT_PROTOCOL_JSONRPC, TaskState,
};
use super::{A2AEventData, log_experimental_warning, text_from_parts};
use crate::agent::{AgentResult, InvocationState, InvokeArgs, InvokeOptions};
use crate::error::{Error, Result};
use crate::models::BoxStream;
use crate::types::{ContentBlock, Message, Role, StopReason};

/// Where an agent card lives relative to the agent's base URL (`AGENT_CARD_PATH`).
const DEFAULT_AGENT_CARD_PATH: &str = ".well-known/agent-card.json";

/// Configuration of an [`A2AAgent`] (`A2AAgentConfig`).
#[derive(Debug, Clone, Default, PartialEq, Eq, bon::Builder)]
pub struct A2AAgentConfig {
    /// Base URL of the remote agent.
    #[builder(into)]
    pub url: String,
    /// Path of the agent card, resolved against `url`. Defaults to `.well-known/agent-card.json`.
    #[builder(into)]
    pub agent_card_path: Option<String>,
    /// Unique identifier. Defaults to `url`.
    #[builder(into)]
    pub id: Option<String>,
    /// Name. When unset, the agent card's name after the first connection.
    #[builder(into)]
    pub name: Option<String>,
    /// Description. When unset, the agent card's description after the first connection.
    #[builder(into)]
    pub description: Option<String>,
    /// Headers sent with every request, such as `Authorization` (the role of the TS
    /// `clientFactory`).
    pub headers: Option<BTreeMap<String, String>>,
}

impl From<&str> for A2AAgentConfig {
    fn from(url: &str) -> Self {
        Self {
            url: url.to_owned(),
            ..Self::default()
        }
    }
}

impl From<String> for A2AAgentConfig {
    fn from(url: String) -> Self {
        Self { url, ..Self::default() }
    }
}

/// A remote A2A agent called like a local agent (`A2AAgent`).
///
/// It connects on first use: it fetches the agent card, then sends each invocation as
/// `SendStreamingMessage` (or `SendMessage` when the card does not advertise streaming) over the
/// card's JSON-RPC or HTTP+JSON interface, and returns the answer as an [`AgentResult`] with the
/// text of the last complete event.
///
/// ```no_run
/// use strands::a2a::A2AAgent;
///
/// # async fn run() -> strands::Result<()> {
/// let remote = A2AAgent::new("http://127.0.0.1:9000");
/// let result = remote.invoke("Hello, remote agent!").await?;
/// println!("{result}");
/// # Ok(())
/// # }
/// ```
pub struct A2AAgent {
    config: A2AAgentConfig,
    id: String,
    client: OnceCell<Connection>,
}

/// A connected agent: its card and the a2a-rs client for the interface it negotiated.
struct Connection {
    card: AgentCard,
    client: A2AClient<Box<dyn Transport>>,
}

impl A2AAgent {
    /// An agent for the remote agent at a URL or with a configuration.
    pub fn new(config: impl Into<A2AAgentConfig>) -> Self {
        let config = config.into();
        let id = config.id.clone().unwrap_or_else(|| config.url.clone());
        Self {
            config,
            id,
            client: OnceCell::new(),
        }
    }

    /// The identifier: the configured id, else the URL.
    #[must_use]
    pub fn id(&self) -> &str {
        &self.id
    }

    /// The configured name, else the agent card's once connected.
    #[must_use]
    pub fn name(&self) -> Option<&str> {
        self.config.name.as_deref().or_else(|| {
            self.client
                .get()
                .map(|connection| connection.card.name.as_str())
                .filter(|name| !name.is_empty())
        })
    }

    /// The configured description, else the agent card's once connected.
    #[must_use]
    pub fn description(&self) -> Option<&str> {
        self.config.description.as_deref().or_else(|| {
            self.client
                .get()
                .map(|connection| connection.card.description.as_str())
                .filter(|description| !description.is_empty())
        })
    }

    /// The remote agent's card, connecting on the first call (`getAgentCard`).
    ///
    /// # Errors
    ///
    /// The card cannot be fetched or parsed, or it offers no A2A 1.0 JSON-RPC or HTTP+JSON
    /// interface.
    pub async fn get_agent_card(&self) -> Result<&AgentCard> {
        Ok(&self.connection().await?.card)
    }

    /// Invokes the remote agent and returns the result, consuming [`stream`](Self::stream).
    ///
    /// # Errors
    ///
    /// The connection or the request fails, or the server answers with an
    /// [`A2AError`](super::A2AError).
    pub async fn invoke(&self, args: impl Into<InvokeArgs>) -> Result<AgentResult> {
        self.invoke_with(args, InvokeOptions::default()).await
    }

    /// [`invoke`](Self::invoke) with options; see [`stream_with`](Self::stream_with).
    ///
    /// # Errors
    ///
    /// As [`invoke`](Self::invoke).
    pub async fn invoke_with(&self, args: impl Into<InvokeArgs>, options: InvokeOptions) -> Result<AgentResult> {
        let mut stream = self.stream_with(args, options);
        let mut result = None;
        while let Some(event) = stream.next().await {
            if let A2AStreamEvent::A2AResult(event) = event? {
                result = Some(event.result);
            }
        }
        result.ok_or_else(|| Error::other("A2A stream ended without a result"))
    }

    /// Streams the remote invocation: an [`A2AStreamEvent::A2AStreamUpdate`] for each A2A event,
    /// then an [`A2AStreamEvent::A2AResult`].
    pub fn stream(&self, args: impl Into<InvokeArgs>) -> BoxStream<'_, Result<A2AStreamEvent>> {
        self.stream_with(args, InvokeOptions::default())
    }

    /// [`stream`](Self::stream) with options. The `invocation_state` is returned on the result;
    /// the remote agent runs in another process and cannot read it. Other options are ignored.
    pub fn stream_with(
        &self,
        args: impl Into<InvokeArgs>,
        options: InvokeOptions,
    ) -> BoxStream<'_, Result<A2AStreamEvent>> {
        let text = extract_text_from_args(&args.into());
        let invocation_state = options.invocation_state.unwrap_or_default();
        Box::pin(async_stream::stream! {
            let connection = match self.connection().await {
                Ok(connection) => connection,
                Err(error) => {
                    yield Err(error);
                    return;
                }
            };
            let request = SendMessageRequest {
                message: A2AMessage::new(A2ARole::User, vec![Part::text(text)]),
                configuration: None,
                metadata: None,
                tenant: None,
            };
            let mut events = match connection.send(&request).await {
                Ok(events) => events,
                Err(error) => {
                    yield Err(error);
                    return;
                }
            };
            let mut accumulator = Accumulator::default();
            while let Some(event) = events.next().await {
                match event {
                    Ok(event) => {
                        accumulator.add(&event);
                        yield Ok(A2AStreamEvent::A2AStreamUpdate(Box::new(A2AStreamUpdateEvent::new(event))));
                    }
                    Err(error) => {
                        yield Err(error.into());
                        return;
                    }
                }
            }
            let result = accumulator.into_result(invocation_state);
            yield Ok(A2AStreamEvent::A2AResult(A2AResultEvent::new(result)));
        })
    }

    async fn connection(&self) -> Result<&Connection> {
        self.client
            .get_or_try_init(|| async {
                log_experimental_warning();
                let headers = header_map(self.config.headers.as_ref())?;
                Connection::connect(&self.config.url, self.config.agent_card_path.as_deref(), headers).await
            })
            .await
    }
}

impl Connection {
    /// Fetches the card at `path` resolved against `base_url` and connects to its preferred
    /// interface, JSON-RPC first. Every request carries `headers`.
    async fn connect(base_url: &str, path: Option<&str>, headers: HeaderMap) -> Result<Self> {
        let http = reqwest::Client::builder()
            .default_headers(headers)
            .build()
            .map_err(|error| Error::other(format!("failed to create the HTTP client: {error}")))?;
        let card_url = reqwest::Url::parse(base_url)
            .and_then(|base| base.join(path.unwrap_or(DEFAULT_AGENT_CARD_PATH)))
            .map_err(|error| Error::other(format!("Invalid agent URL '{base_url}': {error}")))?;
        let response = http
            .get(card_url.clone())
            .send()
            .await
            .map_err(|error| Error::other(format!("Failed to fetch Agent Card from {card_url}: {error}")))?;
        if !response.status().is_success() {
            return Err(Error::other(format!(
                "Failed to fetch Agent Card from {card_url}: {}",
                response.status().as_u16()
            )));
        }
        let card: AgentCard = response
            .json()
            .await
            .map_err(|error| Error::other(format!("Failed to parse Agent Card from {card_url}: {error}")))?;
        let client = A2AClientFactory::builder()
            .no_defaults()
            .register(Arc::new(JsonRpcTransportFactory::new(Some(http.clone()))))
            .register(Arc::new(RestTransportFactory::new(Some(http))))
            .preferred_bindings(vec![TRANSPORT_PROTOCOL_JSONRPC.to_owned()])
            .build()
            .create_from_card(&card)
            .await?;
        Ok(Self { card, client })
    }

    /// `SendStreamingMessage`, or one `SendMessage` when the card does not advertise streaming,
    /// as `@a2a-js/sdk` falls back.
    async fn send(
        &self,
        request: &SendMessageRequest,
    ) -> Result<BoxStream<'static, std::result::Result<A2AEventData, super::A2AError>>> {
        if self.card.capabilities.streaming == Some(true) {
            return Ok(self.client.send_streaming_message(request).await?);
        }
        let event = match self.client.send_message(request).await? {
            SendMessageResponse::Task(task) => A2AEventData::Task(task),
            SendMessageResponse::Message(message) => A2AEventData::Message(message),
        };
        Ok(Box::pin(futures::stream::once(async { Ok(event) })))
    }
}

impl fmt::Debug for A2AAgent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("A2AAgent")
            .field("id", &self.id)
            .field("url", &self.config.url)
            .field("connected", &self.client.initialized())
            .finish_non_exhaustive()
    }
}

fn header_map(headers: Option<&BTreeMap<String, String>>) -> Result<HeaderMap> {
    let mut map = HeaderMap::new();
    for (name, value) in headers.into_iter().flatten() {
        let name = HeaderName::try_from(name.as_str())
            .map_err(|error| Error::other(format!("Invalid header name '{name}': {error}")))?;
        let value = HeaderValue::try_from(value.as_str())
            .map_err(|error| Error::other(format!("Invalid value for header '{name}': {error}")))?;
        map.insert(name, value);
    }
    Ok(map)
}

/// The text sent to the remote agent: the text blocks of the input, or of the last user message,
/// joined by newlines.
fn extract_text_from_args(args: &InvokeArgs) -> String {
    let blocks: &[ContentBlock] = match args {
        InvokeArgs::Text(text) => return text.clone(),
        InvokeArgs::ContentBlocks(blocks) => blocks,
        InvokeArgs::Messages(messages) => match messages.iter().rev().find(|message| message.role == Role::User) {
            Some(message) => &message.content,
            None => return String::new(),
        },
        InvokeArgs::InterruptResponses(responses) => {
            if !responses.is_empty() {
                warn_non_text(responses.len());
            }
            return String::new();
        }
    };
    let non_text = blocks.iter().filter(|block| block.as_text().is_none()).count();
    if non_text > 0 {
        warn_non_text(non_text);
    }
    blocks
        .iter()
        .filter_map(ContentBlock::as_text)
        .collect::<Vec<_>>()
        .join("\n")
}

fn warn_non_text(count: usize) {
    tracing::warn!(
        "non_text_blocks=<{count}> | stripping non-text content blocks, A2AAgent does not yet support non-text content"
    );
}

/// Tracks the last event, the last complete event and the streamed artifact text.
#[derive(Default)]
struct Accumulator {
    last: Option<A2AEventData>,
    last_complete: Option<A2AEventData>,
    artifact_texts: IndexMap<String, Vec<String>>,
}

impl Accumulator {
    fn add(&mut self, event: &A2AEventData) {
        if is_complete_event(event) {
            self.last_complete = Some(event.clone());
        }
        if let A2AEventData::ArtifactUpdate(update) = event {
            let id = &update.artifact.artifact_id;
            if update.append != Some(true) {
                self.artifact_texts.insert(id.clone(), Vec::new());
            }
            let text = text_from_parts(&update.artifact.parts);
            if !text.is_empty() {
                self.artifact_texts.entry(id.clone()).or_default().push(text);
            }
        }
        self.last = Some(event.clone());
    }

    fn into_result(self, invocation_state: InvocationState) -> AgentResult {
        let accumulated = self
            .artifact_texts
            .values()
            .map(|chunks| chunks.concat())
            .collect::<Vec<_>>()
            .join("\n");
        let event = self.last_complete.or(self.last);
        let mut text = extract_text_from_event(event.as_ref());
        if text.is_empty() {
            text = accumulated;
        }
        let last_message = Message::new(Role::Assistant, vec![ContentBlock::text(text)]);
        AgentResult::new(StopReason::EndTurn, last_message).with_invocation_state(invocation_state)
    }
}

fn is_complete_event(event: &A2AEventData) -> bool {
    match event {
        A2AEventData::Message(_) | A2AEventData::Task(_) => true,
        A2AEventData::ArtifactUpdate(update) => update.last_chunk == Some(true),
        A2AEventData::StatusUpdate(update) => update.status.state == TaskState::Completed,
    }
}

fn extract_text_from_event(event: Option<&A2AEventData>) -> String {
    match event {
        None => String::new(),
        Some(A2AEventData::Message(message)) => text_from_parts(&message.parts),
        Some(A2AEventData::Task(task)) => {
            let parts: Vec<Part> = task
                .artifacts
                .iter()
                .flatten()
                .flat_map(|artifact| artifact.parts.iter().cloned())
                .collect();
            let artifact_text = text_from_parts(&parts);
            let status_text = task
                .status
                .message
                .as_ref()
                .map(|message| text_from_parts(&message.parts))
                .unwrap_or_default();
            if task.status.state == TaskState::Completed {
                return if artifact_text.is_empty() {
                    status_text
                } else {
                    artifact_text
                };
            }
            // A task that stopped for another reason (input required) keeps the message that says why.
            [artifact_text, status_text]
                .into_iter()
                .filter(|text| !text.is_empty())
                .collect::<Vec<_>>()
                .join("\n")
        }
        Some(A2AEventData::ArtifactUpdate(update)) => text_from_parts(&update.artifact.parts),
        Some(A2AEventData::StatusUpdate(update)) => update
            .status
            .message
            .as_ref()
            .map(|message| text_from_parts(&message.parts))
            .unwrap_or_default(),
    }
}

/// Ports `strands-ts/src/a2a/__tests__/a2a-agent.test.ts`, against a scripted A2A server on
/// localhost.
#[cfg(test)]
mod tests;
