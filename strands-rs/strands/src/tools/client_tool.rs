//! [`ClientTool`]: a tool whose execution is handed back to the caller through an interrupt.

use std::sync::Arc;

use schemars::JsonSchema as SchemarsJsonSchema;
use serde_json::json;

use super::error::ToolError;
use super::function_tool::wrap_in_tool_result;
use super::schema::{SchemaValidator, schema_for};
use super::tool::{Tool, ToolContext, ToolOutcome, ToolStream};
use crate::interrupt::Interrupt;
use crate::types::{
    InterruptParams, JsonSchema, JsonValue, ToolResultBlock, ToolResultContent, ToolResultStatus, ToolSpec,
};

/// Default [`Interrupt::name`] of the interrupts a client tool raises (`CLIENT_TOOL_INTERRUPT_NAME`).
pub const CLIENT_TOOL_INTERRUPT_NAME: &str = "strands:client-tool";

/// Configuration for a [`ClientTool`] (`ClientToolConfig`).
#[derive(Debug, Clone, Default, bon::Builder)]
#[builder(on(String, into))]
pub struct ClientToolConfig {
    /// Tool name shown to the model.
    pub name: String,
    /// Tool description shown to the model.
    pub description: String,
    /// A JSON schema, passed through unvalidated. Defaults to an object with no properties; use
    /// [`ClientTool::input_schema_for`] for a validated schema.
    pub input_schema: Option<JsonSchema>,
    /// [`Interrupt::name`] of the interrupts this tool raises. Defaults to
    /// [`CLIENT_TOOL_INTERRUPT_NAME`].
    pub interrupt_name: Option<String>,
}

/// A tool whose execution is handed back to the caller through an interrupt (`ClientTool`).
///
/// When the model calls it, the agent stops with an interrupt named
/// [`interrupt_name`](Self::interrupt_name) whose `reason` is the tool use,
/// `{"toolUseId", "name", "input"}`. Resume the agent with an
/// [`InterruptResponse`](crate::InterruptResponse); the response becomes the tool result. A
/// `{"status": "success" | "error", "content": [...]}` response is used as the tool result as is,
/// which lets the caller report a failure.
///
/// ```
/// use strands::tools::{ClientTool, ClientToolConfig};
///
/// let get_location = ClientTool::new(
///     ClientToolConfig::builder().name("get_location").description("Get the user's location.").build(),
/// );
/// let agent = strands::Agent::builder().tools([get_location]).printer(false).build()?;
/// assert!(agent.tool_registry().get("get_location").is_some());
/// # Ok::<(), strands::Error>(())
/// ```
#[derive(Debug, Clone)]
pub struct ClientTool {
    spec: ToolSpec,
    interrupt_name: String,
    validator: Option<Arc<SchemaValidator>>,
}

impl ClientTool {
    /// Creates a client tool from its configuration.
    #[must_use]
    pub fn new(config: ClientToolConfig) -> Self {
        let schema = config
            .input_schema
            .unwrap_or_else(|| json!({"type": "object", "properties": {}, "additionalProperties": false}));
        Self {
            spec: ToolSpec::new(config.name, config.description).with_input_schema(schema),
            interrupt_name: config
                .interrupt_name
                .unwrap_or_else(|| CLIENT_TOOL_INTERRUPT_NAME.to_owned()),
            validator: None,
        }
    }

    /// Uses the normalized schema of `T` as the input schema and validates the model's input
    /// against it; invalid input gets an error result and no interrupt.
    #[must_use]
    pub fn input_schema_for<T: SchemarsJsonSchema>(mut self) -> Self {
        let schema = schema_for::<T>();
        self.validator = SchemaValidator::new(&schema).ok().map(Arc::new);
        self.spec = self.spec.with_input_schema(schema);
        self
    }

    /// [`Interrupt::name`] of the interrupts this tool raises.
    #[must_use]
    pub fn interrupt_name(&self) -> &str {
        &self.interrupt_name
    }

    /// Whether `interrupt` is a call to this tool.
    #[must_use]
    pub fn is_interrupt(&self, interrupt: &Interrupt) -> bool {
        interrupt.name == self.interrupt_name
            && interrupt
                .reason
                .as_ref()
                .and_then(|reason| reason.get("name"))
                .is_some_and(|name| name == self.spec.name.as_str())
    }

    async fn run(
        context: ToolContext,
        name: String,
        interrupt_name: String,
        validator: Option<Arc<SchemaValidator>>,
    ) -> ToolOutcome {
        let tool_use = context.tool_use();
        let tool_use_id = tool_use.tool_use_id.clone();
        let input = tool_use.input.clone();
        if let Some(error) = validator.and_then(|validator| validator.validate(&input).err()) {
            return ToolError::new(error).into_outcome(tool_use_id);
        }
        let reason = json!({"toolUseId": tool_use_id, "name": name, "input": input});
        let response = match context.interrupt(InterruptParams::new(interrupt_name).with_reason(reason)) {
            Ok(response) => response,
            Err(interrupt) => return ToolError::from(interrupt).into_outcome(tool_use_id),
        };
        match tool_result(&response) {
            Some((status, content)) => ToolResultBlock::new(tool_use_id, status, content).into(),
            None => wrap_in_tool_result(response, tool_use_id).into(),
        }
    }
}

impl Tool for ClientTool {
    fn name(&self) -> &str {
        &self.spec.name
    }

    fn description(&self) -> &str {
        &self.spec.description
    }

    fn tool_spec(&self) -> ToolSpec {
        self.spec.clone()
    }

    fn stream(&self, context: ToolContext) -> ToolStream {
        ToolStream::from_future(Self::run(
            context,
            self.spec.name.clone(),
            self.interrupt_name.clone(),
            self.validator.clone(),
        ))
    }
}

/// The status and content blocks of a `{status, content}` tool-result response, or `None` for any
/// other value.
fn tool_result(value: &JsonValue) -> Option<(ToolResultStatus, Vec<ToolResultContent>)> {
    let status = match value.get("status")?.as_str()? {
        "success" => ToolResultStatus::Success,
        "error" => ToolResultStatus::Error,
        _ => return None,
    };
    let items = value.get("content")?.as_array()?;
    if items.is_empty() {
        return None;
    }
    let content = items
        .iter()
        .map(|item| ToolResultContent::from_data(item.clone()).ok())
        .collect::<Option<Vec<_>>>()?;
    Some((status, content))
}

#[cfg(test)]
mod tests;
