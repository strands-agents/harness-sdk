//! The user message that opens the current turn survives whole-message offloading, so the agent
//! keeps working on the request it was given after a summary replaces the turn's earlier steps
//! (`strategies/__tests__/current-turn-opener.test.ts`).

use std::sync::Arc;

use super::*;
use crate::Agent;
use crate::agent::InvocationState;
use crate::context_manager::placeholder::{REMOVED_MESSAGES, SUMMARY_FOLLOWS_NEXT_USER_MESSAGE, format_summarized};
use crate::context_manager::test_support::{
    TestModel, agent_with, summary_result, text, tool_result_message, tool_use_message, user,
};
use crate::context_manager::{
    ContextManager, ContextManagerConfig, ContextManagerStrategy, Offload, OffloadConditions, OffloadTarget,
    SummarizeConfig, SummarizeStrategy,
};
use crate::error::ContextWindowOverflowError;
use crate::hooks::{AfterModelCallEvent, BeforeInvocationEvent};
use crate::plugins::Plugin;
use crate::test_support::record_logs;
use crate::testing::MockModel;
use crate::types::{MessageMetadata, Toggle};

const TASK: &str = "Read every file in the project, then tell me the total line count.";

fn tool_steps(ids: &[&str]) -> Vec<Message> {
    ids.iter()
        .flat_map(|id| {
            [
                tool_use_message(id, "read_file"),
                tool_result_message(&"line\n".repeat(200), id),
            ]
        })
        .collect()
}

fn marked(mut message: Message) -> Message {
    mark_turn_opener(std::slice::from_mut(&mut message));
    message
}

/// A greeting turn, then a task whose tool loop is under way.
fn tool_loop() -> Vec<Message> {
    let mut messages = vec![
        user("hello"),
        text(Role::Assistant, "Hello! How can I help?"),
        user(TASK),
    ];
    messages.extend(tool_steps(&["t1", "t2"]));
    messages
}

/// The tool loop as the agent stores it, with each prompt marked as its turn's opener.
fn marked_tool_loop() -> Vec<Message> {
    let mut messages = tool_loop();
    messages[0] = marked(messages[0].clone());
    messages[2] = marked(messages[2].clone());
    messages
}

/// The marked tool loop once the greeting reply was summarized, with `steps` tool steps under way.
fn after_greeting_summary(steps: usize) -> Vec<Message> {
    let marker = offload_placeholder(
        OffloadMethod::Summarize,
        &format_summarized(REMOVED_MESSAGES, 40, Some("The user said hello.")),
        None,
        40,
    );
    let loop_messages = marked_tool_loop();
    let ids: Vec<String> = (1..=steps).map(|index| format!("t{index}")).collect();
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    let mut messages = vec![
        loop_messages[0].clone(),
        Message::new(Role::Assistant, vec![ContentBlock::Text(marker)]),
        loop_messages[2].clone(),
    ];
    messages.extend(tool_steps(&ids));
    messages
}

/// A structured output turn, then a tool loop whose prompt was merged into the structured output
/// tool result.
fn after_structured_output() -> Vec<Message> {
    let mut opener = marked(user(TASK));
    let result = ToolResultBlock::success("so1", vec![crate::types::ToolResultContent::text("ok")]);
    opener.content.insert(0, ContentBlock::ToolResult(result));
    let mut messages = vec![marked(user("hello")), tool_use_message("so1", "read_file"), opener];
    messages.extend(tool_steps(&["t1", "t2", "t3"]));
    messages
}

/// A model whose every summary is the same client-side summary.
fn summarizer() -> Arc<TestModel> {
    Arc::new(TestModel::new().summarizing(summary_result("Summary of content.", None)))
}

fn summarize_when(utilization: &str, preserve_recent: u64) -> SummarizeStrategy {
    Offload::summarize(OffloadTarget::All, SummarizeConfig::default())
        .unwrap()
        .when(
            OffloadConditions::builder()
                .context_utilization(utilization)
                .preserve_recent(preserve_recent)
                .build(),
        )
        .unwrap()
}

async fn apply(strategy: &dyn ContextStrategy, agent: &mut LocalAgent) -> bool {
    strategy.apply(&mut ContextState::new(agent, 0.9)).await.unwrap()
}

async fn truncate_on_overflow(agent: &mut LocalAgent) -> bool {
    let mut context = ContextState::new(agent, 1.1).with_overflow(true);
    EmergencyTruncateStrategy::new().apply(&mut context).await.unwrap()
}

fn all_texts(messages: &[Message]) -> Vec<String> {
    messages
        .iter()
        .flat_map(|message| &message.content)
        .filter_map(|block| block.as_text().map(str::to_owned))
        .collect()
}

fn user_texts(messages: &[Message]) -> Vec<String> {
    let users: Vec<Message> = messages
        .iter()
        .filter(|message| message.role == Role::User)
        .cloned()
        .collect();
    all_texts(&users)
}

fn content_messages(messages: &[Message]) -> usize {
    messages
        .iter()
        .filter(|message| !message.content.iter().all(is_offloaded))
        .count()
}

fn tool_use_ids(messages: &[Message]) -> Vec<String> {
    messages
        .iter()
        .flat_map(|message| &message.content)
        .filter_map(|block| match block {
            ContentBlock::ToolUse(tool_use) => Some(tool_use.tool_use_id.clone()),
            _ => None,
        })
        .collect()
}

/// The tool result ids with no matching tool use in the message before them.
fn orphan_tool_results(messages: &[Message]) -> Vec<String> {
    messages
        .iter()
        .enumerate()
        .flat_map(|(index, message)| {
            let before = tool_use_ids(&messages[index.saturating_sub(1)..index]);
            message
                .content
                .iter()
                .filter_map(move |block| match block {
                    ContentBlock::ToolResult(result) if !before.contains(&result.tool_use_id) => {
                        Some(result.tool_use_id.clone())
                    }
                    _ => None,
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

fn roles(messages: &[Message]) -> Vec<Role> {
    messages.iter().map(|message| message.role).collect()
}

fn ids(messages: &[Message]) -> Vec<String> {
    messages
        .iter()
        .map(|message| message.tracking_id().to_owned())
        .collect()
}

fn openers(messages: &[Message]) -> Vec<bool> {
    messages.iter().map(is_turn_opener).collect()
}

// currentTurnOpener

#[test]
fn finds_the_last_user_message_without_a_tool_result() {
    assert_eq!(current_turn_opener(&tool_loop()), Some(2));
}

#[test]
fn is_undefined_in_the_first_turn_since_message_0_is_protected_already() {
    let mut messages = vec![user(TASK)];
    messages.extend(tool_steps(&["t1"]));
    assert_eq!(current_turn_opener(&messages), None);
}

#[test]
fn prefers_the_marked_request_over_later_user_text_the_sdk_added() {
    // A forced structured output pass appends its own prompt as a user message mid-turn.
    let mut messages = marked_tool_loop();
    messages.push(text(Role::Assistant, "Done."));
    messages.push(user("Use the structured output tool now."));

    assert_eq!(current_turn_opener(&messages), Some(2));
}

#[test]
fn is_undefined_when_the_marked_request_is_message_0() {
    let mut messages = vec![marked(user(TASK))];
    messages.extend(tool_steps(&["t1"]));
    messages.push(user("x"));

    assert_eq!(current_turn_opener(&messages), None);
}

// markTurnOpener

#[test]
fn marks_a_copy_of_the_last_user_message_without_a_tool_result() {
    let prompt = vec![user("context"), text(Role::Assistant, "ok"), user(TASK)];
    let mut marked_prompt = prompt.clone();

    mark_turn_opener(&mut marked_prompt);

    assert_eq!(openers(&marked_prompt), [false, false, true]);
    assert_eq!(marked_prompt[2].content, prompt[2].content);
    assert_eq!(marked_prompt[2].tracking_id(), prompt[2].tracking_id());
}

#[test]
fn keeps_existing_metadata() {
    let pinned = crate::context_manager::test_support::pinned(user(TASK));

    let metadata = marked(pinned).metadata.unwrap();

    assert_eq!(
        serde_json::to_value(metadata.custom).unwrap(),
        serde_json::json!({"pinned": true, "turn_opener": true})
    );
}

#[test]
fn marks_a_message_without_metadata() {
    for metadata in [None, Some(MessageMetadata::new())] {
        let mut message = user(TASK);
        message.metadata = metadata;

        assert!(is_turn_opener(&marked(message)));
    }
}

#[test]
fn leaves_messages_without_a_request_unchanged() {
    let mut messages = vec![tool_result_message("r1", "t1")];
    let before = messages.clone();

    mark_turn_opener(&mut messages);

    assert_eq!(messages, before);
}

#[test]
fn persists_the_mark_as_metadata_custom_turn_opener() {
    assert_eq!(TURN_OPENER_KEY, "turn_opener");
    assert_eq!(
        serde_json::to_value(marked(user(TASK)))
            .unwrap()
            .get("metadata")
            .cloned(),
        Some(serde_json::json!({"custom": {"turn_opener": true}}))
    );
}

// ContextManager marks the opener

fn agent_with_manager(model: MockModel) -> Agent {
    let config = ContextManagerConfig {
        strategies: Some(Vec::new()),
        ..ContextManagerConfig::default()
    };
    Agent::builder()
        .model(model)
        .context_manager(ContextManagerStrategy::Config(config))
        .printer(false)
        .build()
        .unwrap()
}

#[tokio::test]
async fn marks_each_prompt_the_caller_adds() {
    let mut agent = agent_with_manager(MockModel::new().with_turn("Hi!").with_turn("Done."));

    agent.invoke("hello").await.unwrap();
    agent.invoke(TASK).await.unwrap();

    assert_eq!(openers(agent.messages()), [true, false, true, false]);
}

#[tokio::test]
async fn marks_the_prompt_a_later_hook_rebuilt() {
    let mut agent = agent_with_manager(MockModel::new().with_turn("Done."));
    agent.add_hook(|event: &mut BeforeInvocationEvent<'_>| event.set_messages(vec![user("[redacted]")]));

    agent.invoke(TASK).await.unwrap();

    assert_eq!(openers(agent.messages()), [true, false]);
}

#[tokio::test]
async fn leaves_prompts_unmarked_without_a_configured_context_manager() {
    let mut agent = Agent::builder()
        .model(MockModel::new().with_turn("Hi!"))
        .printer(false)
        .build()
        .unwrap();

    agent.invoke("hello").await.unwrap();

    assert!(!agent.messages().iter().any(is_turn_opener));
}

#[tokio::test]
async fn leaves_prompts_unmarked_with_the_context_manager_disabled() {
    let mut agent = Agent::builder()
        .model(MockModel::new().with_turn("Hi!"))
        .context_manager(ContextManagerStrategy::Disabled)
        .printer(false)
        .build()
        .unwrap();

    agent.invoke("hello").await.unwrap();

    assert!(!agent.messages().iter().any(is_turn_opener));
}

// summarize keeps the current request

#[tokio::test]
async fn keeps_the_request_as_a_user_message_after_summarizing_the_tool_loop() {
    let model = summarizer();
    let mut agent = agent_with(model.clone(), tool_loop());
    let opener = agent.messages()[2].tracking_id().to_owned();

    assert!(apply(&summarize_when("80%", 1), &mut agent).await);

    // The greeting reply and the finished tool steps are one summary after the request, which
    // stays a user message of its own: a marker before it points at the summary, so it is not
    // merged into the greeting.
    let messages = agent.messages();
    assert_eq!(
        roles(messages),
        [Role::User, Role::Assistant, Role::User, Role::Assistant, Role::User]
    );
    assert_eq!(messages[0].content, tool_loop()[0].content);
    assert_eq!(messages[1].content.iter().map(is_offloaded).collect::<Vec<_>>(), [true]);
    assert_eq!(
        messages[1].content[0].as_text(),
        Some(SUMMARY_FOLLOWS_NEXT_USER_MESSAGE)
    );
    assert_eq!(messages[2].tracking_id(), opener);
    assert!(messages[3].content[0].as_text().unwrap().starts_with("[Summarized"));
    assert!(matches!(messages[3].content.last(), Some(ContentBlock::ToolUse(_))));
    assert_eq!(model.summarize_calls().len(), 1);
}

#[tokio::test]
async fn message_0_holds_only_the_first_prompt_after_several_summarized_turns() {
    let mut agent = agent_with(
        summarizer(),
        vec![user("hello"), text(Role::Assistant, "Hello! How can I help?")],
    );
    let strategy = summarize_when("80%", 1);
    let requests: Vec<String> = (1..=3).map(|turn| format!("Task {turn}: read the files.")).collect();

    for (index, request) in requests.iter().enumerate() {
        let turn = index + 1;
        agent.messages_mut().push(marked(user(request)));
        let steps = tool_steps(&[&format!("t{turn}.1"), &format!("t{turn}.2")]);
        agent.messages_mut().extend(steps);
        assert!(apply(&strategy, &mut agent).await);
        agent
            .messages_mut()
            .push(text(Role::Assistant, &format!("Done with task {turn}.")));
    }

    let messages = agent.messages();
    assert_eq!(messages[0].content, user("hello").content);
    // Each earlier request was summarized once its turn was over; only the current one is still
    // user text.
    let tasks: Vec<String> = user_texts(messages)
        .into_iter()
        .filter(|value| value.starts_with("Task"))
        .collect();
    assert_eq!(tasks, [requests[2].clone()]);
    assert_eq!(roles(&messages[..3]), [Role::User, Role::Assistant, Role::User]);
}

#[tokio::test]
async fn summarizes_the_tool_loop_over_the_agent_prefix_which_holds_the_request() {
    let model = summarizer();
    let mut agent = agent_with(model.clone(), tool_loop());
    let expected_prefix = ids(&agent.messages()[..5]);

    apply(&summarize_when("80%", 1), &mut agent).await;

    // One request, the history up to the run's last message as the agent sent it, so it shares
    // the agent's prompt cache, its instruction joins the tool result turn, and the summarizer
    // sees the request the loop works on.
    let requests: Vec<Vec<String>> = model
        .summarize_calls()
        .iter()
        .map(|(request, _)| ids(request))
        .collect();
    assert_eq!(requests, [expected_prefix]);
}

#[tokio::test]
async fn keeps_the_request_through_a_mid_loop_summary_at_the_auto_preset_s_settings() {
    let mut messages = vec![
        user("hello"),
        text(Role::Assistant, "Hi, what can I help with?"),
        user("Refactor the parser"),
    ];
    messages.extend(tool_steps(&["t1", "t2", "t3"]));
    let mut agent = agent_with(summarizer(), messages);

    assert!(apply(&summarize_when("85%", 4), &mut agent).await);

    assert_eq!(user_texts(agent.messages()), ["hello", "Refactor the parser"]);
}

// an opener holding a tool result

#[tokio::test]
async fn summarize_keeps_the_tool_use_the_opener_answers() {
    let mut agent = agent_with(summarizer(), after_structured_output());

    apply(&summarize_when("80%", 1), &mut agent).await;

    assert_eq!(orphan_tool_results(agent.messages()), Vec::<String>::new());
    assert!(user_texts(agent.messages()).contains(&TASK.to_owned()));
}

#[tokio::test]
async fn emergency_truncation_keeps_the_tool_use_the_opener_answers() {
    let mut agent = agent_with(summarizer(), after_structured_output());

    for _ in 0..3 {
        truncate_on_overflow(&mut agent).await;
    }

    assert_eq!(orphan_tool_results(agent.messages()), Vec::<String>::new());
    assert!(user_texts(agent.messages()).contains(&TASK.to_owned()));
}

// summarize skips an earlier summary

#[tokio::test]
async fn does_not_summarize_a_run_holding_only_an_earlier_summary() {
    let model = summarizer();
    let mut agent = agent_with(model.clone(), after_greeting_summary(1));
    let before = agent.messages().to_vec();

    assert!(!apply(&summarize_when("80%", 2), &mut agent).await);

    assert!(model.summarize_calls().is_empty());
    assert_eq!(agent.messages(), before);
}

#[tokio::test]
async fn does_not_summarize_a_placeholder_standing_alone_again() {
    let messages = ["task", "old1", "old2", "old3", "recent"]
        .iter()
        .enumerate()
        .map(|(index, value)| text(if index % 2 == 0 { Role::User } else { Role::Assistant }, value))
        .collect();
    let model = summarizer();
    let mut agent = agent_with(model.clone(), messages);
    let strategy = summarize_when("80%", 1);
    assert!(apply(&strategy, &mut agent).await);
    let summarized = agent.messages().to_vec();

    assert!(!apply(&strategy, &mut agent).await);

    assert_eq!(model.summarize_calls().len(), 1);
    assert_eq!(agent.messages(), summarized);
}

#[tokio::test]
async fn summarizes_an_earlier_summary_together_with_new_messages() {
    let model = summarizer();
    let mut agent = agent_with(model.clone(), after_greeting_summary(2));

    assert!(apply(&summarize_when("80%", 1), &mut agent).await);

    assert_eq!(model.summarize_calls().len(), 1);
    assert!(
        !all_texts(agent.messages())
            .iter()
            .any(|value| value.contains("The user said hello."))
    );
    assert_eq!(user_texts(agent.messages()), ["hello", TASK]);
}

#[tokio::test]
async fn an_overflow_after_the_first_turn_falls_through_to_emergency_truncation() {
    let model = Arc::new(
        TestModel::new()
            .summarizing(summary_result("Summary of content.", None))
            .with_utilization(|_| 0.9),
    );
    let mut agent = agent_with(model.clone(), after_greeting_summary(6));
    let opener = agent.messages()[2].tracking_id().to_owned();
    let manager = ContextManager::new(ContextManagerConfig {
        strategies: Some(vec![summarize_when("80%", 12).into()]),
        archive: Some(Toggle::Off),
    })
    .unwrap();
    manager.init_agent(&mut agent).await.unwrap();

    for kept in [
        vec!["t2", "t3", "t4", "t5", "t6"],
        vec!["t3", "t4", "t5", "t6"],
        vec!["t4", "t5", "t6"],
    ] {
        let hooks = agent.hooks().clone();
        let agent_model = agent.model().clone();
        let mut event = AfterModelCallEvent::new(&mut agent, InvocationState::new(), agent_model, 1)
            .with_error(ContextWindowOverflowError::new("overflow").into());
        hooks.invoke(&mut event).await.unwrap();

        assert!(event.retry());
        assert_eq!(tool_use_ids(agent.messages()), kept);
    }
    assert!(model.summarize_calls().is_empty());
    assert!(ids(agent.messages()).contains(&opener));
}

// emergency truncation keeps the current request

#[tokio::test]
async fn keeps_the_request_when_it_falls_in_the_oldest_messages() {
    let mut messages = marked_tool_loop();
    messages.extend(tool_steps(&["t3", "t4"]));
    let (first, opener) = (messages[0].tracking_id().to_owned(), messages[2].clone());
    let mut agent = agent_with(summarizer(), messages);

    assert!(truncate_on_overflow(&mut agent).await);

    let messages = agent.messages();
    assert!(!all_texts(messages).contains(&"Hello! How can I help?".to_owned()));
    assert_eq!(messages[0].tracking_id(), first);
    assert_eq!(messages[2], opener);
    assert_eq!(opener.content, tool_loop()[2].content);
    assert!(roles(messages).windows(2).all(|pair| pair[0] != pair[1]));
}

#[tokio::test]
async fn reaches_the_tool_steps_past_the_request_across_passes() {
    let mut agent = agent_with(summarizer(), after_greeting_summary(6));
    let opener = agent.messages()[2].tracking_id().to_owned();

    for _ in 0..3 {
        assert!(truncate_on_overflow(&mut agent).await);
    }

    assert!(!tool_use_ids(agent.messages()).contains(&"t1".to_owned()));
    assert!(ids(agent.messages()).contains(&opener));
}

#[tokio::test]
async fn shrinks_a_short_history_across_passes() {
    for messages in [marked_tool_loop(), after_greeting_summary(2)] {
        let mut agent = agent_with(summarizer(), messages);
        let opener = agent.messages()[2].tracking_id().to_owned();

        let mut results = Vec::new();
        for _ in 0..3 {
            let kept = content_messages(agent.messages());
            results.push(truncate_on_overflow(&mut agent).await);
            assert_eq!(results.last(), Some(&(content_messages(agent.messages()) < kept)));
        }

        assert_eq!(results.last(), Some(&false));
        assert!(!tool_use_ids(agent.messages()).contains(&"t1".to_owned()));
        assert!(ids(agent.messages()).contains(&opener));
    }
}

#[tokio::test]
async fn warns_on_an_overflow_it_cannot_reduce_without_the_request() {
    let mut one_reply_left = after_greeting_summary(0);
    one_reply_left.push(text(Role::Assistant, "Reading the files now."));
    for messages in [one_reply_left, after_greeting_summary(1)] {
        let mut agent = agent_with(summarizer(), messages);
        let before = agent.messages().to_vec();
        let (logs, guard) = record_logs();

        assert!(!truncate_on_overflow(&mut agent).await);

        drop(guard);
        assert_eq!(agent.messages(), before);
        let warnings: Vec<String> = logs
            .text()
            .lines()
            .filter(|line| line.contains("WARN"))
            .map(str::to_owned)
            .collect();
        assert_eq!(warnings.len(), 1, "{warnings:?}");
        assert!(
            warnings[0]
                .ends_with("opener_index=<2> | cannot reduce context without removing the current request, keeping it")
        );
    }
}

// drop keeps the current request

#[tokio::test]
async fn keeps_the_request_as_a_user_message_after_dropping_the_tool_loop() {
    let mut agent = agent_with(summarizer(), tool_loop());
    let strategy = Offload::drop(OffloadTarget::All)
        .unwrap()
        .when(OffloadConditions::builder().preserve_recent(1).build())
        .unwrap();

    assert!(apply(&strategy, &mut agent).await);

    assert_eq!(user_texts(agent.messages()), ["hello", TASK]);
}

// summarize instructions

const SUMMARIZE_GUARD: &str = crate::models::summarize::SUMMARIZE_GUARD;

#[test]
fn the_guard_opens_with_stop_and_bans_tool_calls() {
    // Without the STOP, Gemini answered the summarize call with a tool call.
    assert!(SUMMARIZE_GUARD.starts_with("STOP."));
    assert!(SUMMARIZE_GUARD.contains("do not call any tools - tool calls will be rejected"));
}

#[test]
fn the_guard_asks_to_keep_tool_results() {
    // Keeps tool results in the summary (#7190).
    assert!(SUMMARIZE_GUARD.contains("including the results of any tool calls"));
}

#[test]
fn the_guard_asks_to_be_left_out_of_the_summary() {
    assert!(
        SUMMARIZE_GUARD
            .ends_with("This summarize request is not part of the conversation: leave it out of the summary.")
    );
}
