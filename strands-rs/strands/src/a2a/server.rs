//! [`A2AServer`]: the agent card and a transport-agnostic A2A JSON-RPC handler serving a Strands
//! agent.
//!
//! Every JSON-RPC method arrives on the card's `url`: route `POST` there to
//! [`A2AServer::handle_json_rpc`] and `GET` [`AGENT_CARD_PATH`] to [`A2AServer::agent_card`]. The
//! handler answers `message/stream` and `tasks/resubscribe` with a stream to send as server-sent
//! events ([`format_sse_event`]) and every other method with one JSON body.

use std::collections::HashSet;
use std::fmt;
use std::sync::{Arc, Mutex, PoisonError};

use futures::future::FusedFuture;
use futures::{FutureExt, StreamExt};

use super::error::A2AError;
use super::executor::{A2AExecutor, A2AExecutorOptions, AgentFactory, ExecutionEventBus, RequestContext};
use super::log_experimental_warning;
use super::task_store::{InMemoryTaskStore, TaskStore};
use super::types::{
    A2AEventData, AgentCapabilities, AgentCard, AgentSkill, Message, Part, Role, Task, TaskArtifactUpdateEvent,
    TaskState, TaskStatus, TaskStatusUpdateEvent,
};
use crate::agent::Agent;
use crate::clock::iso_timestamp;
use crate::error::{Error, Result};
use crate::models::BoxStream;
use crate::types::JsonValue;

/// Where the agent card is served (`AGENT_CARD_PATH`).
pub const AGENT_CARD_PATH: &str = "/.well-known/agent-card.json";

/// The `protocolVersion` the card advertises, as strands-ts publishes it.
pub const PROTOCOL_VERSION: &str = "0.2.0";

/// The `Content-Type` of a streamed response.
pub const SSE_CONTENT_TYPE: &str = "text/event-stream";

/// The context id the factory is called with once at construction, to describe the agent.
const AGENT_CARD_CONTEXT_ID: &str = "__agent_card__";

/// Configuration of an [`A2AServer`] (`A2AServerConfig`). Set exactly one of `agent` and
/// `agent_factory`.
#[derive(Default, bon::Builder)]
pub struct A2AServerConfig {
    /// The agent to serve, shared by every context. Deprecated: prefer `agent_factory`.
    pub agent: Option<Agent>,
    /// Builds a dedicated agent per A2A `contextId`. It is also called once at construction with
    /// a placeholder context id to read the card's description, so it should not allocate
    /// expensive resources unconditionally.
    #[builder(setters(name = agent_factory_arc))]
    pub agent_factory: Option<AgentFactory>,
    /// Maximum per-context agents to keep; the least recently used is evicted beyond it.
    pub max_contexts: Option<usize>,
    /// The agent's name on the card.
    #[builder(into)]
    pub name: String,
    /// The card's description. Defaults to the agent's description, then empty.
    #[builder(into)]
    pub description: Option<String>,
    /// The public URL that takes JSON-RPC requests, written to the card. Defaults to empty: set
    /// it to the address the server listens on.
    #[builder(into)]
    pub http_url: Option<String>,
    /// The card's version. Defaults to `0.0.1`.
    #[builder(into)]
    pub version: Option<String>,
    /// Skills to advertise.
    pub skills: Option<Vec<AgentSkill>>,
    /// Where tasks are kept. Defaults to an [`InMemoryTaskStore`].
    pub task_store: Option<Arc<dyn TaskStore>>,
}

impl<S: a2_a_server_config_builder::State> A2AServerConfigBuilder<S> {
    /// Sets the agent factory.
    pub fn agent_factory(
        self,
        factory: impl Fn(&str) -> Result<Agent> + Send + Sync + 'static,
    ) -> A2AServerConfigBuilder<a2_a_server_config_builder::SetAgentFactory<S>>
    where
        S::AgentFactory: a2_a_server_config_builder::IsUnset,
    {
        self.agent_factory_arc(Arc::new(factory))
    }
}

impl fmt::Debug for A2AServerConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("A2AServerConfig")
            .field("agent", &self.agent.as_ref().map(Agent::name))
            .field("agent_factory", &self.agent_factory.is_some())
            .field("name", &self.name)
            .field("http_url", &self.http_url)
            .finish_non_exhaustive()
    }
}

/// What [`A2AServer::handle_json_rpc`] answers.
#[non_exhaustive]
pub enum JsonRpcResponse {
    /// One JSON-RPC response, sent as `application/json`.
    Json(JsonValue),
    /// JSON-RPC responses sent as server-sent events ([`format_sse_event`]), all with the
    /// request's id. A failure is the last one, with an `error` member.
    Stream(BoxStream<'static, JsonValue>),
}

impl fmt::Debug for JsonRpcResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Json(value) => f.debug_tuple("Json").field(value).finish(),
            Self::Stream(_) => f.write_str("Stream(..)"),
        }
    }
}

/// One server-sent event frame for a streamed JSON-RPC response: `data: <json>\n\n`, preceded by
/// `event: error` for an error response.
#[must_use]
pub fn format_sse_event(response: &JsonValue) -> String {
    let prefix = if response.get("error").is_some() {
        "event: error\n"
    } else {
        ""
    };
    format!("{prefix}data: {response}\n\n")
}

/// Serves a Strands agent over A2A (`A2AServer`): its agent card and a JSON-RPC handler for
/// `message/send`, `message/stream`, `tasks/get`, `tasks/cancel` and `tasks/resubscribe`.
///
/// The handler is transport-agnostic: plug it into any HTTP server. Clones share the executor,
/// the task store and the card.
///
/// ```
/// use strands::Agent;
/// use strands::a2a::{A2AServer, A2AServerConfig, JsonRpcResponse};
/// use strands::testing::MockModel;
///
/// # tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
/// let server = A2AServer::new(
///     A2AServerConfig::builder()
///         .name("Greeter")
///         .http_url("http://127.0.0.1:9000/")
///         .agent_factory(|_context_id| {
///             Agent::builder().model(MockModel::from_turns(["Hello!"])).printer(false).build()
///         })
///         .build(),
/// )?;
/// assert_eq!(server.agent_card().url, "http://127.0.0.1:9000/");
///
/// let body = br#"{"jsonrpc":"2.0","id":1,"method":"message/send","params":{"message":{"kind":"message","messageId":"m-1","role":"user","parts":[{"kind":"text","text":"Hi"}]}}}"#;
/// let JsonRpcResponse::Json(response) = server.handle_json_rpc(body).await else { unreachable!() };
/// assert_eq!(response["result"]["status"]["state"], "completed");
/// # Ok::<(), strands::Error>(())
/// # }).unwrap();
/// ```
#[derive(Clone)]
pub struct A2AServer {
    inner: Arc<Inner>,
}

struct Inner {
    card: AgentCard,
    executor: A2AExecutor,
    task_store: Arc<dyn TaskStore>,
    running: Mutex<HashSet<String>>,
}

impl A2AServer {
    /// Creates a server and its agent card.
    ///
    /// # Errors
    ///
    /// Not exactly one of `agent` and `agent_factory` is set, the factory fails for the card, or
    /// the executor rejects the options ([`A2AExecutor::new`]).
    pub fn new(config: A2AServerConfig) -> Result<Self> {
        if config.agent.is_some() == config.agent_factory.is_some() {
            return Err(Error::other("Provide exactly one of 'agent' or 'agentFactory'."));
        }
        log_experimental_warning();
        let agent_description = match (&config.agent, &config.agent_factory) {
            (Some(agent), _) => agent.description().map(str::to_owned),
            (None, Some(factory)) => factory(AGENT_CARD_CONTEXT_ID)?.description().map(str::to_owned),
            (None, None) => None,
        };
        let card = AgentCard {
            name: config.name,
            description: config.description.or(agent_description).unwrap_or_default(),
            version: config.version.unwrap_or_else(|| "0.0.1".to_owned()),
            protocol_version: PROTOCOL_VERSION.to_owned(),
            url: config.http_url.unwrap_or_default(),
            default_input_modes: vec!["text/plain".to_owned()],
            default_output_modes: vec!["text/plain".to_owned()],
            skills: config.skills.unwrap_or_default(),
            capabilities: AgentCapabilities {
                streaming: Some(true),
                ..AgentCapabilities::default()
            },
            ..AgentCard::default()
        };
        let executor = A2AExecutor::new(A2AExecutorOptions {
            agent: config.agent,
            agent_factory: config.agent_factory,
            max_contexts: config.max_contexts,
        })?;
        let task_store = config.task_store.unwrap_or_else(|| Arc::new(InMemoryTaskStore::new()));
        Ok(Self {
            inner: Arc::new(Inner {
                card,
                executor,
                task_store,
                running: Mutex::default(),
            }),
        })
    }

    /// The agent card, to serve as JSON at [`AGENT_CARD_PATH`].
    #[must_use]
    pub fn agent_card(&self) -> &AgentCard {
        &self.inner.card
    }

    /// Handles a JSON-RPC request body: one response, or a stream for `message/stream` and
    /// `tasks/resubscribe`. Failures are JSON-RPC error responses, never `Err`.
    pub async fn handle_json_rpc(&self, body: &[u8]) -> JsonRpcResponse {
        let request: JsonValue = match serde_json::from_slice(body) {
            Ok(request) => request,
            Err(error) => {
                return JsonRpcResponse::Json(error_response(
                    &JsonValue::Null,
                    &A2AError::parse_error(error.to_string()),
                ));
            }
        };
        let id = request.get("id").cloned().unwrap_or(JsonValue::Null);
        if !is_request_valid(&request) {
            return JsonRpcResponse::Json(error_response(
                &id,
                &A2AError::invalid_request("Invalid JSON-RPC Request."),
            ));
        }
        let method = request.get("method").and_then(JsonValue::as_str).unwrap_or_default();
        let params = request.get("params").cloned().unwrap_or(JsonValue::Null);
        if method != "agent/getAuthenticatedExtendedCard" && !params_are_valid(&params) {
            return JsonRpcResponse::Json(error_response(
                &id,
                &A2AError::invalid_params("Invalid method parameters."),
            ));
        }
        if matches!(method, "message/stream" | "tasks/resubscribe") {
            let events = if self.inner.card.capabilities.streaming == Some(true) {
                if method == "message/stream" {
                    self.inner.send_message_stream(&params).await
                } else {
                    self.inner.resubscribe(&params).await
                }
            } else {
                Err(A2AError::unsupported_operation(&format!("Method {method} requires streaming capability.")).into())
            };
            let responses = match events {
                Ok(events) => events,
                Err(error) => Box::pin(futures::stream::once(async { Err(error) })),
            };
            return JsonRpcResponse::Stream(Box::pin(responses.map(move |event| match event {
                Ok(event) => result_response(&id, &event),
                Err(error) => error_response(&id, &to_a2a_error(&error)),
            })));
        }
        let result = match method {
            "message/send" => self.inner.send_message(&params).await.map(|event| to_json(&event)),
            "tasks/get" => self.inner.get_task(&params).await.map(|task| to_json(&task)),
            "tasks/cancel" => self.inner.cancel_task(&params).await.map(|task| to_json(&task)),
            "tasks/pushNotificationConfig/set"
            | "tasks/pushNotificationConfig/get"
            | "tasks/pushNotificationConfig/delete"
            | "tasks/pushNotificationConfig/list" => Err(A2AError::push_notification_not_supported().into()),
            "agent/getAuthenticatedExtendedCard" => {
                Err(A2AError::unsupported_operation("Agent does not support authenticated extended card.").into())
            }
            other => Err(A2AError::method_not_found(other).into()),
        };
        JsonRpcResponse::Json(match result {
            Ok(result) => serde_json::json!({"jsonrpc": "2.0", "id": id, "result": result}),
            Err(error) => error_response(&id, &to_a2a_error(&error)),
        })
    }
}

impl fmt::Debug for A2AServer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("A2AServer")
            .field("card", &self.inner.card)
            .field("executor", &self.inner.executor)
            .finish_non_exhaustive()
    }
}

/// How a failed execution is reported.
#[derive(Clone, Copy)]
enum Failure {
    /// A failed task, then a final failed status.
    Send,
    /// A final failed status.
    Stream,
}

impl Inner {
    async fn send_message(self: &Arc<Self>, params: &JsonValue) -> Result<A2AEventData> {
        let incoming = incoming_message(params, "message.messageId is required.")?;
        let mut results = ResultManager::new(self.task_store.clone(), incoming.clone());
        let context = self.create_request_context(&incoming).await?;
        let mut events = self.run(context, Failure::Send);
        while let Some(event) = events.next().await {
            results.process(&event).await?;
        }
        results.final_result().ok_or_else(|| {
            A2AError::internal_error("Agent execution finished without a result, and no task context found.").into()
        })
    }

    async fn send_message_stream(
        self: &Arc<Self>,
        params: &JsonValue,
    ) -> Result<BoxStream<'static, Result<A2AEventData>>> {
        let incoming = incoming_message(params, "message.messageId is required for streaming.")?;
        let mut results = ResultManager::new(self.task_store.clone(), incoming.clone());
        let context = self.create_request_context(&incoming).await?;
        let mut events = self.run(context, Failure::Stream);
        Ok(Box::pin(async_stream::stream! {
            while let Some(event) = events.next().await {
                if let Err(error) = results.process(&event).await {
                    yield Err(error);
                    return;
                }
                yield Ok(event);
            }
        }))
    }

    async fn resubscribe(&self, params: &JsonValue) -> Result<BoxStream<'static, Result<A2AEventData>>> {
        let task = self.load_task(params).await?;
        // Live tasks are not shared across requests, so a resubscription sees the stored task.
        Ok(Box::pin(futures::stream::once(async { Ok(A2AEventData::Task(task)) })))
    }

    async fn get_task(&self, params: &JsonValue) -> Result<Task> {
        let mut task = self.load_task(params).await?;
        let history_length = params.get("historyLength").and_then(JsonValue::as_i64);
        let history = task.history.take().unwrap_or_default();
        task.history = Some(match history_length {
            Some(0) => history,
            Some(length) if length > 0 => {
                let keep = usize::try_from(length).unwrap_or(usize::MAX);
                history[history.len().saturating_sub(keep)..].to_vec()
            }
            _ => Vec::new(),
        });
        Ok(task)
    }

    async fn cancel_task(&self, params: &JsonValue) -> Result<Task> {
        let mut task = self.load_task(params).await?;
        if task.status.state.is_terminal() {
            return Err(A2AError::task_not_cancelable(&task.id).into());
        }
        let running = lock(&self.running).contains(&task.id);
        if running {
            let (sender, _receiver) = futures::channel::mpsc::unbounded::<A2AEventData>();
            self.executor.cancel_task(&task.id, &sender).await?;
        } else {
            let message = Message::new(
                uuid::Uuid::new_v4().to_string(),
                Role::Agent,
                vec![Part::text("Task cancellation requested by user.")],
            )
            .with_task_id(&task.id)
            .with_context_id(&task.context_id);
            task.status = TaskStatus::new(TaskState::Canceled)
                .with_message(message.clone())
                .with_timestamp(iso_timestamp());
            task.history.get_or_insert_with(Vec::new).push(message);
            self.task_store.save(&task).await?;
        }
        let latest = self
            .task_store
            .load(&task.id)
            .await?
            .ok_or_else(|| A2AError::internal_error(format!("Task {} not found after cancellation.", task.id)))?;
        if latest.status.state != TaskState::Canceled {
            return Err(A2AError::task_not_cancelable(&task.id).into());
        }
        Ok(latest)
    }

    async fn load_task(&self, params: &JsonValue) -> Result<Task> {
        let Some(task_id) = params.get("id").and_then(JsonValue::as_str) else {
            return Err(A2AError::invalid_params("Task id is required.").into());
        };
        self.task_store
            .load(task_id)
            .await?
            .ok_or_else(|| A2AError::task_not_found(task_id).into())
    }

    async fn create_request_context(&self, incoming: &Message) -> Result<RequestContext> {
        let mut task = None;
        if let Some(task_id) = &incoming.task_id {
            let mut existing = self
                .task_store
                .load(task_id)
                .await?
                .ok_or_else(|| A2AError::task_not_found(task_id))?;
            if existing.status.state.is_terminal() {
                return Err(A2AError::invalid_request(format!(
                    "Task {} is in a terminal state ({}) and cannot be modified.",
                    existing.id,
                    existing.status.state.as_str()
                ))
                .into());
            }
            existing.history.get_or_insert_with(Vec::new).push(incoming.clone());
            self.task_store.save(&existing).await?;
            task = Some(existing);
        }
        let mut reference_tasks = None;
        if let Some(ids) = incoming.reference_task_ids.as_ref().filter(|ids| !ids.is_empty()) {
            let mut found = Vec::new();
            for id in ids {
                match self.task_store.load(id).await? {
                    Some(reference) => found.push(reference),
                    None => tracing::warn!("task_id=<{id}> | reference task not found"),
                }
            }
            reference_tasks = Some(found);
        }
        let task_id = incoming
            .task_id
            .clone()
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let context_id = incoming
            .context_id
            .clone()
            .or_else(|| task.as_ref().map(|task| task.context_id.clone()))
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let user_message = incoming.clone().with_context_id(&context_id).with_task_id(&task_id);
        let mut context = RequestContext::new(task_id, context_id, user_message);
        context.task = task;
        context.reference_tasks = reference_tasks;
        Ok(context)
    }

    /// Runs the executor and streams what it publishes, up to a message or a final status
    /// update. The execution is driven by the stream and runs to its end before the stream ends.
    fn run(self: &Arc<Self>, context: RequestContext, failure: Failure) -> BoxStream<'static, A2AEventData> {
        let inner = Arc::clone(self);
        Box::pin(async_stream::stream! {
            let (sender, mut receiver) = futures::channel::mpsc::unbounded::<A2AEventData>();
            let execution = {
                let inner = Arc::clone(&inner);
                let context = context.clone();
                async move {
                    let _running = Running::start(&inner, &context.task_id);
                    if let Err(error) = inner.executor.execute(&context, &sender).await {
                        tracing::error!("task_id=<{}>, error=<{error}> | agent execution failed", context.task_id);
                        publish_failure(&sender, &context, &error, failure);
                    }
                }
            }
            .fuse();
            futures::pin_mut!(execution);
            loop {
                let next = futures::select! {
                    event = receiver.next() => Some(event),
                    () = execution => None,
                };
                let Some(event) = next else { continue };
                let Some(event) = event else { break };
                let last = is_final(&event);
                yield event;
                if last {
                    break;
                }
            }
            if !execution.is_terminated() {
                execution.await;
            }
        })
    }
}

/// Marks a task as running while its execution is alive.
struct Running<'a> {
    inner: &'a Inner,
    task_id: String,
}

impl<'a> Running<'a> {
    fn start(inner: &'a Inner, task_id: &str) -> Self {
        lock(&inner.running).insert(task_id.to_owned());
        Self {
            inner,
            task_id: task_id.to_owned(),
        }
    }
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        lock(&self.inner.running).remove(&self.task_id);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn is_final(event: &A2AEventData) -> bool {
    match event {
        A2AEventData::Message(_) => true,
        A2AEventData::StatusUpdate(update) => update.r#final,
        _ => false,
    }
}

fn publish_failure(bus: &dyn ExecutionEventBus, context: &RequestContext, error: &Error, failure: Failure) {
    let message = Message::new(
        uuid::Uuid::new_v4().to_string(),
        Role::Agent,
        vec![Part::text(format!("Agent execution error: {error}"))],
    )
    .with_task_id(&context.task_id)
    .with_context_id(&context.context_id);
    let status = TaskStatus::new(TaskState::Failed)
        .with_message(message)
        .with_timestamp(iso_timestamp());
    if let Failure::Send = failure {
        let mut history = context
            .task
            .as_ref()
            .and_then(|task| task.history.clone())
            .unwrap_or_default();
        if !history
            .iter()
            .any(|message| message.message_id == context.user_message.message_id)
        {
            history.push(context.user_message.clone());
        }
        bus.publish(
            Task::new(&context.task_id, &context.context_id, status.clone())
                .with_history(history)
                .into(),
        );
    }
    bus.publish(TaskStatusUpdateEvent::new(&context.task_id, &context.context_id, status, true).into());
}

/// The `message` param, with a message id.
fn incoming_message(params: &JsonValue, missing_id: &str) -> Result<Message> {
    let Some(message) = params.get("message") else {
        return Err(A2AError::invalid_params("message is required.").into());
    };
    let message: Message = serde_json::from_value(message.clone())
        .map_err(|error| A2AError::invalid_params(format!("Invalid message: {error}")))?;
    if message.message_id.is_empty() {
        return Err(A2AError::invalid_params(missing_id).into());
    }
    Ok(message)
}

fn is_request_valid(request: &JsonValue) -> bool {
    if request.get("jsonrpc").and_then(JsonValue::as_str) != Some("2.0") {
        return false;
    }
    if let Some(id) = request.get("id") {
        let valid = id.is_string() || id.is_null() || id.is_i64() || id.is_u64();
        if !valid {
            return false;
        }
    }
    request
        .get("method")
        .and_then(JsonValue::as_str)
        .is_some_and(|method| !method.is_empty())
}

fn params_are_valid(params: &JsonValue) -> bool {
    params
        .as_object()
        .is_some_and(|params| params.keys().all(|key| !key.is_empty()))
}

fn to_json(value: &impl serde::Serialize) -> JsonValue {
    serde_json::to_value(value).unwrap_or(JsonValue::Null)
}

fn to_a2a_error(error: &Error) -> A2AError {
    match error {
        Error::A2A(error) => error.clone(),
        other => A2AError::internal_error(other.to_string()),
    }
}

fn result_response(id: &JsonValue, event: &A2AEventData) -> JsonValue {
    serde_json::json!({"jsonrpc": "2.0", "id": id, "result": event})
}

fn error_response(id: &JsonValue, error: &A2AError) -> JsonValue {
    serde_json::json!({"jsonrpc": "2.0", "id": id, "error": error.to_json_rpc_error()})
}

/// Folds the published events into the stored task (`ResultManager` of `@a2a-js/sdk`).
struct ResultManager {
    task_store: Arc<dyn TaskStore>,
    latest_user_message: Message,
    current_task: Option<Task>,
    final_message: Option<Message>,
}

impl ResultManager {
    fn new(task_store: Arc<dyn TaskStore>, latest_user_message: Message) -> Self {
        Self {
            task_store,
            latest_user_message,
            current_task: None,
            final_message: None,
        }
    }

    async fn process(&mut self, event: &A2AEventData) -> Result<()> {
        match event {
            A2AEventData::Message(message) => {
                self.final_message = Some(message.clone());
                return Ok(());
            }
            A2AEventData::Task(task) => {
                let mut task = task.clone();
                let history = task.history.get_or_insert_with(Vec::new);
                if !history
                    .iter()
                    .any(|message| message.message_id == self.latest_user_message.message_id)
                {
                    history.insert(0, self.latest_user_message.clone());
                }
                self.current_task = Some(task);
            }
            A2AEventData::StatusUpdate(update) => {
                if !self.select_task(&update.task_id).await? {
                    tracing::warn!("task_id=<{}> | status update for unknown task", update.task_id);
                    return Ok(());
                }
                if let Some(task) = &mut self.current_task {
                    task.status = update.status.clone();
                    if let Some(message) = &update.status.message {
                        let history = task.history.get_or_insert_with(Vec::new);
                        if !history.iter().any(|known| known.message_id == message.message_id) {
                            history.push(message.clone());
                        }
                    }
                }
            }
            A2AEventData::ArtifactUpdate(update) => {
                if !self.select_task(&update.task_id).await? {
                    tracing::warn!("task_id=<{}> | artifact update for unknown task", update.task_id);
                    return Ok(());
                }
                if let Some(task) = &mut self.current_task {
                    apply_artifact(task, update);
                }
            }
        }
        if let Some(task) = &self.current_task {
            self.task_store.save(task).await?;
        }
        Ok(())
    }

    /// Whether the current task is `task_id`, loading it from the store when there is none yet.
    async fn select_task(&mut self, task_id: &str) -> Result<bool> {
        if let Some(task) = &self.current_task {
            return Ok(task.id == task_id);
        }
        self.current_task = self.task_store.load(task_id).await?;
        Ok(self.current_task.is_some())
    }

    fn final_result(self) -> Option<A2AEventData> {
        self.final_message
            .map(A2AEventData::Message)
            .or_else(|| self.current_task.map(A2AEventData::Task))
    }
}

fn apply_artifact(task: &mut Task, update: &TaskArtifactUpdateEvent) {
    let artifacts = task.artifacts.get_or_insert_with(Vec::new);
    let incoming = &update.artifact;
    let Some(existing) = artifacts
        .iter_mut()
        .find(|artifact| artifact.artifact_id == incoming.artifact_id)
    else {
        artifacts.push(incoming.clone());
        return;
    };
    if update.append != Some(true) {
        *existing = incoming.clone();
        return;
    }
    existing.parts.extend(incoming.parts.iter().cloned());
    if incoming.description.is_some() {
        existing.description.clone_from(&incoming.description);
    }
    if incoming.name.is_some() {
        existing.name.clone_from(&incoming.name);
    }
    if let Some(metadata) = &incoming.metadata {
        existing
            .metadata
            .get_or_insert_with(Default::default)
            .extend(metadata.clone());
    }
}

/// Ports `strands-ts/src/a2a/__tests__/server.test.ts`, and covers the JSON-RPC handling the
/// `@a2a-js/sdk` request handler provides in TS.
#[cfg(test)]
mod tests;
