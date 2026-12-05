//! The A2A 0.3 wire types (`@a2a-js/sdk` and `a2a-sdk` 0.3): agent cards, messages, parts, tasks
//! and the streaming events.
//!
//! Field names and order follow the A2A JSON schema; absent optional fields are omitted. Objects
//! that carry a `kind` discriminator write it first.

use serde::de::{self, Deserializer};
use serde::{Deserialize, Serialize, Serializer};

use crate::types::{JsonObject, JsonValue};

macro_rules! kind_tag {
    ($(#[$doc:meta])* $name:ident, $value:literal) => {
        $(#[$doc])*
        #[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
        struct $name;

        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_str($value)
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                let kind = String::deserialize(deserializer)?;
                if kind == $value {
                    Ok(Self)
                } else {
                    Err(de::Error::custom(format!("expected kind '{}', got '{kind}'", $value)))
                }
            }
        }
    };
}

kind_tag!(
    /// `kind: "message"`.
    MessageKind,
    "message"
);
kind_tag!(
    /// `kind: "task"`.
    TaskKind,
    "task"
);
kind_tag!(
    /// `kind: "status-update"`.
    StatusUpdateKind,
    "status-update"
);
kind_tag!(
    /// `kind: "artifact-update"`.
    ArtifactUpdateKind,
    "artifact-update"
);

/// A skill an agent advertises on its card (`AgentSkill`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct AgentSkill {
    /// Unique skill id.
    pub id: String,
    /// Human-readable name.
    pub name: String,
    /// What the skill does.
    #[serde(default)]
    pub description: String,
    /// Keywords describing the skill.
    #[serde(default)]
    pub tags: Vec<String>,
    /// Example prompts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub examples: Option<Vec<String>>,
    /// Input MIME types, overriding the card's defaults.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_modes: Option<Vec<String>>,
    /// Output MIME types, overriding the card's defaults.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_modes: Option<Vec<String>>,
}

impl AgentSkill {
    /// A skill with an id, name, description and tags.
    pub fn new(
        id: impl Into<String>,
        name: impl Into<String>,
        description: impl Into<String>,
        tags: impl IntoIterator<Item = impl Into<String>>,
    ) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            description: description.into(),
            tags: tags.into_iter().map(Into::into).collect(),
            ..Self::default()
        }
    }
}

/// What an agent supports (`AgentCapabilities`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct AgentCapabilities {
    /// Whether the agent serves `message/stream`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub streaming: Option<bool>,
    /// Whether the agent sends push notifications.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push_notifications: Option<bool>,
    /// Whether the agent records the history of state transitions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_transition_history: Option<bool>,
    /// Protocol extensions the agent supports.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<Vec<JsonValue>>,
}

/// Another URL and transport an agent is reachable on (`AgentInterface`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct AgentInterface {
    /// The URL.
    pub url: String,
    /// The transport, such as `JSONRPC`.
    pub transport: String,
}

impl AgentInterface {
    /// An interface at `url` over `transport`.
    pub fn new(url: impl Into<String>, transport: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            transport: transport.into(),
        }
    }
}

/// An agent's self-description, served at `/.well-known/agent-card.json` (`AgentCard`).
///
/// Fields this type does not name are kept in [`extra`](Self::extra) and written back after the
/// named ones.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct AgentCard {
    /// Human-readable name.
    pub name: String,
    /// What the agent does.
    #[serde(default)]
    pub description: String,
    /// The agent's version.
    #[serde(default)]
    pub version: String,
    /// The A2A protocol version the agent speaks.
    #[serde(default)]
    pub protocol_version: String,
    /// The URL that takes the preferred transport's requests.
    #[serde(default)]
    pub url: String,
    /// The transport at `url`; `JSONRPC` when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_transport: Option<String>,
    /// Further URLs and transports.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additional_interfaces: Option<Vec<AgentInterface>>,
    /// Input MIME types every skill accepts unless it says otherwise.
    #[serde(default)]
    pub default_input_modes: Vec<String>,
    /// Output MIME types every skill produces unless it says otherwise.
    #[serde(default)]
    pub default_output_modes: Vec<String>,
    /// Advertised skills.
    #[serde(default)]
    pub skills: Vec<AgentSkill>,
    /// Supported capabilities.
    #[serde(default)]
    pub capabilities: AgentCapabilities,
    /// Every other card field, as received.
    #[serde(flatten)]
    pub extra: JsonObject,
}

/// Who sent a message (`Role`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum Role {
    /// The client.
    User,
    /// The remote agent.
    Agent,
}

/// File content inline as base64, or by URI (`FileWithBytes`, `FileWithUri`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
#[non_exhaustive]
pub enum FileContent {
    /// Base64 bytes (`FileWithBytes`).
    Bytes(FileWithBytes),
    /// A URI (`FileWithUri`).
    Uri(FileWithUri),
}

/// A file sent inline as base64 (`FileWithBytes`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct FileWithBytes {
    /// The base64 content.
    pub bytes: String,
    /// The MIME type.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    /// The file name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

impl FileWithBytes {
    /// A file with base64 content.
    pub fn new(bytes: impl Into<String>) -> Self {
        Self {
            bytes: bytes.into(),
            mime_type: None,
            name: None,
        }
    }

    /// Sets the MIME type.
    #[must_use]
    pub fn with_mime_type(mut self, mime_type: impl Into<String>) -> Self {
        self.mime_type = Some(mime_type.into());
        self
    }

    /// Sets the file name.
    #[must_use]
    pub fn with_name(mut self, name: impl Into<String>) -> Self {
        self.name = Some(name.into());
        self
    }
}

/// A file sent by URI (`FileWithUri`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct FileWithUri {
    /// Where the file is.
    pub uri: String,
    /// The MIME type.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    /// The file name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

impl FileWithUri {
    /// A file at `uri`.
    pub fn new(uri: impl Into<String>) -> Self {
        Self {
            uri: uri.into(),
            mime_type: None,
            name: None,
        }
    }

    /// Sets the MIME type.
    #[must_use]
    pub fn with_mime_type(mut self, mime_type: impl Into<String>) -> Self {
        self.mime_type = Some(mime_type.into());
        self
    }

    /// Sets the file name.
    #[must_use]
    pub fn with_name(mut self, name: impl Into<String>) -> Self {
        self.name = Some(name.into());
        self
    }
}

/// A piece of message or artifact content (`Part`), discriminated by `kind`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
#[non_exhaustive]
pub enum Part {
    /// Text (`TextPart`).
    #[non_exhaustive]
    Text {
        /// The text.
        text: String,
        /// Part metadata.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        metadata: Option<JsonObject>,
    },
    /// A file (`FilePart`).
    #[non_exhaustive]
    File {
        /// The file content.
        file: FileContent,
        /// Part metadata.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        metadata: Option<JsonObject>,
    },
    /// Structured data (`DataPart`).
    #[non_exhaustive]
    Data {
        /// The data object.
        data: JsonObject,
        /// Part metadata.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        metadata: Option<JsonObject>,
    },
}

impl Part {
    /// A text part.
    pub fn text(text: impl Into<String>) -> Self {
        Self::Text {
            text: text.into(),
            metadata: None,
        }
    }

    /// A file part.
    pub fn file(file: impl Into<FileContent>) -> Self {
        Self::File {
            file: file.into(),
            metadata: None,
        }
    }

    /// A data part.
    pub fn data(data: JsonObject) -> Self {
        Self::Data { data, metadata: None }
    }

    /// The text of a text part.
    #[must_use]
    pub fn as_text(&self) -> Option<&str> {
        match self {
            Self::Text { text, .. } => Some(text),
            _ => None,
        }
    }

    /// The `kind` discriminator: `text`, `file` or `data`.
    #[must_use]
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Text { .. } => "text",
            Self::File { .. } => "file",
            Self::Data { .. } => "data",
        }
    }
}

impl From<FileWithBytes> for FileContent {
    fn from(file: FileWithBytes) -> Self {
        Self::Bytes(file)
    }
}

impl From<FileWithUri> for FileContent {
    fn from(file: FileWithUri) -> Self {
        Self::Uri(file)
    }
}

/// A message between a client and an agent (`Message`, `kind: "message"`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Message {
    #[serde(default)]
    kind: MessageKind,
    /// Unique message id.
    pub message_id: String,
    /// The sender.
    pub role: Role,
    /// The content.
    pub parts: Vec<Part>,
    /// The conversation the message belongs to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_id: Option<String>,
    /// The task the message belongs to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    /// Tasks the message refers to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_task_ids: Option<Vec<String>>,
    /// Extension URIs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<Vec<String>>,
    /// Message metadata.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<JsonObject>,
}

impl Message {
    /// A message with an id, a role and parts.
    pub fn new(message_id: impl Into<String>, role: Role, parts: Vec<Part>) -> Self {
        Self {
            kind: MessageKind,
            message_id: message_id.into(),
            role,
            parts,
            context_id: None,
            task_id: None,
            reference_task_ids: None,
            extensions: None,
            metadata: None,
        }
    }

    /// Sets the context id.
    #[must_use]
    pub fn with_context_id(mut self, context_id: impl Into<String>) -> Self {
        self.context_id = Some(context_id.into());
        self
    }

    /// Sets the task id.
    #[must_use]
    pub fn with_task_id(mut self, task_id: impl Into<String>) -> Self {
        self.task_id = Some(task_id.into());
        self
    }
}

/// The lifecycle state of a task (`TaskState`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[non_exhaustive]
pub enum TaskState {
    /// Received, not started.
    Submitted,
    /// Running.
    Working,
    /// Waiting for more input from the client.
    InputRequired,
    /// Finished.
    Completed,
    /// Cancelled.
    Canceled,
    /// Failed.
    Failed,
    /// Refused by the agent.
    Rejected,
    /// Waiting for authentication.
    AuthRequired,
    /// Unknown.
    Unknown,
}

impl TaskState {
    /// The wire name, such as `input-required`.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Submitted => "submitted",
            Self::Working => "working",
            Self::InputRequired => "input-required",
            Self::Completed => "completed",
            Self::Canceled => "canceled",
            Self::Failed => "failed",
            Self::Rejected => "rejected",
            Self::AuthRequired => "auth-required",
            Self::Unknown => "unknown",
        }
    }

    /// Whether the task can no longer change: completed, failed, canceled or rejected.
    #[must_use]
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Canceled | Self::Rejected)
    }
}

/// A task's state, with an optional message and timestamp (`TaskStatus`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct TaskStatus {
    /// The state.
    pub state: TaskState,
    /// A message about the state.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<Message>,
    /// When the state was reached, ISO 8601.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<String>,
}

impl TaskStatus {
    /// A status in `state`.
    #[must_use]
    pub fn new(state: TaskState) -> Self {
        Self {
            state,
            message: None,
            timestamp: None,
        }
    }

    /// Sets the message.
    #[must_use]
    pub fn with_message(mut self, message: Message) -> Self {
        self.message = Some(message);
        self
    }

    /// Sets the timestamp.
    #[must_use]
    pub fn with_timestamp(mut self, timestamp: impl Into<String>) -> Self {
        self.timestamp = Some(timestamp.into());
        self
    }
}

/// An output of a task (`Artifact`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Artifact {
    /// Unique artifact id within the task.
    pub artifact_id: String,
    /// Human-readable name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// The content.
    pub parts: Vec<Part>,
    /// Artifact metadata.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<JsonObject>,
    /// Extension URIs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extensions: Option<Vec<String>>,
}

impl Artifact {
    /// An artifact with an id and parts.
    pub fn new(artifact_id: impl Into<String>, parts: Vec<Part>) -> Self {
        Self {
            artifact_id: artifact_id.into(),
            name: None,
            description: None,
            parts,
            metadata: None,
            extensions: None,
        }
    }
}

/// A unit of work an agent runs for a client (`Task`, `kind: "task"`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Task {
    #[serde(default)]
    kind: TaskKind,
    /// Unique task id.
    pub id: String,
    /// The conversation the task belongs to.
    pub context_id: String,
    /// The current status.
    pub status: TaskStatus,
    /// The outputs so far.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifacts: Option<Vec<Artifact>>,
    /// The messages exchanged so far.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history: Option<Vec<Message>>,
    /// Task metadata.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<JsonObject>,
}

impl Task {
    /// A task with an id, a context id and a status.
    pub fn new(id: impl Into<String>, context_id: impl Into<String>, status: TaskStatus) -> Self {
        Self {
            kind: TaskKind,
            id: id.into(),
            context_id: context_id.into(),
            status,
            artifacts: None,
            history: None,
            metadata: None,
        }
    }

    /// Sets the artifacts.
    #[must_use]
    pub fn with_artifacts(mut self, artifacts: Vec<Artifact>) -> Self {
        self.artifacts = Some(artifacts);
        self
    }

    /// Sets the history.
    #[must_use]
    pub fn with_history(mut self, history: Vec<Message>) -> Self {
        self.history = Some(history);
        self
    }
}

/// A change of a task's status (`TaskStatusUpdateEvent`, `kind: "status-update"`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct TaskStatusUpdateEvent {
    #[serde(default)]
    kind: StatusUpdateKind,
    /// The task.
    pub task_id: String,
    /// The task's context.
    pub context_id: String,
    /// The new status.
    pub status: TaskStatus,
    /// Whether this is the last event of the stream.
    #[serde(default)]
    pub r#final: bool,
    /// Event metadata.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<JsonObject>,
}

impl TaskStatusUpdateEvent {
    /// A status update; `final` marks the end of the stream.
    pub fn new(task_id: impl Into<String>, context_id: impl Into<String>, status: TaskStatus, r#final: bool) -> Self {
        Self {
            kind: StatusUpdateKind,
            task_id: task_id.into(),
            context_id: context_id.into(),
            status,
            r#final,
            metadata: None,
        }
    }
}

/// A new or extended artifact (`TaskArtifactUpdateEvent`, `kind: "artifact-update"`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct TaskArtifactUpdateEvent {
    #[serde(default)]
    kind: ArtifactUpdateKind,
    /// The task.
    pub task_id: String,
    /// The task's context.
    pub context_id: String,
    /// The artifact, or the chunk of it.
    pub artifact: Artifact,
    /// Whether the parts extend the artifact of the same id instead of replacing it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub append: Option<bool>,
    /// Whether this is the artifact's last chunk.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_chunk: Option<bool>,
    /// Event metadata.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<JsonObject>,
}

impl TaskArtifactUpdateEvent {
    /// An artifact update.
    pub fn new(task_id: impl Into<String>, context_id: impl Into<String>, artifact: Artifact) -> Self {
        Self {
            kind: ArtifactUpdateKind,
            task_id: task_id.into(),
            context_id: context_id.into(),
            artifact,
            append: None,
            last_chunk: None,
            metadata: None,
        }
    }

    /// Sets `append`.
    #[must_use]
    pub fn with_append(mut self, append: bool) -> Self {
        self.append = Some(append);
        self
    }

    /// Sets `lastChunk`.
    #[must_use]
    pub fn with_last_chunk(mut self, last_chunk: bool) -> Self {
        self.last_chunk = Some(last_chunk);
        self
    }
}

/// An A2A protocol event: what `message/send` returns and `message/stream` streams
/// (`A2AEventData`), discriminated by `kind`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
#[non_exhaustive]
pub enum A2AEventData {
    /// `kind: "message"`.
    Message(Message),
    /// `kind: "task"`.
    Task(Task),
    /// `kind: "status-update"`.
    StatusUpdate(TaskStatusUpdateEvent),
    /// `kind: "artifact-update"`.
    ArtifactUpdate(TaskArtifactUpdateEvent),
}

impl A2AEventData {
    /// The `kind` discriminator.
    #[must_use]
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Message(_) => "message",
            Self::Task(_) => "task",
            Self::StatusUpdate(_) => "status-update",
            Self::ArtifactUpdate(_) => "artifact-update",
        }
    }
}

impl<'de> Deserialize<'de> for A2AEventData {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = JsonValue::deserialize(deserializer)?;
        let kind = value
            .get("kind")
            .and_then(JsonValue::as_str)
            .unwrap_or_default()
            .to_owned();
        let event = match kind.as_str() {
            "message" => serde_json::from_value(value).map(Self::Message),
            "task" => serde_json::from_value(value).map(Self::Task),
            "status-update" => serde_json::from_value(value).map(Self::StatusUpdate),
            "artifact-update" => serde_json::from_value(value).map(Self::ArtifactUpdate),
            other => return Err(de::Error::custom(format!("unknown A2A event kind '{other}'"))),
        };
        event.map_err(de::Error::custom)
    }
}

impl From<Message> for A2AEventData {
    fn from(message: Message) -> Self {
        Self::Message(message)
    }
}

impl From<Task> for A2AEventData {
    fn from(task: Task) -> Self {
        Self::Task(task)
    }
}

impl From<TaskStatusUpdateEvent> for A2AEventData {
    fn from(event: TaskStatusUpdateEvent) -> Self {
        Self::StatusUpdate(event)
    }
}

impl From<TaskArtifactUpdateEvent> for A2AEventData {
    fn from(event: TaskArtifactUpdateEvent) -> Self {
        Self::ArtifactUpdate(event)
    }
}

/// The wire types against JSON literals in the A2A 0.3 shape.
#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn events_round_trip_with_kind_first() {
        let event = json!({
            "kind": "artifact-update",
            "taskId": "t",
            "contextId": "c",
            "artifact": {"artifactId": "a", "parts": [{"kind": "text", "text": "Hi"}]},
            "append": false
        });
        let parsed: A2AEventData = serde_json::from_value(event.clone()).unwrap();
        assert!(matches!(parsed, A2AEventData::ArtifactUpdate(_)));
        assert_eq!(serde_json::to_string(&parsed).unwrap(), event.to_string());

        let task = json!({"kind": "task", "id": "t", "contextId": "c", "status": {"state": "input-required"}});
        let parsed: A2AEventData = serde_json::from_value(task.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), task);
    }

    #[test]
    fn rejects_an_unknown_event_kind() {
        let error = serde_json::from_value::<A2AEventData>(json!({"kind": "bogus"})).unwrap_err();
        assert_eq!(error.to_string(), "unknown A2A event kind 'bogus'");
    }

    #[test]
    fn rejects_a_mismatched_kind_inside_a_typed_object() {
        let error = serde_json::from_value::<Message>(json!({
            "kind": "task", "messageId": "m", "role": "user", "parts": []
        }))
        .unwrap_err();
        assert!(
            error.to_string().contains("expected kind 'message', got 'task'"),
            "{error}"
        );
    }

    #[test]
    fn file_parts_read_bytes_or_uri() {
        let bytes: Part =
            serde_json::from_value(json!({"kind": "file", "file": {"bytes": "AA==", "mimeType": "image/png"}}))
                .unwrap();
        assert!(matches!(
            bytes,
            Part::File {
                file: FileContent::Bytes(_),
                ..
            }
        ));
        let uri: Part = serde_json::from_value(json!({"kind": "file", "file": {"uri": "https://x"}})).unwrap();
        assert!(matches!(
            uri,
            Part::File {
                file: FileContent::Uri(_),
                ..
            }
        ));
    }

    #[test]
    fn agent_cards_keep_fields_they_do_not_name() {
        let card = json!({
            "name": "A", "description": "", "version": "1", "protocolVersion": "0.3.0", "url": "http://x/",
            "preferredTransport": "JSONRPC", "defaultInputModes": ["text"], "defaultOutputModes": ["text"],
            "skills": [], "capabilities": {"streaming": true}, "securitySchemes": {}
        });
        let parsed: AgentCard = serde_json::from_value(card.clone()).unwrap();
        assert_eq!(parsed.preferred_transport.as_deref(), Some("JSONRPC"));
        assert!(parsed.extra.contains_key("securitySchemes"));
        assert_eq!(serde_json::to_value(&parsed).unwrap(), card);
    }

    #[test]
    fn terminal_states() {
        let terminal: Vec<_> = [
            TaskState::Submitted,
            TaskState::Working,
            TaskState::InputRequired,
            TaskState::Completed,
            TaskState::Canceled,
            TaskState::Failed,
            TaskState::Rejected,
            TaskState::AuthRequired,
            TaskState::Unknown,
        ]
        .into_iter()
        .filter(|state| state.is_terminal())
        .map(TaskState::as_str)
        .collect();
        assert_eq!(terminal, ["completed", "canceled", "failed", "rejected"]);
    }
}
