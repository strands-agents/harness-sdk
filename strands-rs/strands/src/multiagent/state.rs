//! Execution state and results shared by the multi-agent orchestrators: [`Status`],
//! [`NodeResult`], [`NodeState`], [`MultiAgentState`] and [`MultiAgentResult`].
//!
//! Each serializes to the JSON the TypeScript SDK persists in multi-agent snapshots and sessions,
//! key for key.

use std::fmt;
use std::sync::Arc;

use indexmap::IndexMap;
use serde::de::Error as _;
use serde::ser::SerializeMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use super::multiagent::MultiAgentInput;
use crate::agent::InvocationContext;
use crate::error::Error;
use crate::interrupt::Interrupt;
use crate::models::streaming::Usage;
use crate::state_store::StateStore;
use crate::types::json::present;
use crate::types::{ContentBlock, JsonValue, Snapshot};

/// The current time in milliseconds since the Unix epoch (`Date.now()`).
pub(crate) fn now_millis() -> u64 {
    u64::try_from(jiff::Timestamp::now().as_millisecond()).unwrap_or(0)
}

/// The execution status of an orchestration or one of its nodes (`Status`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[non_exhaustive]
pub enum Status {
    /// Not started yet (`PENDING`).
    #[default]
    Pending,
    /// Running (`EXECUTING`).
    Executing,
    /// Finished successfully (`COMPLETED`).
    Completed,
    /// Failed with an error (`FAILED`).
    Failed,
    /// Cancelled before or while it ran (`CANCELLED`).
    Cancelled,
    /// Paused for interrupt responses; it can be resumed (`INTERRUPTED`).
    Interrupted,
}

impl Status {
    /// The wire string, such as `"COMPLETED"`.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "PENDING",
            Self::Executing => "EXECUTING",
            Self::Completed => "COMPLETED",
            Self::Failed => "FAILED",
            Self::Cancelled => "CANCELLED",
            Self::Interrupted => "INTERRUPTED",
        }
    }
}

impl fmt::Display for Status {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Serializes an error as its message, as the TypeScript SDK does (`serializeError`), and reads a
/// saved message back as [`Error::Other`].
mod error_message {
    use super::*;

    #[expect(
        clippy::ref_option,
        reason = "serde's `serialize_with` passes the field by reference"
    )]
    pub(super) fn serialize<S: Serializer>(error: &Option<Arc<Error>>, serializer: S) -> Result<S::Ok, S::Error> {
        match error {
            Some(error) => serializer.serialize_str(&error.to_string()),
            None => serializer.serialize_none(),
        }
    }

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Arc<Error>>, D::Error> {
        let value = JsonValue::deserialize(deserializer)?;
        let message = match value {
            JsonValue::String(message) => message,
            JsonValue::Object(map) => match map.get("message") {
                Some(JsonValue::String(message)) => message.clone(),
                _ => JsonValue::Object(map).to_string(),
            },
            other => other.to_string(),
        };
        Ok(Some(Arc::new(Error::other(message))))
    }
}

/// The result of one node execution (`NodeResult`).
///
/// Serializes to `{"type":"nodeResult","nodeId",..,"status","duration","content",..}`, with
/// `error` (its message), `structuredOutput`, `usage` and `interrupts` only when present.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename = "nodeResult", rename_all = "camelCase")]
#[non_exhaustive]
pub struct NodeResult {
    /// The node's id.
    pub node_id: String,
    /// How the node ended: completed, failed, cancelled or interrupted.
    pub status: Status,
    /// Execution time in milliseconds.
    pub duration: u64,
    /// The content the node produced.
    #[serde(default)]
    pub content: Vec<ContentBlock>,
    /// The error the node failed with.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "error_message::serialize",
        deserialize_with = "error_message::deserialize"
    )]
    pub error: Option<Arc<Error>>,
    /// The validated structured output, when the node produced one. A saved `null` stays
    /// `Some(JsonValue::Null)`.
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub structured_output: Option<JsonValue>,
    /// Token usage of the node execution.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<Usage>,
    /// The interrupts the node raised; not empty exactly when the status is
    /// [`Interrupted`](Status::Interrupted).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub interrupts: Vec<Interrupt>,
}

impl NodeResult {
    /// Creates a result with no content, error, structured output, usage or interrupts.
    pub fn new(node_id: impl Into<String>, status: Status, duration: u64) -> Self {
        Self {
            node_id: node_id.into(),
            status,
            duration,
            content: Vec::new(),
            error: None,
            structured_output: None,
            usage: None,
            interrupts: Vec::new(),
        }
    }

    /// Sets the content.
    #[must_use]
    pub fn with_content(mut self, content: Vec<ContentBlock>) -> Self {
        self.content = content;
        self
    }

    /// Sets the error.
    #[must_use]
    pub fn with_error(mut self, error: impl Into<Error>) -> Self {
        self.error = Some(Arc::new(error.into()));
        self
    }

    /// Sets the structured output.
    #[must_use]
    pub fn with_structured_output(mut self, structured_output: JsonValue) -> Self {
        self.structured_output = Some(structured_output);
        self
    }

    /// Sets the usage.
    #[must_use]
    pub fn with_usage(mut self, usage: Usage) -> Self {
        self.usage = Some(usage);
        self
    }

    /// Sets the interrupts.
    #[must_use]
    pub fn with_interrupts(mut self, interrupts: Vec<Interrupt>) -> Self {
        self.interrupts = interrupts;
        self
    }
}

/// What a node's [`handle`](super::Node::handle) returns (`NodeResultUpdate`): the fields it
/// controls, merged with the orchestrator's (node id, duration) into the [`NodeResult`].
///
/// The status defaults to [`Interrupted`](Status::Interrupted) when there are interrupts, else
/// [`Completed`](Status::Completed).
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct NodeResultUpdate {
    /// The status, overriding the default.
    pub status: Option<Status>,
    /// The content the node produced.
    pub content: Vec<ContentBlock>,
    /// The error the node failed with.
    pub error: Option<Arc<Error>>,
    /// The validated structured output.
    pub structured_output: Option<JsonValue>,
    /// Token usage of the node execution.
    pub usage: Option<Usage>,
    /// The interrupts the node raised.
    pub interrupts: Vec<Interrupt>,
    /// A snapshot of the node's runnable taken when it interrupted, loaded back into it on resume
    /// (stored as [`NodeState::interrupted_snapshot`]).
    pub interrupted_snapshot: Option<Snapshot>,
}

impl NodeResultUpdate {
    /// An update with this content and nothing else.
    pub fn content(content: Vec<ContentBlock>) -> Self {
        Self {
            content,
            ..Self::default()
        }
    }
}

/// The execution state of one node in an orchestration (`NodeState`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct NodeState {
    /// The node's status.
    pub status: Status,
    /// Whether an execution path ended at this node.
    pub terminus: bool,
    /// When the node last started, in milliseconds since the Unix epoch.
    pub start_time: u64,
    /// The node's results, one per execution.
    pub results: Vec<NodeResult>,
    /// The interrupts of the node's last run that still await a response.
    #[serde(default)]
    pub interrupts: Vec<Interrupt>,
    /// A snapshot of the node's runnable, taken when it interrupted and loaded back on resume.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interrupted_snapshot: Option<Snapshot>,
}

impl Default for NodeState {
    fn default() -> Self {
        Self::new()
    }
}

impl NodeState {
    /// A pending node state starting now.
    pub fn new() -> Self {
        Self {
            status: Status::Pending,
            terminus: false,
            start_time: now_millis(),
            results: Vec::new(),
            interrupts: Vec::new(),
            interrupted_snapshot: None,
        }
    }

    /// The content of the most recent result, empty when there is none.
    #[must_use]
    pub fn content(&self) -> &[ContentBlock] {
        self.results
            .last()
            .map(|result| result.content.as_slice())
            .unwrap_or_default()
    }
}

/// The aggregate result of an orchestration (`MultiAgentResult`).
///
/// Serializes to `{"type":"multiAgentResult","status","results","content","duration","usage",..}`,
/// with `error` (its message) and `interrupts` only when present; the invocation context stays out.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct MultiAgentResult {
    /// The aggregate status.
    pub status: Status,
    /// Every node result, in completion order.
    pub results: Vec<NodeResult>,
    /// The content of the nodes where an execution path ended, in completion order.
    pub content: Vec<ContentBlock>,
    /// Execution time in milliseconds.
    pub duration: u64,
    /// The error the orchestration failed with.
    pub error: Option<Arc<Error>>,
    /// Token usage summed over the node results.
    pub usage: Usage,
    /// The request this run took part in.
    pub invocation_context: Option<InvocationContext>,
    /// The interrupts of every node result.
    pub interrupts: Vec<Interrupt>,
}

impl MultiAgentResult {
    /// Creates a result, deriving the status from the node results (failed, then interrupted, then
    /// cancelled, else completed), summing their usage and collecting their interrupts.
    pub fn new(results: Vec<NodeResult>, content: Vec<ContentBlock>, duration: u64) -> Self {
        let status = resolve_status(&results);
        let mut usage = Usage::default();
        for node_usage in results.iter().filter_map(|result| result.usage.as_ref()) {
            usage.accumulate(node_usage);
        }
        let interrupts = results
            .iter()
            .flat_map(|result| result.interrupts.iter().cloned())
            .collect();
        Self {
            status,
            results,
            content,
            duration,
            error: None,
            usage,
            invocation_context: None,
            interrupts,
        }
    }

    /// Overrides the derived status.
    #[must_use]
    pub fn with_status(mut self, status: Status) -> Self {
        self.status = status;
        self
    }

    /// Sets the error.
    #[must_use]
    pub fn with_error(mut self, error: impl Into<Error>) -> Self {
        self.error = Some(Arc::new(error.into()));
        self
    }

    /// Replaces the interrupts collected from the node results.
    #[must_use]
    pub fn with_interrupts(mut self, interrupts: Vec<Interrupt>) -> Self {
        self.interrupts = interrupts;
        self
    }

    /// Sets the invocation context.
    #[must_use]
    pub fn with_invocation_context(mut self, invocation_context: InvocationContext) -> Self {
        self.invocation_context = Some(invocation_context);
        self
    }
}

/// Failed outranks interrupted, which outranks cancelled: a parallel run cancels the siblings of an
/// interrupted node, and the resumable status should surface over those cancellations.
fn resolve_status(results: &[NodeResult]) -> Status {
    let any = |status: Status| results.iter().any(|result| result.status == status);
    if any(Status::Failed) {
        Status::Failed
    } else if any(Status::Interrupted) {
        Status::Interrupted
    } else if any(Status::Cancelled) {
        Status::Cancelled
    } else {
        Status::Completed
    }
}

#[derive(Serialize)]
#[serde(tag = "type", rename = "multiAgentResult", rename_all = "camelCase")]
struct MultiAgentResultWire<'a> {
    status: Status,
    results: &'a [NodeResult],
    content: &'a [ContentBlock],
    duration: u64,
    usage: &'a Usage,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "<[Interrupt]>::is_empty")]
    interrupts: &'a [Interrupt],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MultiAgentResultData {
    status: Status,
    results: Vec<NodeResult>,
    #[serde(default)]
    content: Vec<ContentBlock>,
    duration: u64,
    #[serde(default, deserialize_with = "error_message::deserialize")]
    error: Option<Arc<Error>>,
    #[serde(default)]
    interrupts: Option<Vec<Interrupt>>,
}

impl Serialize for MultiAgentResult {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        MultiAgentResultWire {
            status: self.status,
            results: &self.results,
            content: &self.content,
            duration: self.duration,
            usage: &self.usage,
            error: self.error.as_ref().map(ToString::to_string),
            interrupts: &self.interrupts,
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for MultiAgentResult {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let data = MultiAgentResultData::deserialize(deserializer)?;
        let mut result = Self::new(data.results, data.content, data.duration).with_status(data.status);
        result.error = data.error;
        if let Some(interrupts) = data.interrupts {
            result.interrupts = interrupts;
        }
        Ok(result)
    }
}

/// The execution state of one orchestration run (`MultiAgentState`), created fresh for each
/// invocation and carried over an interrupt.
///
/// Hooks, edge conditions and custom nodes read it; hooks may write [`app`](Self::app) and the
/// node states.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct MultiAgentState {
    start_time: u64,
    /// The number of node executions started so far.
    pub steps: u64,
    /// Every node result, in completion order.
    pub results: Vec<NodeResult>,
    /// Application key-value state shared with hooks, edge conditions and custom nodes.
    pub app: StateStore,
    nodes: IndexMap<String, NodeState>,
    pub(crate) pending_input: Option<MultiAgentInput>,
    invocation_context: Option<InvocationContext>,
}

impl Default for MultiAgentState {
    fn default() -> Self {
        Self::new(std::iter::empty::<String>())
    }
}

impl MultiAgentState {
    /// A state starting now, tracking a pending state for each node id.
    pub fn new(node_ids: impl IntoIterator<Item = impl Into<String>>) -> Self {
        Self {
            start_time: now_millis(),
            steps: 0,
            results: Vec::new(),
            app: StateStore::new(),
            nodes: node_ids.into_iter().map(|id| (id.into(), NodeState::new())).collect(),
            pending_input: None,
            invocation_context: None,
        }
    }

    /// When the run started, in milliseconds since the Unix epoch.
    #[must_use]
    pub fn start_time(&self) -> u64 {
        self.start_time
    }

    /// The state of the node `id`.
    #[must_use]
    pub fn node(&self, id: &str) -> Option<&NodeState> {
        self.nodes.get(id)
    }

    /// The state of the node `id`, to change it.
    pub fn node_mut(&mut self, id: &str) -> Option<&mut NodeState> {
        self.nodes.get_mut(id)
    }

    /// Every tracked node state, in node order.
    pub fn nodes(&self) -> impl Iterator<Item = (&str, &NodeState)> {
        self.nodes.iter().map(|(id, state)| (id.as_str(), state))
    }

    /// The request the current run belongs to; `None` before a run starts. Not serialized.
    #[must_use]
    pub fn invocation_context(&self) -> Option<&InvocationContext> {
        self.invocation_context.as_ref()
    }

    pub(crate) fn bind_invocation_context(&mut self, invocation_context: InvocationContext) {
        self.invocation_context = Some(invocation_context);
    }

    /// The state of the node `id`, tracking a new pending one when there is none.
    pub(crate) fn node_entry(&mut self, id: &str) -> &mut NodeState {
        self.nodes.entry(id.to_owned()).or_default()
    }

    pub(crate) fn nodes_mut(&mut self) -> impl Iterator<Item = (&str, &mut NodeState)> {
        self.nodes.iter_mut().map(|(id, state)| (id.as_str(), state))
    }

    /// Loads serialized state into this state, replacing every field that is serialized.
    ///
    /// # Errors
    ///
    /// Data that is not a serialized `MultiAgentState`.
    pub(crate) fn load_json(&mut self, json: JsonValue) -> crate::Result<()> {
        let data: MultiAgentStateData = serde_json::from_value(json)?;
        self.start_time = data.start_time;
        self.steps = data.steps;
        self.results = data.results;
        self.app.load_json(data.app);
        self.nodes = data.nodes.unwrap_or_default();
        self.pending_input = data.pending_input.and_then(pending_input_from_json);
        Ok(())
    }
}

/// The saved `_pendingInput`: a string or content blocks. Anything else is dropped.
fn pending_input_from_json(value: JsonValue) -> Option<MultiAgentInput> {
    match value {
        JsonValue::String(text) => Some(MultiAgentInput::Text(text)),
        JsonValue::Array(_) => match serde_json::from_value(value) {
            Ok(blocks) => Some(MultiAgentInput::ContentBlocks(blocks)),
            Err(error) => {
                tracing::warn!("error=<{error}> | dropping a pending input that does not load");
                None
            }
        },
        _ => {
            tracing::warn!("dropping a pending input that is neither text nor content blocks");
            None
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MultiAgentStateData {
    start_time: u64,
    steps: u64,
    results: Vec<NodeResult>,
    #[serde(default)]
    app: JsonValue,
    #[serde(default)]
    nodes: Option<IndexMap<String, NodeState>>,
    #[serde(default, rename = "_pendingInput")]
    pending_input: Option<JsonValue>,
}

impl Serialize for MultiAgentState {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("startTime", &self.start_time)?;
        map.serialize_entry("steps", &self.steps)?;
        map.serialize_entry("results", &self.results)?;
        map.serialize_entry("app", &self.app.to_json())?;
        map.serialize_entry("nodes", &self.nodes)?;
        match &self.pending_input {
            Some(MultiAgentInput::Text(text)) => map.serialize_entry("_pendingInput", text)?,
            Some(MultiAgentInput::ContentBlocks(blocks)) => map.serialize_entry("_pendingInput", blocks)?,
            Some(MultiAgentInput::InterruptResponses(_)) | None => {}
        }
        map.end()
    }
}

impl<'de> Deserialize<'de> for MultiAgentState {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = JsonValue::deserialize(deserializer)?;
        let mut state = Self::default();
        state.load_json(value).map_err(D::Error::custom)?;
        Ok(state)
    }
}

#[cfg(test)]
mod tests;
