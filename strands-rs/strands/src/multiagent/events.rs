//! The multi-agent hook events and the records an orchestrator stream yields.
//!
//! Hook callbacks receive the live events, which lend them the orchestrator and the run's
//! [`MultiAgentState`]; the stream yields the owned, serializable [`MultiAgentStreamEvent`]
//! records, which write the stream-event JSON of the TypeScript SDK (`toJSON`).

use serde::{Deserialize, Serialize};

use super::multiagent::MultiAgent;
use super::state::{MultiAgentResult, MultiAgentState, NodeResult};
use crate::agent::{InvocationContext, InvocationState};
use crate::hooks::{AgentStreamEvent, Cancel, ErrorData};
use crate::interrupt::{Interrupt, InterruptError, InterruptSource};
use crate::types::{InterruptParams, JsonValue};

/// The orchestrator finished initializing (`MultiAgentInitializedEvent`).
#[non_exhaustive]
pub struct MultiAgentInitializedEvent<'a> {
    orchestrator: &'a dyn MultiAgent,
}

impl<'a> MultiAgentInitializedEvent<'a> {
    pub(crate) fn new(orchestrator: &'a dyn MultiAgent) -> Self {
        Self { orchestrator }
    }

    /// The orchestrator.
    #[must_use]
    pub fn orchestrator(&self) -> &dyn MultiAgent {
        self.orchestrator
    }
}

macro_rules! run_accessors {
    ($event:ident) => {
        impl<'a> $event<'a> {
            /// The run's state.
            #[must_use]
            pub fn state(&self) -> &MultiAgentState {
                self.state
            }

            /// The run's state, to change it (restore it, write application state).
            pub fn state_mut(&mut self) -> &mut MultiAgentState {
                self.state
            }

            /// The run's invocation state, shared with every node.
            #[must_use]
            pub fn invocation_state(&self) -> &InvocationState {
                &self.invocation_state
            }

            /// The request the run belongs to.
            #[must_use]
            pub fn invocation_context(&self) -> Option<&InvocationContext> {
                self.state.invocation_context()
            }
        }
    };
}

macro_rules! orchestrator_accessor {
    ($event:ident) => {
        impl<'a> $event<'a> {
            /// The orchestrator.
            #[must_use]
            pub fn orchestrator(&self) -> &dyn MultiAgent {
                self.orchestrator
            }
        }
    };
}

/// An orchestrator run is starting (`BeforeMultiAgentInvocationEvent`). A session manager restores
/// the saved state into [`state_mut`](Self::state_mut) here.
#[non_exhaustive]
pub struct BeforeMultiAgentInvocationEvent<'a> {
    orchestrator: &'a dyn MultiAgent,
    state: &'a mut MultiAgentState,
    invocation_state: InvocationState,
}

impl<'a> BeforeMultiAgentInvocationEvent<'a> {
    pub(crate) fn new(
        orchestrator: &'a dyn MultiAgent,
        state: &'a mut MultiAgentState,
        invocation_state: InvocationState,
    ) -> Self {
        Self {
            orchestrator,
            state,
            invocation_state,
        }
    }
}

run_accessors!(BeforeMultiAgentInvocationEvent);
orchestrator_accessor!(BeforeMultiAgentInvocationEvent);

/// An orchestrator run ended, successfully or not (`AfterMultiAgentInvocationEvent`). Callbacks
/// with the same order run in reverse registration order.
#[non_exhaustive]
pub struct AfterMultiAgentInvocationEvent<'a> {
    orchestrator: &'a dyn MultiAgent,
    state: &'a mut MultiAgentState,
    invocation_state: InvocationState,
}

impl<'a> AfterMultiAgentInvocationEvent<'a> {
    pub(crate) fn new(
        orchestrator: &'a dyn MultiAgent,
        state: &'a mut MultiAgentState,
        invocation_state: InvocationState,
    ) -> Self {
        Self {
            orchestrator,
            state,
            invocation_state,
        }
    }
}

run_accessors!(AfterMultiAgentInvocationEvent);
orchestrator_accessor!(AfterMultiAgentInvocationEvent);

/// A node is about to run (`BeforeNodeCallEvent`). Hooks can cancel it with
/// [`set_cancel`](Self::set_cancel) or pause the run before it with [`interrupt`](Self::interrupt).
#[non_exhaustive]
pub struct BeforeNodeCallEvent<'a> {
    orchestrator: &'a dyn MultiAgent,
    state: &'a mut MultiAgentState,
    node_id: String,
    invocation_state: InvocationState,
    cancel: Cancel,
    interrupts: Vec<Interrupt>,
}

impl<'a> BeforeNodeCallEvent<'a> {
    pub(crate) fn new(
        orchestrator: &'a dyn MultiAgent,
        state: &'a mut MultiAgentState,
        node_id: impl Into<String>,
        invocation_state: InvocationState,
    ) -> Self {
        Self {
            orchestrator,
            state,
            node_id: node_id.into(),
            invocation_state,
            cancel: Cancel::NotCancelled,
            interrupts: Vec::new(),
        }
    }

    /// The id of the node about to run.
    #[must_use]
    pub fn node_id(&self) -> &str {
        &self.node_id
    }

    /// The cancel request.
    #[must_use]
    pub fn cancel(&self) -> &Cancel {
        &self.cancel
    }

    /// Cancels the node: `true` uses the message `node cancelled by hook`, a string is the
    /// message of the [`NodeCancelEvent`].
    pub fn set_cancel(&mut self, cancel: impl Into<Cancel>) {
        self.cancel = cancel.into();
    }

    /// Raises an orchestrator interrupt that pauses the run before this node (`interrupt`), with
    /// the id `multiagent-hook:beforeNodeCall:<nodeId>:<name>`.
    ///
    /// Returns the response when the run resumed with one (or `params` carries a preemptive
    /// response). Otherwise the interrupt is stored on the node's state and the run ends
    /// [`Interrupted`](super::Status::Interrupted) once every callback has run; return the
    /// [`InterruptError`] with `?` or simply return from the callback.
    ///
    /// # Errors
    ///
    /// The unanswered interrupt.
    pub fn interrupt(&mut self, params: impl Into<InterruptParams>) -> Result<JsonValue, InterruptError> {
        let params = params.into();
        let id = format!("multiagent-hook:beforeNodeCall:{}:{}", self.node_id, params.name);
        let node_state = self.state.node_entry(&self.node_id);
        if let Some(existing) = node_state.interrupts.iter().find(|interrupt| interrupt.id == id) {
            if let Some(response) = &existing.response {
                return Ok(response.clone());
            }
            let existing = existing.clone();
            self.interrupts.push(existing.clone());
            return Err(existing.into());
        }
        let interrupt = Interrupt {
            id,
            name: params.name,
            reason: params.reason,
            response: params.response,
            source: InterruptSource::MultiagentHook,
        };
        node_state.interrupts.push(interrupt.clone());
        if let Some(response) = interrupt.response {
            return Ok(response);
        }
        self.interrupts.push(interrupt.clone());
        Err(interrupt.into())
    }

    pub(crate) fn take_interrupts(&mut self) -> Vec<Interrupt> {
        std::mem::take(&mut self.interrupts)
    }
}

run_accessors!(BeforeNodeCallEvent);
orchestrator_accessor!(BeforeNodeCallEvent);

/// A node finished, successfully or not (`AfterNodeCallEvent`). Callbacks with the same order run
/// in reverse registration order.
#[non_exhaustive]
pub struct AfterNodeCallEvent<'a> {
    orchestrator: &'a dyn MultiAgent,
    state: &'a mut MultiAgentState,
    node_id: String,
    invocation_state: InvocationState,
    error: Option<String>,
}

impl<'a> AfterNodeCallEvent<'a> {
    pub(crate) fn new(
        orchestrator: &'a dyn MultiAgent,
        state: &'a mut MultiAgentState,
        node_id: impl Into<String>,
        invocation_state: InvocationState,
        error: Option<String>,
    ) -> Self {
        Self {
            orchestrator,
            state,
            node_id: node_id.into(),
            invocation_state,
            error,
        }
    }

    /// The id of the node that ran.
    #[must_use]
    pub fn node_id(&self) -> &str {
        &self.node_id
    }

    /// The message of the error the node's execution failed with, outside the node itself (a node
    /// timeout, for example).
    #[must_use]
    pub fn error(&self) -> Option<&str> {
        self.error.as_deref()
    }
}

run_accessors!(AfterNodeCallEvent);
orchestrator_accessor!(AfterNodeCallEvent);

/// A node's inner event, tagged with where it came from (`NodeStreamUpdateInnerEvent`).
///
/// Serializes to `{"source":"agent","event":{..}}` or `{"source":"multiAgent","event":{..}}`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "source", content = "event", rename_all = "camelCase")]
#[non_exhaustive]
pub enum NodeStreamUpdateInner {
    /// An event of the agent an agent node wraps.
    Agent(Box<AgentStreamEvent>),
    /// An event of the orchestrator a multi-agent node wraps (never a node stream update, which
    /// passes through as is).
    MultiAgent(Box<MultiAgentStreamEvent>),
}

/// A node streamed an inner event (`NodeStreamUpdateEvent`).
#[non_exhaustive]
pub struct NodeStreamUpdateEvent<'a> {
    state: &'a mut MultiAgentState,
    data: NodeStreamUpdateEventData,
    invocation_state: InvocationState,
}

impl<'a> NodeStreamUpdateEvent<'a> {
    pub(crate) fn new(
        state: &'a mut MultiAgentState,
        data: NodeStreamUpdateEventData,
        invocation_state: InvocationState,
    ) -> Self {
        Self {
            state,
            data,
            invocation_state,
        }
    }

    /// The id of the node.
    #[must_use]
    pub fn node_id(&self) -> &str {
        &self.data.node_id
    }

    /// The node type, such as `agentNode`.
    #[must_use]
    pub fn node_type(&self) -> &str {
        &self.data.node_type
    }

    /// The inner event.
    #[must_use]
    pub fn inner(&self) -> &NodeStreamUpdateInner {
        &self.data.inner
    }

    pub(crate) fn into_data(self) -> NodeStreamUpdateEventData {
        self.data
    }
}

run_accessors!(NodeStreamUpdateEvent);

/// A node finished and produced its result (`NodeResultEvent`).
#[non_exhaustive]
pub struct NodeResultEvent<'a> {
    state: &'a mut MultiAgentState,
    node_id: String,
    node_type: String,
    result: NodeResult,
    invocation_state: InvocationState,
}

impl<'a> NodeResultEvent<'a> {
    pub(crate) fn new(
        state: &'a mut MultiAgentState,
        node_id: impl Into<String>,
        node_type: impl Into<String>,
        result: NodeResult,
        invocation_state: InvocationState,
    ) -> Self {
        Self {
            state,
            node_id: node_id.into(),
            node_type: node_type.into(),
            result,
            invocation_state,
        }
    }

    /// The id of the node.
    #[must_use]
    pub fn node_id(&self) -> &str {
        &self.node_id
    }

    /// The node type, such as `agentNode`.
    #[must_use]
    pub fn node_type(&self) -> &str {
        &self.node_type
    }

    /// The node's result.
    #[must_use]
    pub fn result(&self) -> &NodeResult {
        &self.result
    }
}

run_accessors!(NodeResultEvent);

/// A hook cancelled a node through [`BeforeNodeCallEvent::set_cancel`] (`NodeCancelEvent`).
#[non_exhaustive]
pub struct NodeCancelEvent<'a> {
    state: &'a mut MultiAgentState,
    node_id: String,
    message: String,
    invocation_state: InvocationState,
}

impl<'a> NodeCancelEvent<'a> {
    pub(crate) fn new(
        state: &'a mut MultiAgentState,
        node_id: impl Into<String>,
        message: impl Into<String>,
        invocation_state: InvocationState,
    ) -> Self {
        Self {
            state,
            node_id: node_id.into(),
            message: message.into(),
            invocation_state,
        }
    }

    /// The id of the cancelled node.
    #[must_use]
    pub fn node_id(&self) -> &str {
        &self.node_id
    }

    /// The cancel message.
    #[must_use]
    pub fn message(&self) -> &str {
        &self.message
    }
}

run_accessors!(NodeCancelEvent);

/// Execution moves from one node to the next ones (`MultiAgentHandoffEvent`).
#[non_exhaustive]
pub struct MultiAgentHandoffEvent<'a> {
    state: &'a mut MultiAgentState,
    source: String,
    targets: Vec<String>,
    invocation_state: InvocationState,
}

impl<'a> MultiAgentHandoffEvent<'a> {
    pub(crate) fn new(
        state: &'a mut MultiAgentState,
        source: impl Into<String>,
        targets: Vec<String>,
        invocation_state: InvocationState,
    ) -> Self {
        Self {
            state,
            source: source.into(),
            targets,
            invocation_state,
        }
    }

    /// The node execution moves from.
    #[must_use]
    pub fn source(&self) -> &str {
        &self.source
    }

    /// The nodes execution moves to.
    #[must_use]
    pub fn targets(&self) -> &[String] {
        &self.targets
    }
}

run_accessors!(MultiAgentHandoffEvent);

/// The last event of a run, with its aggregate result (`MultiAgentResultEvent`).
#[non_exhaustive]
pub struct MultiAgentResultEvent {
    result: MultiAgentResult,
    invocation_state: InvocationState,
}

impl MultiAgentResultEvent {
    pub(crate) fn new(result: MultiAgentResult, invocation_state: InvocationState) -> Self {
        Self {
            result,
            invocation_state,
        }
    }

    /// The aggregate result.
    #[must_use]
    pub fn result(&self) -> &MultiAgentResult {
        &self.result
    }

    /// The run's invocation state.
    #[must_use]
    pub fn invocation_state(&self) -> &InvocationState {
        &self.invocation_state
    }

    /// The request the run belonged to.
    #[must_use]
    pub fn invocation_context(&self) -> Option<&InvocationContext> {
        self.result.invocation_context.as_ref()
    }

    pub(crate) fn into_result(self) -> MultiAgentResult {
        self.result
    }
}

macro_rules! record {
    (
        $(#[$doc:meta])*
        $name:ident = $tag:literal {
            $($(#[$field_attr:meta])* $field:ident: $ty:ty),* $(,)?
        }
    ) => {
        $(#[$doc])*
        #[derive(Debug, Clone, Serialize, Deserialize)]
        #[serde(tag = "type", rename = $tag, rename_all = "camelCase")]
        #[non_exhaustive]
        pub struct $name {
            $($(#[$field_attr])* pub $field: $ty,)*
        }

        impl $name {
            /// Creates the record.
            #[allow(clippy::new_without_default, reason = "every record is built through `new`")]
            pub fn new($($field: $ty),*) -> Self {
                Self { $($field,)* }
            }
        }
    };
}

record! {
    /// Record of a [`MultiAgentInitializedEvent`]: `{"type":"multiAgentInitializedEvent"}`. Not a
    /// stream item; the event fires when the orchestrator initializes.
    MultiAgentInitializedEventData = "multiAgentInitializedEvent" {}
}

record! {
    /// Record of a [`BeforeMultiAgentInvocationEvent`]: `{"type":"beforeMultiAgentInvocationEvent"}`.
    BeforeMultiAgentInvocationEventData = "beforeMultiAgentInvocationEvent" {}
}

record! {
    /// Record of an [`AfterMultiAgentInvocationEvent`]: `{"type":"afterMultiAgentInvocationEvent"}`.
    AfterMultiAgentInvocationEventData = "afterMultiAgentInvocationEvent" {}
}

record! {
    /// Record of a [`BeforeNodeCallEvent`].
    BeforeNodeCallEventData = "beforeNodeCallEvent" {
        /// The id of the node about to run.
        node_id: String,
    }
}

record! {
    /// Record of an [`AfterNodeCallEvent`]; `error` only when the execution failed.
    AfterNodeCallEventData = "afterNodeCallEvent" {
        /// The id of the node that ran.
        node_id: String,
        /// The error the execution failed with.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<ErrorData>,
    }
}

record! {
    /// Record of a [`NodeStreamUpdateEvent`].
    NodeStreamUpdateEventData = "nodeStreamUpdateEvent" {
        /// The id of the node.
        node_id: String,
        /// The node type, such as `agentNode`.
        node_type: String,
        /// The inner event.
        inner: NodeStreamUpdateInner,
    }
}

record! {
    /// Record of a [`NodeResultEvent`].
    NodeResultEventData = "nodeResultEvent" {
        /// The id of the node.
        node_id: String,
        /// The node type, such as `agentNode`.
        node_type: String,
        /// The node's result.
        result: NodeResult,
    }
}

record! {
    /// Record of a [`NodeCancelEvent`].
    NodeCancelEventData = "nodeCancelEvent" {
        /// The id of the cancelled node.
        node_id: String,
        /// The cancel message.
        message: String,
    }
}

record! {
    /// Record of a [`MultiAgentHandoffEvent`].
    MultiAgentHandoffEventData = "multiAgentHandoffEvent" {
        /// The node execution moves from.
        source: String,
        /// The nodes execution moves to.
        targets: Vec<String>,
    }
}

record! {
    /// Record of a [`MultiAgentResultEvent`].
    MultiAgentResultEventData = "multiAgentResultEvent" {
        /// The aggregate result.
        result: MultiAgentResult,
    }
}

impl From<&MultiAgentInitializedEvent<'_>> for MultiAgentInitializedEventData {
    fn from(_: &MultiAgentInitializedEvent<'_>) -> Self {
        Self::new()
    }
}

impl From<&BeforeMultiAgentInvocationEvent<'_>> for BeforeMultiAgentInvocationEventData {
    fn from(_: &BeforeMultiAgentInvocationEvent<'_>) -> Self {
        Self::new()
    }
}

impl From<&AfterMultiAgentInvocationEvent<'_>> for AfterMultiAgentInvocationEventData {
    fn from(_: &AfterMultiAgentInvocationEvent<'_>) -> Self {
        Self::new()
    }
}

impl From<&BeforeNodeCallEvent<'_>> for BeforeNodeCallEventData {
    fn from(event: &BeforeNodeCallEvent<'_>) -> Self {
        Self::new(event.node_id.clone())
    }
}

impl From<&AfterNodeCallEvent<'_>> for AfterNodeCallEventData {
    fn from(event: &AfterNodeCallEvent<'_>) -> Self {
        Self::new(event.node_id.clone(), event.error.clone().map(ErrorData::new))
    }
}

impl From<&NodeStreamUpdateEvent<'_>> for NodeStreamUpdateEventData {
    fn from(event: &NodeStreamUpdateEvent<'_>) -> Self {
        event.data.clone()
    }
}

impl From<&NodeResultEvent<'_>> for NodeResultEventData {
    fn from(event: &NodeResultEvent<'_>) -> Self {
        Self::new(event.node_id.clone(), event.node_type.clone(), event.result.clone())
    }
}

impl From<&NodeCancelEvent<'_>> for NodeCancelEventData {
    fn from(event: &NodeCancelEvent<'_>) -> Self {
        Self::new(event.node_id.clone(), event.message.clone())
    }
}

impl From<&MultiAgentHandoffEvent<'_>> for MultiAgentHandoffEventData {
    fn from(event: &MultiAgentHandoffEvent<'_>) -> Self {
        Self::new(event.source.clone(), event.targets.clone())
    }
}

impl From<&MultiAgentResultEvent> for MultiAgentResultEventData {
    fn from(event: &MultiAgentResultEvent) -> Self {
        Self::new(event.result.clone())
    }
}

/// An event record an orchestrator stream yields (`MultiAgentStreamEvent`).
///
/// Serializes to the record's JSON, tagged with its `type`, such as
/// `{"type":"beforeNodeCallEvent","nodeId":"a"}`, and reads it back by that tag.
#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
#[non_exhaustive]
pub enum MultiAgentStreamEvent {
    /// The run started.
    BeforeMultiAgentInvocation(BeforeMultiAgentInvocationEventData),
    /// The run ended.
    AfterMultiAgentInvocation(AfterMultiAgentInvocationEventData),
    /// A node is about to run.
    BeforeNodeCall(BeforeNodeCallEventData),
    /// A node finished.
    AfterNodeCall(AfterNodeCallEventData),
    /// A node streamed an inner event.
    NodeStreamUpdate(NodeStreamUpdateEventData),
    /// A node produced its result.
    NodeResult(NodeResultEventData),
    /// A hook cancelled a node.
    NodeCancel(NodeCancelEventData),
    /// Execution moved between nodes.
    MultiAgentHandoff(MultiAgentHandoffEventData),
    /// The aggregate result, the last event.
    MultiAgentResult(MultiAgentResultEventData),
}

impl MultiAgentStreamEvent {
    /// The `type` tag of the record, such as `"beforeNodeCallEvent"`.
    #[must_use]
    pub fn event_type(&self) -> &'static str {
        match self {
            Self::BeforeMultiAgentInvocation(_) => "beforeMultiAgentInvocationEvent",
            Self::AfterMultiAgentInvocation(_) => "afterMultiAgentInvocationEvent",
            Self::BeforeNodeCall(_) => "beforeNodeCallEvent",
            Self::AfterNodeCall(_) => "afterNodeCallEvent",
            Self::NodeStreamUpdate(_) => "nodeStreamUpdateEvent",
            Self::NodeResult(_) => "nodeResultEvent",
            Self::NodeCancel(_) => "nodeCancelEvent",
            Self::MultiAgentHandoff(_) => "multiAgentHandoffEvent",
            Self::MultiAgentResult(_) => "multiAgentResultEvent",
        }
    }
}

impl<'de> Deserialize<'de> for MultiAgentStreamEvent {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        use serde::de::Error as _;

        let value = JsonValue::deserialize(deserializer)?;
        let tag = value
            .get("type")
            .and_then(JsonValue::as_str)
            .unwrap_or_default()
            .to_owned();
        let event = match tag.as_str() {
            "beforeMultiAgentInvocationEvent" => serde_json::from_value(value).map(Self::BeforeMultiAgentInvocation),
            "afterMultiAgentInvocationEvent" => serde_json::from_value(value).map(Self::AfterMultiAgentInvocation),
            "beforeNodeCallEvent" => serde_json::from_value(value).map(Self::BeforeNodeCall),
            "afterNodeCallEvent" => serde_json::from_value(value).map(Self::AfterNodeCall),
            "nodeStreamUpdateEvent" => serde_json::from_value(value).map(Self::NodeStreamUpdate),
            "nodeResultEvent" => serde_json::from_value(value).map(Self::NodeResult),
            "nodeCancelEvent" => serde_json::from_value(value).map(Self::NodeCancel),
            "multiAgentHandoffEvent" => serde_json::from_value(value).map(Self::MultiAgentHandoff),
            "multiAgentResultEvent" => serde_json::from_value(value).map(Self::MultiAgentResult),
            other => return Err(D::Error::custom(format!("unknown multi-agent event type `{other}`"))),
        };
        event.map_err(D::Error::custom)
    }
}

#[cfg(test)]
mod tests;
