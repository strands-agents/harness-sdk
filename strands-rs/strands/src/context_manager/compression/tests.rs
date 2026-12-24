//! Tests for the context compression helpers, message pinning and the token-usage middleware.

use std::sync::Arc;

use serde_json::json;

use super::context_compression::{
    DEFAULT_SUMMARIZATION_PROMPT, MessageTypeFilter, adjust_split_point_for_tool_pairs, as_user_summary,
    find_valid_trim_point, generate_summary, matches_message_type,
};
use super::pin_message::{is_pinned, pin_message, unpin_message};
use super::token_usage::add_token_usage;
use crate::agent::InvocationState;
use crate::error::{Error, Result};
use crate::middleware::InvokeModelContext;
use crate::models::BaseModelConfig;
use crate::models::Model;
use crate::models::streaming::Usage;
use crate::testing::{MockModel, MockTurn, test_agent};
use crate::types::{
    Citation, CitationGeneratedContent, CitationsBlock, ContentBlock, Message, MessageMetadata, ReasoningBlock, Role,
    SystemPrompt, ToolResultBlock, ToolResultContent, ToolUseBlock,
};

// --- fixtures -----------------------------------------------------------------------------------

fn text(role: Role, text: &str) -> Message {
    Message::new(role, vec![ContentBlock::text(text)])
}

fn user(value: &str) -> Message {
    text(Role::User, value)
}

fn assistant(value: &str) -> Message {
    text(Role::Assistant, value)
}

fn tool_use(name: &str, id: &str) -> Message {
    Message::new(Role::Assistant, vec![ToolUseBlock::new(name, id, json!({})).into()])
}

fn tool_result(id: &str, value: &str) -> Message {
    Message::new(
        Role::User,
        vec![ContentBlock::ToolResult(ToolResultBlock::success(
            id,
            vec![ToolResultContent::text(value)],
        ))],
    )
}

fn alternating(count: usize) -> Vec<Message> {
    (0..count)
        .map(|index| {
            let role = if index % 2 == 0 { Role::User } else { Role::Assistant };
            text(role, &format!("Message {}", index + 1))
        })
        .collect()
}

fn model() -> Arc<dyn Model> {
    Arc::new(MockModel::new())
}

fn model_with_limit(limit: u64) -> Arc<dyn Model> {
    let model = MockModel::new();
    model
        .update_config(BaseModelConfig {
            context_window_limit: Some(limit),
            ..Default::default()
        })
        .unwrap();
    Arc::new(model)
}

// --- context compression helpers ----------------------------------------------------------------

#[test]
fn returns_split_point_when_message_is_plain_text() {
    assert_eq!(adjust_split_point_for_tool_pairs(&alternating(4), 1).unwrap(), 1);
}

#[test]
fn skips_tool_result_messages() {
    let messages = vec![user("a"), tool_result("x", "r"), user("b")];
    assert_eq!(adjust_split_point_for_tool_pairs(&messages, 1).unwrap(), 2);
}

#[test]
fn skips_tool_use_without_following_tool_result() {
    let messages = vec![user("a"), tool_use("t", "x"), assistant("b")];
    assert_eq!(adjust_split_point_for_tool_pairs(&messages, 1).unwrap(), 2);
}

#[test]
fn accepts_tool_use_when_followed_by_tool_result() {
    let messages = vec![user("a"), tool_use("t", "x"), tool_result("x", "r")];
    assert_eq!(adjust_split_point_for_tool_pairs(&messages, 1).unwrap(), 1);
}

#[test]
fn skips_multiple_consecutive_tool_results() {
    let messages = vec![user("a"), tool_result("x", "r"), tool_result("y", "r"), user("b")];
    assert_eq!(adjust_split_point_for_tool_pairs(&messages, 1).unwrap(), 3);
}

#[test]
fn throws_when_no_valid_split_point_exists_in_the_helper() {
    let messages = vec![user("a"), tool_result("x", "r")];
    assert_eq!(
        adjust_split_point_for_tool_pairs(&messages, 1).unwrap_err().to_string(),
        "Unable to find valid split point for summarization"
    );
}

#[test]
fn returns_split_point_as_is_when_it_equals_messages_length() {
    assert_eq!(adjust_split_point_for_tool_pairs(&alternating(2), 2).unwrap(), 2);
}

#[test]
fn returns_split_point_as_is_when_it_exceeds_messages_length() {
    assert_eq!(adjust_split_point_for_tool_pairs(&alternating(2), 5).unwrap(), 5);
}

#[test]
fn finds_plain_user_message() {
    assert_eq!(find_valid_trim_point(&alternating(4), 0), 0);
}

#[test]
fn skips_non_user_messages() {
    assert_eq!(find_valid_trim_point(&alternating(4), 1), 2);
}

#[test]
fn skips_tool_result_user_messages() {
    let messages = vec![tool_result("x", "r"), user("b")];
    assert_eq!(find_valid_trim_point(&messages, 0), 1);
}

#[test]
fn returns_messages_length_when_no_valid_point_found() {
    let messages = vec![assistant("a"), tool_result("x", "r")];
    assert_eq!(find_valid_trim_point(&messages, 0), 2);
}

#[test]
fn respects_start_index() {
    assert_eq!(find_valid_trim_point(&alternating(6), 3), 4);
}

#[test]
fn returns_0_for_empty_messages() {
    assert_eq!(find_valid_trim_point(&[], 0), 0);
}

#[test]
fn all_always_matches() {
    assert!(matches_message_type(&user("a"), MessageTypeFilter::All));
    assert!(matches_message_type(&tool_use("t", "x"), MessageTypeFilter::All));
}

#[test]
fn tools_matches_tool_messages() {
    assert!(matches_message_type(&tool_use("t", "x"), MessageTypeFilter::Tools));
    assert!(matches_message_type(&tool_result("x", "r"), MessageTypeFilter::Tools));
}

#[test]
fn tools_does_not_match_plain_text() {
    assert!(!matches_message_type(&user("a"), MessageTypeFilter::Tools));
}

#[test]
fn messages_matches_plain_text() {
    assert!(matches_message_type(&user("a"), MessageTypeFilter::Messages));
}

#[test]
fn messages_does_not_match_tool_messages() {
    assert!(!matches_message_type(&tool_use("t", "x"), MessageTypeFilter::Messages));
}

async fn summary_with(model: &MockModel, prompt: Option<&str>) -> Result<Message> {
    let model: Arc<dyn Model> = Arc::new(model.clone());
    generate_summary(&alternating(2), &model, prompt, None).await
}

#[tokio::test]
async fn returns_a_user_role_message() {
    let model = MockModel::new().with_turn("Summary");
    let summary = summary_with(&model, None).await.unwrap();
    assert_eq!(summary.role, Role::User);
    assert_eq!(summary.text(), "Summary");
}

#[tokio::test]
async fn passes_the_default_system_prompt() {
    let model = MockModel::new().with_turn("Summary");
    summary_with(&model, None).await.unwrap();
    assert_eq!(
        model.requests()[0].system_prompt,
        Some(SystemPrompt::from(DEFAULT_SUMMARIZATION_PROMPT))
    );
    assert!(DEFAULT_SUMMARIZATION_PROMPT.starts_with(
        "You are a conversation summarizer. Provide a concise summary of the conversation history.\n\nFormat Requirements:"
    ));
}

#[tokio::test]
async fn passes_a_custom_system_prompt() {
    let model = MockModel::new().with_turn("Summary");
    summary_with(&model, Some("Custom")).await.unwrap();
    assert_eq!(model.requests()[0].system_prompt, Some(SystemPrompt::from("Custom")));
}

#[tokio::test]
async fn appends_summarization_request_message() {
    let model = MockModel::new().with_turn("Summary");
    summary_with(&model, None).await.unwrap();
    let messages = &model.requests()[0].messages;
    assert_eq!(messages.len(), 3);
    assert_eq!(messages[2].role, Role::User);
    assert_eq!(messages[2].text(), "Please summarize this conversation.");
}

#[tokio::test]
async fn does_not_mutate_original_messages() {
    let model: Arc<dyn Model> = Arc::new(MockModel::new().with_turn("Summary"));
    let messages = alternating(2);
    generate_summary(&messages, &model, None, None).await.unwrap();
    assert_eq!(messages.len(), 2);
}

#[tokio::test]
async fn throws_if_model_returns_no_response() {
    let model = MockModel::new().with_turn(MockTurn::error(|| Error::other("no response")));
    assert!(summary_with(&model, None).await.is_err());
}

#[tokio::test]
async fn drops_reasoning_blocks_from_the_summary() {
    let model = MockModel::new().with_turn(MockTurn::content([
        ContentBlock::Reasoning(ReasoningBlock::new().with_text("thinking")),
        ContentBlock::text("Summary"),
    ]));
    let summary = summary_with(&model, None).await.unwrap();
    assert_eq!(summary.content, [ContentBlock::text("Summary")]);
}

#[test]
fn keeps_only_text_blocks() {
    let reply = Message::new(
        Role::Assistant,
        vec![
            ContentBlock::Reasoning(ReasoningBlock::new().with_text("thinking")),
            ContentBlock::text("Part one"),
            ToolUseBlock::new("t", "x", json!({})).into(),
            ContentBlock::text("Part two"),
        ],
    );
    let summary = as_user_summary(&reply).unwrap();
    assert_eq!(summary.role, Role::User);
    assert_eq!(
        summary.content,
        [ContentBlock::text("Part one"), ContentBlock::text("Part two")]
    );
}

fn citations(texts: &[&str]) -> ContentBlock {
    ContentBlock::Citations(CitationsBlock::new(
        Vec::<Citation>::new(),
        texts.iter().map(|text| CitationGeneratedContent::new(*text)).collect(),
    ))
}

#[test]
fn unwraps_text_from_citations_blocks() {
    let reply = Message::new(Role::Assistant, vec![citations(&["Cited one", "Cited two"])]);
    assert_eq!(
        as_user_summary(&reply).unwrap().content,
        [ContentBlock::text("Cited one"), ContentBlock::text("Cited two")]
    );
}

#[test]
fn skips_blank_cited_text() {
    let reply = Message::new(Role::Assistant, vec![citations(&["", "Kept"])]);
    assert_eq!(as_user_summary(&reply).unwrap().content, [ContentBlock::text("Kept")]);
}

#[test]
fn throws_when_the_reply_has_no_text() {
    let reply = Message::new(Role::Assistant, vec![ToolUseBlock::new("t", "x", json!({})).into()]);
    assert_eq!(
        as_user_summary(&reply).unwrap_err().to_string(),
        "Failed to generate summary: model response contained no text"
    );
}

// --- pinning ------------------------------------------------------------------------------------

fn with_custom(custom: serde_json::Value) -> Message {
    let mut message = user("a");
    let mut metadata = MessageMetadata::new();
    metadata.custom = match custom {
        serde_json::Value::Object(custom) => Some(custom),
        _ => None,
    };
    message.metadata = Some(metadata);
    message
}

#[test]
fn returns_false_for_message_without_metadata() {
    assert!(!is_pinned(&[user("a")], 0));
}

#[test]
fn returns_false_for_message_with_empty_custom() {
    assert!(!is_pinned(&[with_custom(json!({}))], 0));
}

#[test]
fn returns_true_for_message_with_custom_pinned_true() {
    assert!(is_pinned(&[with_custom(json!({"pinned": true}))], 0));
}

#[test]
fn returns_false_for_message_with_custom_pinned_false() {
    assert!(!is_pinned(&[with_custom(json!({"pinned": false}))], 0));
}

#[test]
fn sets_pinned_true_in_custom_metadata() {
    let mut messages = vec![user("a")];
    pin_message(&mut messages, 0);
    assert_eq!(
        serde_json::to_value(&messages[0].metadata).unwrap(),
        json!({"custom": {"pinned": true}})
    );
}

#[test]
fn preserves_existing_metadata() {
    let mut messages = vec![user("a")];
    messages[0].metadata = Some(MessageMetadata::new().with_usage(Usage::new(1, 2, 3)));
    pin_message(&mut messages, 0);
    let metadata = messages[0].metadata.as_ref().unwrap();
    assert_eq!(metadata.usage, Some(Usage::new(1, 2, 3)));
    assert!(is_pinned(&messages, 0));
}

#[test]
fn preserves_existing_custom_fields() {
    let mut messages = vec![with_custom(json!({"source": "user"}))];
    pin_message(&mut messages, 0);
    assert_eq!(
        serde_json::to_value(&messages[0].metadata).unwrap(),
        json!({"custom": {"source": "user", "pinned": true}})
    );
}

#[test]
fn removes_pinned_from_custom_metadata() {
    let mut messages = vec![with_custom(json!({"pinned": true, "keep": 1}))];
    unpin_message(&mut messages, 0);
    assert_eq!(
        serde_json::to_value(&messages[0].metadata).unwrap(),
        json!({"custom": {"keep": 1}})
    );
}

#[test]
fn preserves_other_custom_fields() {
    let mut messages = vec![with_custom(json!({"pinned": true, "source": "user"}))];
    unpin_message(&mut messages, 0);
    assert!(!is_pinned(&messages, 0));
    assert_eq!(
        messages[0].metadata.as_ref().unwrap().custom.as_ref().unwrap()["source"],
        json!("user")
    );
}

#[test]
fn removes_metadata_entirely_when_nothing_remains() {
    let mut messages = vec![with_custom(json!({"pinned": true}))];
    unpin_message(&mut messages, 0);
    assert!(messages[0].metadata.is_none());
}

#[test]
fn preserves_non_custom_metadata_fields() {
    let mut messages = vec![with_custom(json!({"pinned": true}))];
    messages[0].metadata.as_mut().unwrap().usage = Some(Usage::new(1, 1, 2));
    unpin_message(&mut messages, 0);
    assert_eq!(
        serde_json::to_value(&messages[0].metadata).unwrap(),
        json!({"usage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2}})
    );
}

#[test]
fn returns_false_for_unpinned_message() {
    assert!(!is_pinned(&alternating(2), 1));
}

#[test]
fn returns_true_for_pinned_message() {
    let mut messages = alternating(2);
    pin_message(&mut messages, 1);
    assert!(is_pinned(&messages, 1));
}

#[test]
fn returns_true_for_tool_result_whose_tool_use_partner_is_pinned() {
    let mut messages = vec![tool_use("t", "id-1"), tool_result("id-1", "r")];
    pin_message(&mut messages, 0);
    assert!(is_pinned(&messages, 1));
}

#[test]
fn returns_true_for_tool_use_whose_tool_result_partner_is_pinned() {
    let mut messages = vec![tool_use("t", "id-1"), tool_result("id-1", "r")];
    pin_message(&mut messages, 1);
    assert!(is_pinned(&messages, 0));
}

#[test]
fn returns_false_for_unrelated_message_next_to_pinned() {
    let mut messages = vec![tool_use("t", "id-1"), tool_result("id-2", "r")];
    pin_message(&mut messages, 0);
    assert!(!is_pinned(&messages, 1));
}

// --- token usage middleware ---------------------------------------------------------------------

fn token_context(model: Arc<dyn Model>, messages: Vec<Message>, projected: Option<u64>) -> InvokeModelContext {
    let agent = test_agent(MockModel::new());
    InvokeModelContext {
        agent: agent.local.tool_agent(),
        model,
        messages,
        system_prompt: None,
        tool_specs: Vec::new(),
        tool_choice: None,
        invocation_state: InvocationState::new(),
        projected_input_tokens: projected,
        dynamic_trailing_blocks: None,
        structured_output_schema: None,
        deferred_tools: std::collections::HashSet::new(),
        invocation_context: None,
    }
}

fn status_of(context: &InvokeModelContext) -> String {
    context
        .messages
        .last()
        .unwrap()
        .content
        .last()
        .unwrap()
        .as_text()
        .unwrap()
        .to_owned()
}

#[test]
fn returns_context_unchanged_when_projected_input_tokens_is_not_set() {
    let context = add_token_usage(token_context(model_with_limit(200_000), vec![user("hello")], None));
    assert_eq!(context.messages, [context.messages[0].clone()]);
    assert_eq!(context.messages[0].content.len(), 1);
}

#[test]
fn returns_context_unchanged_when_messages_are_empty() {
    let context = add_token_usage(token_context(model_with_limit(200_000), Vec::new(), Some(50_000)));
    assert!(context.messages.is_empty());
}

#[test]
fn appends_context_status_to_last_message_content() {
    let context = add_token_usage(token_context(
        model_with_limit(200_000),
        vec![user("hello")],
        Some(50_000),
    ));
    assert_eq!(context.messages.len(), 1);
    assert_eq!(context.messages[0].content.len(), 2);
    let status = status_of(&context);
    assert!(status.contains("<context-status>") && status.contains("25.0%"));
    assert!(status.contains("<remaining>") && status.contains("</context-status>"));
}

#[test]
fn uses_the_effective_context_model_limit() {
    let status = status_of(&add_token_usage(token_context(
        model_with_limit(10_000),
        vec![user("hello")],
        Some(8_000),
    )));
    assert!(status.contains("8,000 / 10,000 tokens (80.0%)"));
    assert!(status.contains("<remaining>~2,000 tokens</remaining>"));
}

#[test]
fn reports_the_status_line_as_one_per_call_block() {
    let context = add_token_usage(token_context(
        model_with_limit(200_000),
        vec![user("hello")],
        Some(50_000),
    ));
    assert_eq!(context.dynamic_trailing_blocks, Some(1));
}

#[test]
fn reports_no_per_call_trailing_blocks_when_the_status_line_lands_in_an_assistant_message() {
    let context = add_token_usage(token_context(
        model_with_limit(200_000),
        vec![user("durable ask"), assistant("reply")],
        Some(50_000),
    ));
    assert_eq!(context.messages[1].role, Role::Assistant);
    assert!(status_of(&context).contains("<context-status>"));
    assert_eq!(context.dynamic_trailing_blocks.unwrap_or(0), 0);
}

#[test]
fn reports_no_per_call_trailing_blocks_when_no_status_line_is_appended() {
    let context = add_token_usage(token_context(model_with_limit(200_000), vec![user("hello")], None));
    assert_eq!(context.dynamic_trailing_blocks.unwrap_or(0), 0);
}

#[test]
fn does_not_mutate_the_original_messages_array() {
    let original = vec![user("hello")];
    let context = add_token_usage(token_context(model_with_limit(200_000), original.clone(), Some(50_000)));
    assert_eq!(original[0].content.len(), 1);
    assert_eq!(context.messages[0].content.len(), 2);
}

#[test]
fn uses_default_context_window_limit_when_model_config_has_no_limit() {
    let status = status_of(&add_token_usage(token_context(
        model(),
        vec![user("hello")],
        Some(100_000),
    )));
    assert!(status.contains("<context-status>") && status.contains("50.0%") && status.contains("200,000"));
}

#[test]
fn formats_token_counts_the_same_regardless_of_the_host_locale() {
    let status = status_of(&add_token_usage(token_context(
        model_with_limit(200_000),
        vec![user("hello")],
        Some(100_000),
    )));
    assert!(status.contains("<used>100,000 / 200,000 tokens (50.0%)</used>"));
    assert!(status.contains("<remaining>~100,000 tokens</remaining>"));
}

#[test]
fn preserves_message_metadata() {
    let mut message = user("hello");
    message.metadata = Some(MessageMetadata::new().with_usage(Usage::new(10, 5, 15)));
    let context = add_token_usage(token_context(
        model_with_limit(200_000),
        vec![message.clone()],
        Some(50_000),
    ));
    assert_eq!(context.messages[0].metadata, message.metadata);
}

#[test]
fn reports_correct_remaining_tokens() {
    let status = status_of(&add_token_usage(token_context(
        model_with_limit(100_000),
        vec![user("hello")],
        Some(80_000),
    )));
    assert!(status.contains("80.0%") && status.contains("<remaining>~20,000 tokens</remaining>"));
}

#[tokio::test]
async fn does_not_register_middleware_when_context_manager_is_not_agentic() {
    let model = MockModel::from_turns([
        MockTurn::text("First response").with_usage(Usage::new(1000, 200, 1200)),
        MockTurn::text("Second response").with_usage(Usage::new(2000, 300, 2300)),
    ]);
    let mut agent = test_agent(model.clone());
    agent.invoke("First message").await.unwrap();
    agent.invoke("Second message").await.unwrap();
    let last = model.requests()[1].messages.last().unwrap().text();
    assert!(!last.contains("<context-status>"));
}
