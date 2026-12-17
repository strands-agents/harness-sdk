//! The [`ToolLedgerProvider`]: a [`SteeringContextProvider`] that records the invocation's
//! tool-call history.

use std::sync::{Arc, Mutex, PoisonError};

use async_trait::async_trait;
use jiff::Zoned;
use serde::Serialize;

use crate::agent::LocalAgent;
use crate::error::Result;
use crate::hooks::{AfterToolCallEvent, BeforeToolCallEvent};
use crate::types::{JsonObject, JsonValue, ToolResultStatus};

use super::context_provider::{SteeringContextData, SteeringContextProvider};

const DEFAULT_MAX_ENTRIES: usize = 100;
const DEFAULT_NAME: &str = "strands:steering:toolLedger";

/// Settings of a [`ToolLedgerProvider`] (`ToolLedgerProviderConfig`).
#[derive(Debug, Clone)]
pub struct ToolLedgerProviderConfig {
    /// Most tool calls to keep; older entries drop. Defaults to 100.
    pub max_entries: usize,
    /// The provider identifier; also the snapshot's `type`. Defaults to
    /// `"strands:steering:toolLedger"`.
    pub name: String,
}

impl Default for ToolLedgerProviderConfig {
    fn default() -> Self {
        Self {
            max_entries: DEFAULT_MAX_ENTRIES,
            name: DEFAULT_NAME.to_owned(),
        }
    }
}

/// The state of a ledger entry (`LedgerToolCallStatus`): `pending` while the call is in flight,
/// then the [`ToolResultStatus`] of the finished call.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum LedgerToolCallStatus {
    /// The tool call is in flight.
    Pending,
    /// The tool call succeeded.
    Success,
    /// The tool call failed.
    Error,
}

impl From<ToolResultStatus> for LedgerToolCallStatus {
    fn from(status: ToolResultStatus) -> Self {
        match status {
            ToolResultStatus::Success => Self::Success,
            ToolResultStatus::Error => Self::Error,
        }
    }
}

/// A single [`ToolLedgerProvider`] entry (`LedgerToolCall`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct LedgerToolCall {
    /// The tool use id.
    pub id: String,
    /// The tool name.
    pub name: String,
    /// The tool input.
    pub args: JsonValue,
    /// The current state of the call.
    pub status: LedgerToolCallStatus,
    /// When the call was initiated, as an RFC 3339 string.
    pub start_time: String,
    /// When the call finished, as an RFC 3339 string.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_time: Option<String>,
    /// The tool result, as JSON blocks.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<JsonValue>,
    /// The error message when the call failed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// A [`SteeringContextProvider`] that records the invocation's tool-call history: inputs,
/// outputs, timing and [`LedgerToolCallStatus`]. Entries over
/// [`max_entries`](ToolLedgerProviderConfig::max_entries) drop from the oldest.
///
/// ```
/// use strands::vended_interventions::steering::providers::{SteeringContextProvider, ToolLedgerProvider};
///
/// let ledger = ToolLedgerProvider::new();
/// assert_eq!(ledger.name(), "strands:steering:toolLedger");
/// ```
pub struct ToolLedgerProvider {
    name: String,
    max_entries: usize,
    calls: Arc<Mutex<Vec<LedgerToolCall>>>,
}

impl ToolLedgerProvider {
    /// A ledger with the default settings.
    #[must_use]
    pub fn new() -> Self {
        Self::with_config(ToolLedgerProviderConfig::default())
    }

    /// A ledger with the given settings.
    #[must_use]
    pub fn with_config(config: ToolLedgerProviderConfig) -> Self {
        Self {
            name: config.name,
            max_entries: config.max_entries,
            calls: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// The current ledger entries.
    #[must_use]
    pub fn calls(&self) -> Vec<LedgerToolCall> {
        self.calls.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }
}

impl Default for ToolLedgerProvider {
    fn default() -> Self {
        Self::new()
    }
}

fn push_pending(calls: &Arc<Mutex<Vec<LedgerToolCall>>>, max_entries: usize, event: &BeforeToolCallEvent) {
    let tool_use = event.tool_use();
    let entry = LedgerToolCall {
        id: tool_use.tool_use_id.clone(),
        name: tool_use.name.clone(),
        args: tool_use.input.clone(),
        status: LedgerToolCallStatus::Pending,
        start_time: Zoned::now().to_string(),
        end_time: None,
        result: None,
        error: None,
    };
    let mut guard = calls.lock().unwrap_or_else(PoisonError::into_inner);
    guard.push(entry);
    if guard.len() > max_entries {
        let drop = guard.len() - max_entries;
        guard.drain(0..drop);
    }
}

fn settle_entry(calls: &Arc<Mutex<Vec<LedgerToolCall>>>, event: &AfterToolCallEvent) {
    let id = &event.tool_use().tool_use_id;
    let end_time = Zoned::now().to_string();
    let status = LedgerToolCallStatus::from(event.result().status);
    let result = serde_json::to_value(&event.result().content).ok();
    let error = event.error().map(|error| error.to_string());
    let mut guard = calls.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(entry) = guard.iter_mut().rev().find(|entry| &entry.id == id) {
        entry.end_time = Some(end_time);
        entry.status = status;
        entry.result = result;
        entry.error = error;
    }
}

#[async_trait]
impl SteeringContextProvider for ToolLedgerProvider {
    fn name(&self) -> &str {
        &self.name
    }

    async fn observe_agent(&self, agent: &mut LocalAgent) -> Result<()> {
        let before_calls = self.calls.clone();
        let max_entries = self.max_entries;
        agent.add_hook(move |event: &mut BeforeToolCallEvent| {
            push_pending(&before_calls, max_entries, event);
        });
        let after_calls = self.calls.clone();
        agent.add_hook(move |event: &mut AfterToolCallEvent| {
            settle_entry(&after_calls, event);
        });
        Ok(())
    }

    fn context(&self) -> SteeringContextData {
        let calls = self.calls();
        let calls_value = serde_json::to_value(&calls).unwrap_or_else(|_| JsonValue::Array(Vec::new()));
        let mut fields = JsonObject::new();
        fields.insert("calls".to_owned(), calls_value);
        SteeringContextData {
            r#type: "toolLedger".to_owned(),
            fields,
        }
    }
}
