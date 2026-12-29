//! [`A2AAgent`]: a remote A2A agent called like a local one.

use std::borrow::Cow;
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
    AgentCard, AgentInterface, Message as A2AMessage, Part, Role as A2ARole, SendMessageRequest, SendMessageResponse,
    TRANSPORT_PROTOCOL_HTTP_JSON, TRANSPORT_PROTOCOL_JSONRPC, TaskState,
};
use super::{A2AEventData, log_experimental_warning, text_from_parts};
use crate::agent::{AgentResult, InvocationState, InvokeArgs, InvokeOptions};
use crate::error::{Error, Result};
use crate::models::BoxStream;
use crate::types::{ContentBlock, Message, Role, StopReason};

/// Where an agent card lives relative to the agent's base URL (`AGENT_CARD_PATH`).
const DEFAULT_AGENT_CARD_PATH: &str = ".well-known/agent-card.json";

/// Most redirects one request follows, as reqwest's default policy.
const MAX_REDIRECTS: usize = 10;

/// Configuration of an [`A2AAgent`] (`A2AAgentConfig`). Its `Debug` output counts the headers
/// without printing them, since they can hold credentials.
#[derive(Clone, Default, PartialEq, Eq, bon::Builder)]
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
    /// `clientFactory`). They reach only the agent card's origin (scheme, host and port): the
    /// agent uses only the card's interfaces on that origin and follows no redirect off it.
    pub headers: Option<BTreeMap<String, String>>,
}

impl fmt::Debug for A2AAgentConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("A2AAgentConfig")
            .field("url", &display_url(&self.url))
            .field("agent_card_path", &self.agent_card_path)
            .field("id", &self.id.as_deref().map(display_url))
            .field("name", &self.name)
            .field("description", &self.description)
            .field("headers", &self.headers.as_ref().map(BTreeMap::len))
            .finish()
    }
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
/// Every request stays on the agent card's origin, so the configured headers reach no other
/// host: interfaces on another origin, or with credentials in their URL, are skipped, and a
/// redirect to another origin fails the request. A non-A2A HTTP error is reported by its status
/// alone, without the response body.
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
    /// interface on its own origin.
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
    /// Every request, redirects included, stays on the card's origin.
    async fn connect(base_url: &str, path: Option<&str>, headers: HeaderMap) -> Result<Self> {
        let card_url = reqwest::Url::parse(base_url)
            .and_then(|base| base.join(path.unwrap_or(DEFAULT_AGENT_CARD_PATH)))
            .map_err(|error| Error::other(format!("Invalid agent URL: {error}")))?;
        let shown = display_url(card_url.as_str()).into_owned();
        let http = reqwest::Client::builder()
            .default_headers(headers)
            .redirect(same_origin_redirects(card_url.clone()))
            .build()
            .map_err(|error| Error::other(format!("failed to create the HTTP client: {error}")))?;
        let response = http.get(card_url.clone()).send().await.map_err(|error| {
            Error::other(format!(
                "Failed to fetch Agent Card from {shown}: {}",
                error_chain(&error.without_url())
            ))
        })?;
        if !response.status().is_success() {
            return Err(Error::other(format!(
                "Failed to fetch Agent Card from {shown}: {}",
                response.status().as_u16()
            )));
        }
        let card = read_card(response)
            .await
            .map_err(|problem| problem.into_error(&shown))?;
        let reachable = same_origin_card(&card, &card_url)?;
        let client = A2AClientFactory::builder()
            .no_defaults()
            .register(Arc::new(JsonRpcTransportFactory::new(Some(http.clone()))))
            .register(Arc::new(RestTransportFactory::new(Some(http))))
            .preferred_bindings(vec![TRANSPORT_PROTOCOL_JSONRPC.to_owned()])
            .build()
            .create_from_card(&reachable)
            .await
            .map_err(without_response_body)?;
        Ok(Self { card, client })
    }

    /// `SendStreamingMessage`, or one `SendMessage` when the card does not advertise streaming,
    /// as `@a2a-js/sdk` falls back.
    async fn send(
        &self,
        request: &SendMessageRequest,
    ) -> Result<BoxStream<'static, std::result::Result<A2AEventData, super::A2AError>>> {
        if self.card.capabilities.streaming == Some(true) {
            let events = self
                .client
                .send_streaming_message(request)
                .await
                .map_err(without_response_body)?;
            return Ok(Box::pin(events.map(|event| event.map_err(without_response_body))));
        }
        let event = match self.client.send_message(request).await.map_err(without_response_body)? {
            SendMessageResponse::Task(task) => A2AEventData::Task(task),
            SendMessageResponse::Message(message) => A2AEventData::Message(message),
        };
        Ok(Box::pin(futures::stream::once(async { Ok(event) })))
    }
}

impl fmt::Debug for A2AAgent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("A2AAgent")
            .field("id", &display_url(&self.id))
            .field("url", &display_url(&self.config.url))
            .field("connected", &self.client.initialized())
            .finish_non_exhaustive()
    }
}

/// Follows a redirect only to `trusted`'s origin, so the configured headers never leave it: reqwest
/// drops `Authorization` on a cross-host redirect but keeps every other header, an API key
/// included.
fn same_origin_redirects(trusted: reqwest::Url) -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() > MAX_REDIRECTS {
            attempt.error("too many redirects")
        } else if same_origin(attempt.url(), &trusted) {
            attempt.follow()
        } else {
            tracing::warn!(
                "origin=<{}>, trusted_origin=<{}> | refusing a redirect to another origin",
                attempt.url().origin().ascii_serialization(),
                trusted.origin().ascii_serialization()
            );
            attempt.error("redirect to another origin refused")
        }
    })
}

/// Whether `url` is HTTP or HTTPS on `trusted`'s origin: the same scheme, host and port, with the
/// host normalized (case, IP forms) and a default port made explicit.
fn same_origin(url: &reqwest::Url, trusted: &reqwest::Url) -> bool {
    matches!(url.scheme(), "http" | "https") && url.origin() == trusted.origin()
}

/// The card without the JSON-RPC and HTTP+JSON interfaces that are off `card_url`'s origin or carry
/// credentials in their URL, so the client cannot pick one. Other bindings stay for the client to
/// refuse as unsupported. The card itself is returned to callers unchanged.
fn same_origin_card(card: &AgentCard, card_url: &reqwest::Url) -> Result<AgentCard> {
    let supported = |interface: &AgentInterface| {
        [TRANSPORT_PROTOCOL_JSONRPC, TRANSPORT_PROTOCOL_HTTP_JSON].contains(&interface.protocol_binding.as_str())
    };
    let mut reachable = card.clone();
    reachable.supported_interfaces.retain(|interface| {
        let usable = !supported(interface)
            || reqwest::Url::parse(&interface.url).is_ok_and(|url| {
                same_origin(&url, card_url) && url.username().is_empty() && url.password().is_none()
            });
        if !usable {
            tracing::warn!(
                "protocol=<{}>, trusted_origin=<{}> | skipping an agent card interface that is not on the card's origin",
                interface.protocol_binding,
                card_url.origin().ascii_serialization()
            );
        }
        usable
    });
    let skipped = reachable.supported_interfaces.len() < card.supported_interfaces.len();
    if skipped && !reachable.supported_interfaces.iter().any(supported) {
        return Err(Error::other(format!(
            "Agent Card from {card_url} lists no interface on {}; interfaces on another origin are not used",
            card_url.origin().ascii_serialization()
        )));
    }
    Ok(reachable)
}

/// Largest agent card body read, so a peer cannot make the client buffer an unbounded body.
const MAX_AGENT_CARD_BYTES: usize = 1024 * 1024;

/// `value` as it may be shown in errors, logs and `Debug`: a URL without its username and password.
/// A value that is not a URL with credentials, such as a custom id, is returned unchanged. A
/// malformed URL loses everything between `://` and the last `@` of its authority.
pub(crate) fn display_url(value: &str) -> Cow<'_, str> {
    match reqwest::Url::parse(value) {
        Ok(url) if url.username().is_empty() && url.password().is_none() => Cow::Borrowed(value),
        Ok(mut url) => {
            // Both succeed: a URL with credentials has a host, so it can drop them.
            let _ = url.set_username("");
            let _ = url.set_password(None);
            Cow::Owned(url.into())
        }
        Err(_) => {
            let Some(start) = value.find("://").map(|index| index + 3) else {
                return Cow::Borrowed(value);
            };
            let authority = &value[start..];
            let end = authority.find(['/', '?', '#']).unwrap_or(authority.len());
            match authority[..end].rfind('@') {
                Some(at) => Cow::Owned(format!("{}{}", &value[..start], &authority[at + 1..])),
                None => Cow::Borrowed(value),
            }
        }
    }
}

/// Why a fetched body is not a usable agent card. Each variant renders a fixed text, never the
/// body or a field of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CardProblem {
    /// A JSON card with the A2A 0.3 shape: Rust A2A speaks 1.0 only.
    A2A03,
    /// Anything else that is not an A2A 1.0 card, with the fixed reason shown.
    Invalid(&'static str),
}

impl CardProblem {
    fn into_error(self, shown: &str) -> Error {
        match self {
            Self::A2A03 => Error::other(format!(
                "Agent Card from {shown} is an A2A 0.3 card, and Rust A2A requires A2A 1.0: \
                 the remote agent must serve an A2A 1.0 Agent Card (with supportedInterfaces)"
            )),
            Self::Invalid(reason) => Error::other(format!(
                "Failed to parse Agent Card from {shown}: not a valid A2A 1.0 Agent Card ({reason}); \
                 Rust A2A requires A2A 1.0"
            )),
        }
    }
}

/// Reads at most [`MAX_AGENT_CARD_BYTES`] of a JSON response and parses it as an A2A 1.0 card,
/// telling an A2A 0.3 card apart from other bodies.
async fn read_card(mut response: reqwest::Response) -> std::result::Result<AgentCard, CardProblem> {
    let json_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .is_none_or(|value| value.to_str().is_ok_and(is_json_media_type));
    if !json_type {
        return Err(CardProblem::Invalid("the response is not JSON"));
    }
    const TOO_LARGE: CardProblem = CardProblem::Invalid("the response is larger than 1 MiB");
    if response
        .content_length()
        .is_some_and(|length| length > MAX_AGENT_CARD_BYTES as u64)
    {
        return Err(TOO_LARGE);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| CardProblem::Invalid("the response body could not be read"))?
    {
        if body.len() + chunk.len() > MAX_AGENT_CARD_BYTES {
            return Err(TOO_LARGE);
        }
        body.extend_from_slice(&chunk);
    }
    parse_card(&body)
}

/// Parses `body` as JSON, then as an A2A 1.0 card. A card with the A2A 0.3 shape fails as such,
/// whether or not it also parses as 1.0, since it then lists no 1.0 interface.
fn parse_card(body: &[u8]) -> std::result::Result<AgentCard, CardProblem> {
    let value: serde_json::Value =
        serde_json::from_slice(body).map_err(|_| CardProblem::Invalid("the response is not JSON"))?;
    if is_a2a_0_3_card(&value) {
        return Err(CardProblem::A2A03);
    }
    serde_json::from_slice(body).map_err(|_| CardProblem::Invalid("the JSON is not an A2A 1.0 Agent Card"))
}

/// `application/json` or a `+json` type, parameters ignored.
fn is_json_media_type(value: &str) -> bool {
    let essence = value.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
    essence == "application/json" || (essence.starts_with("application/") && essence.ends_with("+json"))
}

/// `0.3` or `0.3.<digits>`.
fn is_0_3_version(version: Option<&serde_json::Value>) -> bool {
    version.and_then(serde_json::Value::as_str).is_some_and(|version| {
        version == "0.3"
            || version
                .strip_prefix("0.3.")
                .is_some_and(|patch| !patch.is_empty() && patch.bytes().all(|byte| byte.is_ascii_digit()))
    })
}

/// Whether `card` is an A2A 0.3 agent card: `protocolVersion` 0.3 or 0.3.x, every field a 0.3
/// card requires with its 0.3 type, and no A2A 1.0 interface (`supportedInterfaces` absent, or
/// listing only 0.3 entries as an SDK's 0.3 compatibility card does). A version field alone is not
/// enough.
fn is_a2a_0_3_card(card: &serde_json::Value) -> bool {
    let Some(card) = card.as_object() else {
        return false;
    };
    let is_string = |key: &str| card.get(key).is_some_and(serde_json::Value::is_string);
    let is_strings = |key: &str| {
        card.get(key)
            .and_then(serde_json::Value::as_array)
            .is_some_and(|items| items.iter().all(serde_json::Value::is_string))
    };
    let web_url = card
        .get("url")
        .and_then(serde_json::Value::as_str)
        .and_then(|url| reqwest::Url::parse(url).ok())
        .is_some_and(|url| matches!(url.scheme(), "http" | "https"));
    let only_0_3_interfaces = card.get("supportedInterfaces").is_none_or(|interfaces| {
        interfaces.as_array().is_some_and(|interfaces| {
            interfaces
                .iter()
                .all(|interface| is_0_3_version(interface.get("protocolVersion")))
        })
    });
    let additional_interfaces = card.get("additionalInterfaces").is_none_or(|interfaces| {
        interfaces.as_array().is_some_and(|interfaces| {
            interfaces.iter().all(|interface| {
                interface.get("url").is_some_and(serde_json::Value::is_string)
                    && interface.get("transport").is_some_and(serde_json::Value::is_string)
            })
        })
    });
    is_0_3_version(card.get("protocolVersion"))
        && web_url
        && is_string("name")
        && is_string("description")
        && is_string("version")
        && card.get("capabilities").is_some_and(serde_json::Value::is_object)
        && is_strings("defaultInputModes")
        && is_strings("defaultOutputModes")
        && card.get("skills").is_some_and(serde_json::Value::is_array)
        && card.get("preferredTransport").is_none_or(serde_json::Value::is_string)
        && additional_interfaces
        && only_0_3_interfaces
}

/// `error` with its sources, which reqwest leaves out of its message.
fn error_chain(error: &dyn std::error::Error) -> String {
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        text = format!("{text}: {cause}");
        source = cause.source();
    }
    text
}

/// `error` without the raw body of an HTTP error response that is not an A2A error, which a2a-rs
/// reports as `HTTP <status>: <body>`: a proxy's or gateway's page is not for the model.
fn without_response_body(mut error: super::A2AError) -> super::A2AError {
    if error.code != ::a2a::error_code::INTERNAL_ERROR {
        return error;
    }
    let status = error
        .message
        .strip_prefix("HTTP ")
        .and_then(|rest| rest.split_once(": "))
        .map(|(status, _body)| status)
        .filter(|status| {
            status
                .split(' ')
                .next()
                .is_some_and(|code| code.len() == 3 && code.parse::<u16>().is_ok())
        });
    if let Some(status) = status {
        error.message = format!("HTTP {status} (response body withheld)");
    }
    error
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
