//! The Responses API adapter: request formatting, durable prompt-cache checkpoints and event mapping.
//!
//! Built-in tools pass through `params.tools`: `web_search` is fully supported (URL citations are
//! emitted); `file_search`, `code_interpreter`, `mcp` and `shell` work without their extra output
//! (file citations, executed code, approvals); `image_generation` is not supported.

use std::collections::HashSet;

use indexmap::IndexMap;
use serde_json::json;

use super::OpenAIModelConfig;
use super::cache::{apply_cache_config, is_cache_lifetime};
use super::formatting::{
    block_type, data_url, document_source_type, image_data_url, is_truthy, json_string, non_empty_str, object,
    positive_count, token_count, tool_result_content_type, warn_managed_params, wire_name,
};
use crate::models::defaults::MODEL_DEFAULTS;
use crate::models::http::HttpError;
use crate::models::model_info::{SystemPromptPlacement, lookup_system_prompt_placement};
use crate::models::streaming::{
    CitationsDelta, ModelContentBlockDeltaEvent, ModelContentBlockStartEvent, ModelContentBlockStopEvent,
    ModelMessageStartEvent, ModelMessageStopEvent, ModelMetadataEvent, ModelStreamEvent, ReasoningContentDelta,
    TextDelta, ToolUseInputDelta, ToolUseStart, Usage,
};
use crate::models::{CacheSectionSetting, ModelInfo, ModelRequest, PromptCaching};
use crate::state_store::StateStore;
use crate::types::{
    Citation, CitationGeneratedContent, ContentBlock, DocumentBlock, DocumentSource, ImageBlock, JsonObject, JsonValue,
    ReasoningBlock, ReasoningProviderData, Role, StopReason, SystemContentBlock, SystemPrompt, ToolChoice,
    ToolResultBlock, ToolResultContent, ToolResultStatus, WebLocation,
};

/// Request fields the provider sets itself; `params` cannot override them.
const MANAGED_PARAMS: [&str; 4] = ["model", "input", "stream", "store"];

/// Input part types that take a `prompt_cache_breakpoint`.
const CACHEABLE_INPUT_TYPES: [&str; 3] = ["input_text", "input_image", "input_file"];

/// The `modelState` key that chains stateful turns.
pub(super) const RESPONSE_ID_KEY: &str = "responseId";

/// The message of a failed response that carries no error details.
const RESPONSE_FAILED_MESSAGE: &str = "OpenAI Responses API response failed";

/// The [`ReasoningProviderData::provider`] tag of the reasoning items this adapter captures: their
/// format, not the endpoint. Byte-identical to the other SDKs', since it is persisted.
pub(super) const REASONING_PROVIDER: &str = "openai_responses";

/// The `include` value that returns encrypted reasoning, which lets the next stateless request
/// continue from it.
const ENCRYPTED_REASONING: &str = "reasoning.encrypted_content";

/// The fields of a reasoning output item that replaying it needs, in capture order.
const REASONING_FIELDS: [&str; 4] = ["id", "summary", "content", "encrypted_content"];

const TIMING_ITEM_FIELDS: [(&str, &[&str]); 4] = [
    ("reasoning_deadline", &["id", "deadline", "reason"]),
    ("current_time_reminder", &["id", "current_time"]),
    ("clock_call", &["id", "call_id"]),
    ("clock_call_output", &["id", "call_id", "output"]),
];

const DEADLINE_EXCEEDED: &str = "reasoning_deadline_exceeded";

const DEADLINE_EXCEEDED_MESSAGE: &str = "The persistent reasoning deadline passed before the response finished";

fn timing_item_fields(item_type: &str) -> Option<&'static [&'static str]> {
    TIMING_ITEM_FIELDS
        .iter()
        .find(|(name, _)| *name == item_type)
        .map(|(_, fields)| *fields)
}

fn is_replayed_item(item: &JsonValue) -> bool {
    item.get("type")
        .and_then(JsonValue::as_str)
        .is_some_and(|item_type| item_type == "reasoning" || timing_item_fields(item_type).is_some())
}

fn timing_item(source: &JsonObject, item_type: &str) -> Option<JsonObject> {
    let fields = timing_item_fields(item_type)?;
    let mut item = JsonObject::new();
    item.insert("type".to_owned(), item_type.into());
    for key in fields {
        if let Some(value) = source.get(*key) {
            item.insert((*key).to_owned(), value.clone());
        }
    }
    Some(item)
}

/// Logs a warning for each Responses managed key in `params`.
pub(super) fn warn_responses_managed_params(params: Option<&JsonObject>) {
    warn_managed_params(params, &MANAGED_PARAMS);
}

/// Builds a Responses API streaming request body. `model_info` decides
/// whether durable message checkpoints are placed; `replay_reasoning` whether captured reasoning
/// is replayed, false once the endpoint has rejected it.
pub(super) fn format_responses_request(
    config: &OpenAIModelConfig,
    request: &ModelRequest,
    stateful: bool,
    model_info: &ModelInfo,
    replay_reasoning: bool,
) -> JsonObject {
    let cache_config = config.cache_config.as_ref();
    let cache_points = model_info.capabilities.prompt_caching == Some(PromptCaching::CachePoints);
    let messages_ttl = cache_config.and_then(|cache| cache.messages_ttl.as_ref());
    let cache_messages =
        cache_points && cache_config.is_some() && messages_ttl != Some(&CacheSectionSetting::Enabled(false));
    let messages: Vec<(Role, &[ContentBlock])> = request
        .messages
        .iter()
        .map(|message| (message.role, message.content.as_slice()))
        .collect();
    let dynamic_trailing_blocks = request.dynamic_trailing_blocks.unwrap_or_default();
    let model_id = config.model_id.as_deref().unwrap_or(MODEL_DEFAULTS.openai.model_id);
    // A stored conversation already has its reasoning, so only a stateless request replays it.
    let reasoning_model_id = (!stateful && replay_reasoning).then_some(model_id);
    let (mut input, explicit_cache) = if cache_messages {
        format_cacheable_messages(&messages, dynamic_trailing_blocks, messages_ttl, reasoning_model_id)
    } else {
        (format_messages(&messages, reasoning_model_id), false)
    };
    let mut instructions = format_instructions(request.system_prompt.as_ref());
    // Some models append instructions after the input, where they never cache; a leading developer
    // message does. A stored conversation would keep every resent copy.
    if let Some(system_prompt) = instructions.take_if(|text| {
        !text.is_empty()
            && !stateful
            && lookup_system_prompt_placement(model_id) == Some(SystemPromptPlacement::Message)
    }) {
        input.insert(
            0,
            json!({"role": "developer", "content": [{"type": "input_text", "text": system_prompt}]}),
        );
    }

    let mut body = config
        .params
        .as_ref()
        .and_then(JsonValue::as_object)
        .cloned()
        .unwrap_or_default();
    body.insert("model".to_owned(), model_id.into());
    body.insert("input".to_owned(), JsonValue::Array(input));
    body.insert("stream".to_owned(), true.into());
    body.insert("store".to_owned(), stateful.into());

    if stateful {
        if let Some(response_id) = request.model_state.get_value(RESPONSE_ID_KEY)
            && is_truthy(Some(&response_id))
        {
            body.insert("previous_response_id".to_owned(), response_id);
        }
    } else {
        include_encrypted_reasoning(&mut body);
    }

    if let Some(instructions) = instructions {
        body.insert("instructions".to_owned(), instructions.into());
    }

    if !request.tool_specs.is_empty() {
        let mut tools = match body.get("tools") {
            Some(JsonValue::Array(tools)) => tools.clone(),
            _ => Vec::new(),
        };
        tools.extend(request.tool_specs.iter().map(|spec| {
            object([
                ("type", "function".into()),
                ("name", spec.name.clone().into()),
                ("description", spec.description.clone().into()),
                ("parameters", spec.input_schema.clone().unwrap_or_else(|| json!({}))),
                ("strict", JsonValue::Null),
            ])
        }));
        body.insert("tools".to_owned(), JsonValue::Array(tools));
        if let Some(choice) = &request.tool_choice {
            body.insert("tool_choice".to_owned(), format_tool_choice(choice));
        }
    }

    let numbers = [
        ("temperature", config.temperature.map(JsonValue::from)),
        ("max_output_tokens", config.max_tokens.map(JsonValue::from)),
        ("top_p", config.top_p.map(JsonValue::from)),
    ];
    for (key, value) in numbers {
        if let Some(value) = value {
            body.insert(key.to_owned(), value);
        }
    }

    if explicit_cache {
        let mut options = JsonObject::new();
        options.insert("mode".to_owned(), "explicit".into());
        let native = config
            .params
            .as_ref()
            .and_then(|params| params.get("prompt_cache_options"));
        if let Some(JsonValue::Object(native)) = native {
            options.extend(native.clone());
        }
        body.insert("prompt_cache_options".to_owned(), JsonValue::Object(options));
    }

    apply_cache_config(&mut body, cache_config, request.agent_metadata.as_ref(), cache_points);
    body
}

/// Adds `reasoning.encrypted_content` to a stateless request's `include`; an explicit `null` in
/// `params` opts out of it and sends no `include`.
fn include_encrypted_reasoning(body: &mut JsonObject) {
    match body.get_mut("include") {
        Some(JsonValue::Null) => {
            body.remove("include");
        }
        Some(JsonValue::Array(include)) => {
            if !include.iter().any(|value| value.as_str() == Some(ENCRYPTED_REASONING)) {
                include.push(ENCRYPTED_REASONING.into());
            }
        }
        Some(_) => {}
        None => {
            body.insert("include".to_owned(), json!([ENCRYPTED_REASONING]));
        }
    }
}

/// The request without its replayed reasoning, when the endpoint rejected it with a 400 that names
/// the reasoning; otherwise `None`.
pub(super) fn without_rejected_reasoning(body: &JsonObject, error: &HttpError) -> Option<JsonObject> {
    let input = body.get("input").and_then(JsonValue::as_array)?;
    if error.status_code() != Some(400) || !input.iter().any(is_replayed_item) {
        return None;
    }
    let message = error.message().to_lowercase();
    if !message.contains("reasoning") && !message.contains("encrypted") {
        return None;
    }
    let mut retry = body.clone();
    let kept: Vec<JsonValue> = input.iter().filter(|item| !is_replayed_item(item)).cloned().collect();
    retry.insert("input".to_owned(), JsonValue::Array(kept));
    Some(retry)
}

fn format_tool_choice(choice: &ToolChoice) -> JsonValue {
    match choice {
        ToolChoice::Auto => "auto".into(),
        ToolChoice::Any => "required".into(),
        ToolChoice::Tool { name } => json!({"type": "function", "name": name}),
    }
}

/// The `instructions`: a string system prompt as is, or its text blocks joined.
fn format_instructions(system_prompt: Option<&SystemPrompt>) -> Option<String> {
    match system_prompt? {
        SystemPrompt::Text(text) => Some(text.clone()),
        SystemPrompt::Blocks(blocks) => {
            let texts: Vec<&str> = blocks
                .iter()
                .filter_map(|block| match block {
                    SystemContentBlock::Text(text) => Some(text.text.as_str()),
                    _ => None,
                })
                .collect();
            (!texts.is_empty()).then(|| texts.concat())
        }
    }
}

/// Formats messages with a cache checkpoint on the last input part of each durable user message.
///
/// The final user message's last `dynamic_trailing_blocks` blocks are temporary: they go after the
/// checkpoint and after any tool outputs, so a changing injection never shifts the cached prefix.
/// Returns the input and whether `prompt_cache_options.mode` defaults to explicit, which needs a
/// checkpoint or a temporary suffix.
fn format_cacheable_messages(
    messages: &[(Role, &[ContentBlock])],
    dynamic_trailing_blocks: usize,
    messages_ttl: Option<&CacheSectionSetting>,
    reasoning_model_id: Option<&str>,
) -> (Vec<JsonValue>, bool) {
    let ttl = match messages_ttl {
        Some(CacheSectionSetting::Ttl(ttl)) if is_cache_lifetime(ttl) => Some(ttl.as_str()),
        _ => None,
    };
    let mut breakpoint = JsonObject::new();
    breakpoint.insert("mode".to_owned(), "explicit".into());
    if let Some(ttl) = ttl {
        breakpoint.insert("ttl".to_owned(), ttl.into());
    }
    let mut input = Vec::new();
    let mut has_checkpoints = false;
    for (index, (role, content)) in messages.iter().enumerate() {
        let is_latest_user = *role == Role::User && index + 1 == messages.len();
        let dynamic_count = if is_latest_user { dynamic_trailing_blocks } else { 0 };
        let boundary = content.len().saturating_sub(dynamic_count);
        let mut items = format_messages(&[(*role, &content[..boundary])], reasoning_model_id);
        normalize_tool_outputs(&mut items);
        if *role == Role::User
            && let Some(part) = last_cacheable_part(&mut items)
        {
            part.insert(
                "prompt_cache_breakpoint".to_owned(),
                JsonValue::Object(breakpoint.clone()),
            );
            has_checkpoints = true;
        }
        if dynamic_count > 0 {
            let mut tail = format_messages(&[(Role::User, &content[boundary..])], reasoning_model_id);
            normalize_tool_outputs(&mut tail);
            append_dynamic_content(&mut items, tail);
        }
        input.extend(items);
    }
    (input, has_checkpoints || dynamic_trailing_blocks > 0)
}

/// Sends text tool outputs as one `input_text` block, so they can carry a checkpoint and replay
/// identically. An empty output stays a string: an empty text block makes no checkpoint.
fn normalize_tool_outputs(items: &mut [JsonValue]) {
    for item in items {
        if item.get("type").and_then(JsonValue::as_str) != Some("function_call_output") {
            continue;
        }
        let Some(output) = non_empty_str(item, "output").map(str::to_owned) else {
            continue;
        };
        item["output"] = json!([{"type": "input_text", "text": output}]);
    }
}

/// The final text, image or file part of formatted durable user input.
fn last_cacheable_part(items: &mut [JsonValue]) -> Option<&mut JsonObject> {
    items
        .iter_mut()
        .rev()
        .filter_map(|item| {
            let key = if item.get("type").and_then(JsonValue::as_str) == Some("function_call_output") {
                "output"
            } else {
                "content"
            };
            item.get_mut(key).and_then(JsonValue::as_array_mut)
        })
        .flat_map(|parts| parts.iter_mut().rev())
        .filter_map(JsonValue::as_object_mut)
        .find(|part| {
            part.get("type")
                .and_then(JsonValue::as_str)
                .is_some_and(|kind| CACHEABLE_INPUT_TYPES.contains(&kind))
        })
}

/// Merges temporary content into the durable user message; after tool outputs it becomes its own
/// message.
fn append_dynamic_content(items: &mut Vec<JsonValue>, mut tail: Vec<JsonValue>) {
    let both_messages = matches!(
        (items.last(), tail.first()),
        (Some(last), Some(first)) if last.get("role").is_some() && first.get("role").is_some()
    );
    if both_messages {
        let first = tail.remove(0);
        let parts = first
            .get("content")
            .and_then(JsonValue::as_array)
            .cloned()
            .unwrap_or_default();
        if let Some(content) = items
            .last_mut()
            .and_then(|last| last.get_mut("content"))
            .and_then(JsonValue::as_array_mut)
        {
            content.extend(parts);
        }
    }
    items.extend(tail);
}

/// Formats messages as Responses input items: text and media grouped per message, and each tool
/// call and each tool result as its own item. Reasoning this adapter captured from
/// `reasoning_model_id` goes ahead of the rest as `reasoning` items; other reasoning, or all of it
/// when `reasoning_model_id` is `None`, is dropped.
fn format_messages(messages: &[(Role, &[ContentBlock])], reasoning_model_id: Option<&str>) -> Vec<JsonValue> {
    let mut input = Vec::new();
    for (role, content) in messages {
        let is_assistant = *role == Role::Assistant;
        let text_type = if is_assistant { "output_text" } else { "input_text" };
        let mut reasoning_items = Vec::new();
        let mut content_items = Vec::new();
        let mut tool_calls = Vec::new();
        let mut tool_results = Vec::new();
        for block in *content {
            match block {
                ContentBlock::Text(text) => content_items.push(json!({"type": text_type, "text": text.text})),
                ContentBlock::Image(image) => content_items.extend(format_image_input(image)),
                ContentBlock::Document(document) => content_items.extend(format_document_input(document)),
                ContentBlock::Citations(citations) => content_items.extend(
                    citations
                        .content
                        .iter()
                        .map(|content| json!({"type": text_type, "text": content.text})),
                ),
                ContentBlock::ToolUse(tool_use) => tool_calls.push(object([
                    ("type", "function_call".into()),
                    ("call_id", tool_use.tool_use_id.clone().into()),
                    ("name", tool_use.name.clone().into()),
                    ("arguments", json_string(&tool_use.input).unwrap_or_default().into()),
                ])),
                ContentBlock::ToolResult(result) => tool_results.push(object([
                    ("type", "function_call_output".into()),
                    ("call_id", result.tool_use_id.clone().into()),
                    ("output", format_tool_result_output(result)),
                ])),
                ContentBlock::Reasoning(reasoning) => match format_reasoning_item(reasoning, reasoning_model_id) {
                    Some(item) => reasoning_items.push(item),
                    None => tracing::warn!(
                        "block_type=<reasoningBlock> | reasoning from another provider or model cannot be replayed to the responses api | skipping"
                    ),
                },
                ContentBlock::Unknown(_) => {}
                block => tracing::warn!(
                    "block_type=<{}> | unsupported content type in responses api message formatting | skipping",
                    block_type(block)
                ),
            }
        }
        input.extend(followed_reasoning(reasoning_items, &content_items, &tool_calls));
        // A tool output follows its call directly, ahead of any user text in the same message.
        input.extend(tool_results);
        if !content_items.is_empty() {
            if is_assistant {
                input.extend(assistant_history(&content_items));
            } else {
                input.push(json!({"role": "user", "content": content_items}));
            }
        }
        input.extend(tool_calls);
    }
    input
}

/// A turn's reasoning items, when the turn also holds the output they produced: a message or a
/// function call. A reasoning item without one is rejected by the API, so they are dropped.
fn followed_reasoning(
    reasoning_items: Vec<JsonValue>,
    content_items: &[JsonValue],
    tool_calls: &[JsonValue],
) -> Vec<JsonValue> {
    let is_output_text = |item: &JsonValue| {
        item.get("type").and_then(JsonValue::as_str) == Some("output_text") && is_truthy(item.get("text"))
    };
    if reasoning_items.is_empty() || !tool_calls.is_empty() || content_items.iter().any(is_output_text) {
        return reasoning_items;
    }
    tracing::warn!(
        "count=<{}> | reasoning without a message or tool call in its turn cannot be replayed to the responses api | skipping",
        reasoning_items.len()
    );
    Vec::new()
}

/// The `reasoning` input item for a block this adapter captured from `model_id`.
fn format_reasoning_item(block: &ReasoningBlock, model_id: Option<&str>) -> Option<JsonValue> {
    let provider_data = block.provider_data.as_ref()?;
    if provider_data.provider != REASONING_PROVIDER || Some(provider_data.model_id.as_str()) != model_id {
        return None;
    }
    let data = &provider_data.data;
    if let Some(timing) = data
        .get("type")
        .and_then(JsonValue::as_str)
        .and_then(|item_type| timing_item(data, item_type))
    {
        return Some(JsonValue::Object(timing));
    }
    // A fixed key order keeps the replayed prefix byte-identical across requests, so it stays cached.
    let mut item = JsonObject::new();
    item.insert("type".to_owned(), "reasoning".into());
    let summary = data.get("summary").filter(|summary| !summary.is_null());
    item.insert("summary".to_owned(), summary.cloned().unwrap_or_else(|| json!([])));
    for key in ["id", "content", "encrypted_content"] {
        if let Some(value) = data.get(key) {
            item.insert(key.to_owned(), value.clone());
        }
    }
    Some(JsonValue::Object(item))
}

/// Assistant history as the string message form, the only assistant input shape without the
/// output metadata (ids, status, annotations) the history no longer holds; other content is
/// dropped with a warning.
fn assistant_history(content_items: &[JsonValue]) -> Option<JsonValue> {
    let item_type = |item: &JsonValue| {
        item.get("type")
            .and_then(JsonValue::as_str)
            .unwrap_or_default()
            .to_owned()
    };
    let dropped: Vec<String> = content_items
        .iter()
        .map(item_type)
        .filter(|kind| kind != "output_text")
        .collect();
    if !dropped.is_empty() {
        tracing::warn!(
            "content_type=<{}> | non-text assistant history content has no valid responses api input shape | dropping",
            dropped.join(", ")
        );
    }
    let text = content_items
        .iter()
        .filter(|item| item_type(item) == "output_text")
        .filter_map(|item| item.get("text").and_then(JsonValue::as_str))
        .collect::<Vec<_>>()
        .join("\n");
    (!text.is_empty()).then(|| json!({"role": "assistant", "content": text}))
}

fn format_image_input(image: &ImageBlock) -> Option<JsonValue> {
    let url = image_data_url(image)?;
    let mut input_image = json!({"type": "input_image", "image_url": url});
    if let Some(detail) = image.detail {
        input_image["detail"] = json!(detail);
    }
    Some(input_image)
}

fn input_file(document: &DocumentBlock, bytes: &[u8]) -> JsonValue {
    json!({
        "type": "input_file",
        "file_data": data_url(&wire_name(document.format), "application", bytes),
        "filename": document.name,
    })
}

fn format_document_input(document: &DocumentBlock) -> Option<JsonValue> {
    if let DocumentSource::Bytes(bytes) = &document.source {
        return Some(input_file(document, bytes));
    }
    tracing::warn!(
        "source_type=<{}> | only byte source documents supported in responses api",
        document_source_type(&document.source)
    );
    None
}

/// A tool result's `function_call_output.output`: the texts joined by
/// newlines, or the content-item array when the result carries an image or a document.
fn format_tool_result_output(result: &ToolResultBlock) -> JsonValue {
    let mut parts = Vec::new();
    let mut texts = Vec::new();
    let mut has_media = false;
    for content in &result.content {
        match content {
            ToolResultContent::Text(text) => {
                texts.push(text.text.clone());
                parts.push(json!({"type": "input_text", "text": text.text}));
            }
            ToolResultContent::Json(json) => {
                let text = json_string(&json.json).unwrap_or_else(|| "[JSON serialization error]".to_owned());
                parts.push(json!({"type": "input_text", "text": text}));
                texts.push(text);
            }
            ToolResultContent::Image(image) => {
                if let Some(input_image) = format_image_input(image) {
                    has_media = true;
                    parts.push(input_image);
                }
            }
            ToolResultContent::Document(document) => match &document.source {
                DocumentSource::Bytes(bytes) => {
                    has_media = true;
                    parts.push(input_file(document, bytes));
                }
                source => tracing::warn!(
                    "source_type=<{}> | only byte source documents supported in responses api tool results",
                    document_source_type(source)
                ),
            },
            ToolResultContent::Unknown(_) => {}
            other => tracing::warn!(
                "block_type=<{}> | unsupported tool result content type for responses api",
                tool_result_content_type(other)
            ),
        }
    }
    if has_media {
        return JsonValue::Array(parts);
    }
    let text = texts.join("\n");
    match result.status {
        ToolResultStatus::Error => format!("[ERROR] {text}").into(),
        _ => text.into(),
    }
}

/// The kind of the open content block, so a switch closes it and opens another.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DataType {
    Text,
    Reasoning,
    Citations,
}

#[derive(Debug, Clone)]
struct ToolCall {
    name: String,
    arguments: String,
    call_id: String,
}

/// Stream state of the Responses adapter (`ResponsesStreamState`).
#[derive(Debug)]
pub(super) struct ResponsesStreamState {
    data_type: Option<DataType>,
    /// The model whose reasoning items are captured for replay; `None` captures none.
    reasoning_model_id: Option<String>,
    /// Ids of the reasoning items already captured, so the terminal output only adds the rest.
    captured_reasoning: HashSet<String>,
    /// Function calls by item id, in the order they were added.
    tool_calls: IndexMap<String, ToolCall>,
    final_usage: Option<Usage>,
    stop_reason: StopReason,
}

impl Default for ResponsesStreamState {
    fn default() -> Self {
        Self::new(None)
    }
}

impl ResponsesStreamState {
    /// The state of a stream that captures the reasoning items of `reasoning_model_id` for replay.
    pub(super) fn new(reasoning_model_id: Option<String>) -> Self {
        Self {
            data_type: None,
            reasoning_model_id,
            captured_reasoning: HashSet::new(),
            tool_calls: IndexMap::new(),
            final_usage: None,
            stop_reason: StopReason::EndTurn,
        }
    }
}

/// A failed response or an `error` event: the message, or the fallback text, and the error code.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub(super) struct ResponsesStreamError {
    pub(super) message: String,
    pub(super) code: Option<String>,
}

impl ResponsesStreamError {
    fn new(error: Option<&JsonValue>) -> Self {
        let field = |key| error.and_then(|error| non_empty_str(error, key)).map(str::to_owned);
        Self {
            message: field("message").unwrap_or_else(|| RESPONSE_FAILED_MESSAGE.to_owned()),
            code: field("code"),
        }
    }
}

/// The usage of a response, with prompt-cache reads and writes.
fn map_usage(usage: &JsonValue) -> Usage {
    let count = |key| token_count(usage.get(key)).unwrap_or_default();
    let mut mapped = Usage::new(count("input_tokens"), count("output_tokens"), count("total_tokens"));
    let details = usage.get("input_tokens_details");
    if let Some(cached) = positive_count(details.and_then(|details| details.get("cached_tokens"))) {
        mapped = mapped.with_cache_read_input_tokens(cached);
    }
    if let Some(written) = positive_count(details.and_then(|details| details.get("cache_write_tokens"))) {
        mapped = mapped.with_cache_write_input_tokens(written);
    }
    mapped
}

fn switch_content(next: DataType, state: &mut ResponsesStreamState, events: &mut Vec<ModelStreamEvent>) {
    if state.data_type == Some(next) {
        return;
    }
    if state.data_type.is_some() {
        events.push(ModelContentBlockStopEvent::new().into());
    }
    events.push(ModelContentBlockStartEvent::new().into());
    state.data_type = Some(next);
}

/// Maps one Responses stream event to SDK events. With `stateful`,
/// stores the response id in `model_state`.
pub(super) fn map_responses_event(
    event: &JsonValue,
    state: &mut ResponsesStreamState,
    stateful: bool,
    model_state: &StateStore,
) -> Result<Vec<ModelStreamEvent>, ResponsesStreamError> {
    let mut events = Vec::new();
    let delta_text = || event.get("delta").and_then(JsonValue::as_str).unwrap_or_default();
    match event.get("type").and_then(JsonValue::as_str).unwrap_or_default() {
        "response.created" => {
            let response_id = event.get("response").and_then(|response| response.get("id"));
            if stateful && let Some(response_id) = response_id {
                let _ = model_state.set(RESPONSE_ID_KEY, response_id);
            }
            events.push(ModelMessageStartEvent::new(Role::Assistant).into());
        }
        "response.output_text.delta" => {
            switch_content(DataType::Text, state, &mut events);
            events.push(ModelContentBlockDeltaEvent::new(TextDelta::new(delta_text())).into());
        }
        "response.reasoning_text.delta" | "response.reasoning_summary_text.delta" => {
            switch_content(DataType::Reasoning, state, &mut events);
            let delta = ReasoningContentDelta::new().with_text(delta_text());
            events.push(ModelContentBlockDeltaEvent::new(delta).into());
        }
        // The reasoning_text variant some OpenAI-compatible servers stream.
        "response.reasoning.delta" => {
            if let Some(text) = event.get("delta").and_then(JsonValue::as_str) {
                switch_content(DataType::Reasoning, state, &mut events);
                let delta = ReasoningContentDelta::new().with_text(text);
                events.push(ModelContentBlockDeltaEvent::new(delta).into());
            }
        }
        "response.output_item.done" => capture_reasoning(event.get("item").into_iter(), state, &mut events),
        "response.output_text.annotation.added" => map_annotation(event.get("annotation"), state, &mut events),
        "response.output_item.added" => add_function_call(event.get("item"), state),
        "response.function_call_arguments.delta" => {
            if let Some(call) = item_call(event, state) {
                call.arguments.push_str(delta_text());
            }
        }
        "response.function_call_arguments.done" => {
            let arguments = event
                .get("arguments")
                .and_then(JsonValue::as_str)
                .unwrap_or_default()
                .to_owned();
            if let Some(call) = item_call(event, state) {
                call.arguments = arguments;
            }
        }
        "response.incomplete" => {
            let response = event.get("response");
            record_usage(response, state);
            let reason = response
                .and_then(|response| response.get("incomplete_details"))
                .and_then(|details| details.get("reason"))
                .and_then(JsonValue::as_str);
            match reason {
                Some("max_output_tokens") => state.stop_reason = StopReason::MaxTokens,
                Some("content_filter") => state.stop_reason = StopReason::ContentFiltered,
                Some(DEADLINE_EXCEEDED) => {
                    return Err(ResponsesStreamError {
                        message: DEADLINE_EXCEEDED_MESSAGE.to_owned(),
                        code: Some(DEADLINE_EXCEEDED.to_owned()),
                    });
                }
                _ => {}
            }
            capture_reasoning(response_output(response), state, &mut events);
        }
        "response.failed" => {
            let error = event.get("response").and_then(|response| response.get("error"));
            return Err(ResponsesStreamError::new(error.filter(|error| error.is_object())));
        }
        "error" => return Err(ResponsesStreamError::new(Some(event))),
        "response.completed" => {
            let response = event.get("response");
            record_usage(response, state);
            capture_reasoning(response_output(response), state, &mut events);
        }
        _ => {}
    }
    Ok(events)
}

/// The output items of a terminal response.
fn response_output(response: Option<&JsonValue>) -> impl Iterator<Item = &JsonValue> {
    response
        .and_then(|response| response.get("output"))
        .and_then(JsonValue::as_array)
        .into_iter()
        .flatten()
}

/// Emits each new reasoning output item as its own reasoning block, carrying what replaying it
/// needs. Reasoning text already streamed into the open reasoning block stays there; an item whose
/// text was not streamed gets it from its `content` or `summary`.
fn capture_reasoning<'a>(
    items: impl Iterator<Item = &'a JsonValue>,
    state: &mut ResponsesStreamState,
    events: &mut Vec<ModelStreamEvent>,
) {
    let Some(model_id) = state.reasoning_model_id.clone() else {
        return;
    };
    for item in items {
        if !is_replayed_item(item) {
            continue;
        }
        let id = item.get("id").and_then(JsonValue::as_str);
        if id.is_some_and(|id| state.captured_reasoning.contains(id)) {
            continue;
        }
        if let Some(id) = id.filter(|id| !id.is_empty()) {
            state.captured_reasoning.insert(id.to_owned());
        }
        let timing = item.as_object().zip(item.get("type").and_then(JsonValue::as_str));
        match timing.and_then(|(source, item_type)| timing_item(source, item_type)) {
            Some(timing) => capture_timing_item(timing, &model_id, state, events),
            None => capture_reasoning_item(item, &model_id, state, events),
        }
    }
}

fn capture_timing_item(
    timing: JsonObject,
    model_id: &str,
    state: &mut ResponsesStreamState,
    events: &mut Vec<ModelStreamEvent>,
) {
    if state.data_type.take().is_some() {
        events.push(ModelContentBlockStopEvent::new().into());
    }
    events.push(ModelContentBlockStartEvent::new().into());
    let provider_data = ReasoningProviderData::new(REASONING_PROVIDER, model_id, timing);
    let delta = ReasoningContentDelta::new().with_provider_data(provider_data);
    events.push(ModelContentBlockDeltaEvent::new(delta).into());
    events.push(ModelContentBlockStopEvent::new().into());
}

fn capture_reasoning_item(
    item: &JsonValue,
    model_id: &str,
    state: &mut ResponsesStreamState,
    events: &mut Vec<ModelStreamEvent>,
) {
    let mut data = JsonObject::new();
    for key in REASONING_FIELDS {
        let value = item.get(key);
        let empty_list = value.and_then(JsonValue::as_array).is_some_and(Vec::is_empty);
        if let Some(value) = value.filter(|value| is_truthy(Some(value)) && !empty_list) {
            data.insert(key.to_owned(), value.clone());
        }
    }
    let text = reasoning_item_text(item);
    let replayable = data.contains_key("content") || data.contains_key("encrypted_content");
    if state.data_type != Some(DataType::Reasoning) {
        if text.is_empty() && !replayable {
            return;
        }
        switch_content(DataType::Reasoning, state, events);
        if !text.is_empty() {
            events.push(ModelContentBlockDeltaEvent::new(ReasoningContentDelta::new().with_text(text)).into());
        }
    }
    if replayable {
        let provider_data = ReasoningProviderData::new(REASONING_PROVIDER, model_id, data);
        let delta = ReasoningContentDelta::new().with_provider_data(provider_data);
        events.push(ModelContentBlockDeltaEvent::new(delta).into());
    }
    events.push(ModelContentBlockStopEvent::new().into());
    state.data_type = None;
}

/// A reasoning item's text: its `content` parts, else its `summary` parts, joined by newlines.
fn reasoning_item_text(item: &JsonValue) -> String {
    let parts = |key| {
        item.get(key)
            .and_then(JsonValue::as_array)
            .filter(|parts| !parts.is_empty())
    };
    parts("content")
        .or_else(|| parts("summary"))
        .map(|parts| {
            parts
                .iter()
                .map(|part| part.get("text").and_then(JsonValue::as_str).unwrap_or_default())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

fn record_usage(response: Option<&JsonValue>, state: &mut ResponsesStreamState) {
    let usage = response
        .and_then(|response| response.get("usage"))
        .filter(|usage| usage.is_object());
    if let Some(usage) = usage {
        state.final_usage = Some(map_usage(usage));
    }
}

fn item_call<'a>(event: &JsonValue, state: &'a mut ResponsesStreamState) -> Option<&'a mut ToolCall> {
    let item_id = event.get("item_id").and_then(JsonValue::as_str)?;
    state.tool_calls.get_mut(item_id)
}

fn add_function_call(item: Option<&JsonValue>, state: &mut ResponsesStreamState) {
    let Some(item) = item.filter(|item| item.get("type").and_then(JsonValue::as_str) == Some("function_call")) else {
        return;
    };
    let text = |key| item.get(key).and_then(JsonValue::as_str).unwrap_or_default().to_owned();
    let (call_id, name) = (text("call_id"), text("name"));
    // The item id keys the argument events; a missing one would let distinct calls share a key.
    let Some(item_id) = non_empty_str(item, "id") else {
        tracing::warn!("call_id=<{call_id}> name=<{name}> | function_call event missing item id — skipping");
        return;
    };
    state.tool_calls.insert(
        item_id.to_owned(),
        ToolCall {
            name,
            arguments: String::new(),
            call_id,
        },
    );
}

fn map_annotation(
    annotation: Option<&JsonValue>,
    state: &mut ResponsesStreamState,
    events: &mut Vec<ModelStreamEvent>,
) {
    let text = |key| {
        annotation
            .and_then(|annotation| annotation.get(key))
            .and_then(JsonValue::as_str)
            .unwrap_or_default()
            .to_owned()
    };
    let kind = text("type");
    if kind != "url_citation" {
        tracing::warn!("annotation_type=<{kind}> | unsupported annotation type in responses api");
        return;
    }
    // Text and a citation in one open block would lose the text when the block closes, so the
    // citation gets its own block.
    switch_content(DataType::Citations, state, events);
    let url = text("url");
    let citation = Citation::new(WebLocation::new(url.clone()), url, Vec::new(), text("title"));
    let delta = CitationsDelta::new(vec![citation], vec![CitationGeneratedContent::new(text("cited_text"))]);
    events.push(ModelContentBlockDeltaEvent::new(delta).into());
}

/// The closing events of a Responses stream: closes an open block,
/// emits the function calls, the usage and the stop event.
pub(super) fn finalize_responses_stream(state: ResponsesStreamState) -> Vec<ModelStreamEvent> {
    let mut events = Vec::new();
    if state.data_type.is_some() {
        events.push(ModelContentBlockStopEvent::new().into());
    }
    let has_tool_calls = !state.tool_calls.is_empty();
    for call in state.tool_calls.into_values() {
        events.push(
            ModelContentBlockStartEvent::new()
                .with_start(ToolUseStart::new(call.name, call.call_id))
                .into(),
        );
        events.push(ModelContentBlockDeltaEvent::new(ToolUseInputDelta::new(call.arguments)).into());
        events.push(ModelContentBlockStopEvent::new().into());
    }
    // A function call in flight at max_output_tokens has truncated arguments, so maxTokens wins.
    let stop_reason = if has_tool_calls && state.stop_reason != StopReason::MaxTokens {
        StopReason::ToolUse
    } else {
        state.stop_reason
    };
    if let Some(usage) = state.final_usage {
        events.push(ModelMetadataEvent::new().with_usage(usage).into());
    }
    events.push(ModelMessageStopEvent::new(stop_reason).into());
    events
}
