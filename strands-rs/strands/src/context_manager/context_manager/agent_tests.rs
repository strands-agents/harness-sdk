//! The context manager on a real agent: storage, the token-usage middleware and server-side
//! summaries.

use std::sync::atomic::AtomicBool;

use super::*;
use crate::Agent;
use crate::context_manager::retrieval_tool::RETRIEVAL_TOOL_NAME;
use crate::context_manager::test_support::{tool_result_message, tool_use_message};
use crate::context_manager::{OffloadConditions, OffloadTarget, SummarizeConfig};
use crate::error::ContextWindowOverflowError;
use crate::models::streaming::Usage;
use crate::models::{BaseModelConfig, CountTokensOptions, Model, ModelInfo};
use crate::test_support::MockTool;
use crate::testing::{MockModel, MockTurn};
use crate::types::{ContentBlock, Message, Role, ToolResultBlock, ToolResultContent};

fn model() -> MockModel {
    MockModel::new().with_turn("hi")
}

fn agent(context_manager: Option<ContextManagerStrategy>) -> Agent {
    Agent::builder()
        .model(model())
        .maybe_context_manager(context_manager)
        .printer(false)
        .build()
        .unwrap()
}

fn noop_config() -> ContextManagerConfig {
    struct Noop;

    #[async_trait]
    impl ContextStrategy for Noop {
        fn name(&self) -> &str {
            "noop"
        }

        async fn apply(&self, _context: &mut ContextState<'_>) -> Result<bool> {
            Ok(false)
        }
    }

    ContextManagerConfig {
        strategies: Some(vec![Noop.into()]),
        ..ContextManagerConfig::default()
    }
}

#[test]
fn unset_falls_back_to_a_context_manager() {
    assert!(agent(None).context_manager().is_some());
}

#[test]
fn the_fallback_keeps_no_archive_so_it_registers_no_retrieval_tool() {
    let agent = agent(None);
    let manager = agent.context_manager().unwrap();
    assert!(manager.archive().is_none());
}

#[tokio::test]
async fn the_fallback_does_not_offer_the_model_a_retrieval_tool() {
    let mut agent = agent(None);
    agent.invoke("hi").await.unwrap();
    assert!(!agent.tools().iter().any(|tool| tool.name() == RETRIEVAL_TOOL_NAME));
}

/// A history the heuristic puts over the limit is one the model may still accept, so only the
/// model's own overflow reduces an agent that configured nothing.
fn tight_window(model: MockModel) -> MockModel {
    model
        .update_config(BaseModelConfig {
            context_window_limit: Some(50),
            ..BaseModelConfig::default()
        })
        .unwrap();
    model
}

fn long_exchange() -> Vec<Message> {
    (0..10)
        .map(|index| match index % 2 {
            0 => Message::user(format!("user message number {index}, long enough to count")),
            _ => Message::assistant(format!("assistant reply number {index}, long enough to count")),
        })
        .collect()
}

fn agent_with(model: MockModel, context_manager: Option<ContextManagerStrategy>) -> Agent {
    Agent::builder()
        .model(model)
        .messages(long_exchange())
        .maybe_context_manager(context_manager)
        .printer(false)
        .build()
        .unwrap()
}

#[tokio::test]
async fn the_fallback_leaves_a_history_the_estimate_puts_over_the_limit_alone() {
    let mut agent = agent_with(tight_window(model()), None);
    let mut expected = long_exchange();

    agent.invoke("next").await.unwrap();

    expected.push(Message::user("next"));
    expected.push(Message::assistant("hi"));
    assert_eq!(shape_of(agent.messages()), shape_of(&expected));
}

#[tokio::test]
async fn the_fallback_truncates_and_retries_on_an_overflow_the_model_reports() {
    let model = tight_window(MockModel::from_turns([
        MockTurn::error(|| ContextWindowOverflowError::new("too long").into()),
        MockTurn::text("hi"),
    ]));
    let mut agent = agent_with(model, None);

    agent.invoke("next").await.unwrap();

    assert_eq!(
        marked_texts(agent.messages()),
        [
            "User: user message number 0, long enough to count",
            "Assistant: assistant reply number 3, long enough to count<elided>",
            "User: user message number 4, long enough to count",
            "Assistant: assistant reply number 5, long enough to count",
            "User: user message number 6, long enough to count",
            "Assistant: assistant reply number 7, long enough to count",
            "User: user message number 8, long enough to count",
            "Assistant: assistant reply number 9, long enough to count",
            "User: next",
            "Assistant: hi",
        ]
    );
}

/// Removing whole messages is all the fallback does, so a tool result larger than the window goes
/// whole rather than being shrunk to a preview
/// (<https://github.com/strands-agents/harness-sdk/pull/7174>). An agent whose tools return
/// results that large configures a truncation.
#[tokio::test]
async fn the_fallback_removes_an_oversized_tool_result_on_an_overflow() {
    let model = MockModel::from_turns([
        MockTurn::error(|| ContextWindowOverflowError::new("too long").into()),
        MockTurn::text("hi"),
    ]);
    model
        .update_config(BaseModelConfig {
            context_window_limit: Some(3_000),
            ..BaseModelConfig::default()
        })
        .unwrap();
    let oversized = "x".repeat(40_000);
    let mut agent = Agent::builder()
        .model(model)
        .messages(vec![
            Message::user("read the file"),
            tool_use_message("t1", "read_file"),
            tool_result_message(&oversized, "t1"),
        ])
        .printer(false)
        .build()
        .unwrap();

    agent.invoke("next").await.unwrap();

    assert_eq!(tool_result_text(agent.messages(), "t1"), None);
    assert_eq!(
        marked_texts(agent.messages()),
        [
            "User: read the file",
            "Assistant: <elided>",
            "User: next",
            "Assistant: hi"
        ]
    );
}

/// A `read_file` tool, the name the scripted turns call, whose result is always `text`.
fn read_file(text: &str) -> MockTool {
    let text = text.to_owned();
    MockTool::new("read_file").with_result(move |context| {
        ToolResultBlock::success(
            context.tool_use().tool_use_id.clone(),
            vec![ToolResultContent::text(&text)],
        )
        .into()
    })
}

/// An assistant turn calling `read_file`.
fn read_file_turn(tool_use_id: &str) -> MockTurn {
    MockTurn::content(tool_use_message(tool_use_id, "read_file").content)
}

/// Nothing the fallback registers acts before the model, so however large a tool's result is the
/// model reads it whole and the history keeps it whole
/// (<https://github.com/strands-agents/harness-sdk/pull/7174>). The result has to arrive from a
/// tool, not through `messages`, for anything that acts on arrival to see it.
#[tokio::test]
async fn the_fallback_leaves_a_large_tool_result_whole_when_nothing_overflows() {
    let text = "line of file content\n".repeat(1_000);
    let model = MockModel::from_turns([read_file_turn("t1"), MockTurn::text("done")]);
    let mut agent = Agent::builder()
        .model(model.clone())
        .tools([read_file(&text)])
        .printer(false)
        .build()
        .unwrap();

    agent.invoke("read the file").await.unwrap();

    assert_eq!(tool_result_text(agent.messages(), "t1").as_deref(), Some(text.as_str()));
    let sent = model.requests().pop().expect("the model was never called").messages;
    assert_eq!(tool_result_text(&sent, "t1").as_deref(), Some(text.as_str()));
}

/// The pass that would remove a just-arrived tool result is the pass that keeps it: every pass
/// keeps the last message, and a history of three or fewer messages it leaves alone entirely, so a
/// result larger than the window ends the turn rather than being recovered
/// (<https://github.com/strands-agents/harness-sdk/pull/7174>). The turn that would have succeeded
/// is scripted, so a recovery that did make progress passes the retry and returns it.
#[tokio::test]
async fn the_fallback_cannot_recover_a_tool_result_the_turn_just_received() {
    let model = MockModel::from_turns([
        read_file_turn("t1"),
        MockTurn::error(|| ContextWindowOverflowError::new("too long").into()),
        MockTurn::text("recovered"),
    ]);
    model
        .update_config(BaseModelConfig {
            context_window_limit: Some(3_000),
            ..BaseModelConfig::default()
        })
        .unwrap();
    let mut agent = Agent::builder()
        .model(model.clone())
        .tools([read_file(&"x".repeat(40_000))])
        .printer(false)
        .build()
        .unwrap();

    let error = agent.invoke("read the file").await.unwrap_err();

    assert!(
        matches!(error, Error::ContextWindowOverflow(_)),
        "the overflow ended the turn as something other than an overflow: {error:?}"
    );
    assert_eq!(model.requests().len(), 2, "the recovery retried the call");
}

/// The fallback's recovery marks the turn's opener, so the emergency truncation keeps the request
/// the turn is working on and not an earlier one a resumed session still carries a mark from
/// (<https://github.com/strands-agents/harness-sdk/pull/7174>). The removal only reaches the
/// current request once a tool loop has pushed it into the oldest fifth of the history.
#[tokio::test]
async fn the_fallback_keeps_the_current_request_when_an_earlier_one_is_still_marked() {
    let mut turns: Vec<MockTurn> = (1..=6).map(|step| read_file_turn(&format!("t{step}"))).collect();
    turns.push(MockTurn::error(|| ContextWindowOverflowError::new("too long").into()));
    turns.push(MockTurn::text("hi"));
    let mut messages = vec![
        Message::user("the oldest message"),
        Message::assistant("an older reply"),
        Message::user("an earlier request"),
        Message::assistant("an earlier answer"),
    ];
    // The mark the manager of the session this history was saved under left on its request.
    mark_turn_opener(&mut messages);
    let mut agent = Agent::builder()
        .model(MockModel::from_turns(turns))
        .messages(messages)
        .tools([read_file("done")])
        .printer(false)
        .build()
        .unwrap();

    agent.invoke("the current request").await.unwrap();

    let texts = marked_texts(agent.messages());
    assert!(
        texts.contains(&"User: the current request".to_owned()),
        "the truncation removed the request the turn is working on: {texts:#?}"
    );
    assert!(
        !texts.contains(&"User: an earlier request".to_owned()),
        "the truncation kept the stale opener and removed nothing before it: {texts:#?}"
    );
}

/// A hook or an intervention can push a user message mid-turn, and the mark goes on the last user
/// message holding no tool result, so the fallback records the request the turn opened with before
/// the invocation and marks that one on an overflow
/// (<https://github.com/strands-agents/harness-sdk/pull/7174>). Marking the pushed message instead
/// leaves the model answering a request the truncation removed.
#[tokio::test]
async fn the_fallback_keeps_the_request_a_mid_turn_message_would_displace() {
    let mut turns: Vec<MockTurn> = (1..=4).map(|step| read_file_turn(&format!("t{step}"))).collect();
    turns.push(MockTurn::error(|| ContextWindowOverflowError::new("too long").into()));
    turns.push(MockTurn::text("hi"));
    let mut agent = Agent::builder()
        .model(MockModel::from_turns(turns))
        .messages(vec![
            Message::user("the oldest message"),
            Message::assistant("an older reply"),
        ])
        .tools([read_file("done")])
        .printer(false)
        .build()
        .unwrap();
    let pushed = Arc::new(AtomicBool::new(false));
    agent.add_hook(move |event: &mut BeforeModelCallEvent<'_>| {
        if event.agent().messages().len() >= 7 && !pushed.swap(true, Ordering::Relaxed) {
            event
                .agent_mut()
                .messages_mut()
                .push(Message::user("guidance from a hook"));
        }
    });

    agent.invoke("the current request").await.unwrap();

    let texts = marked_texts(agent.messages());
    assert!(
        texts.contains(&"User: the current request".to_owned()),
        "the truncation removed the request the turn is working on: {texts:#?}"
    );
}

/// The text of the tool result for `tool_use_id`, if one is still in `messages`.
fn tool_result_text(messages: &[Message], tool_use_id: &str) -> Option<String> {
    messages
        .iter()
        .flat_map(|message| &message.content)
        .filter_map(|block| match block {
            ContentBlock::ToolResult(result) if result.tool_use_id == tool_use_id => Some(result),
            _ => None,
        })
        .map(|result| {
            result
                .content
                .iter()
                .filter_map(|content| match content {
                    ToolResultContent::Text(text) => Some(text.text.as_str()),
                    _ => None,
                })
                .collect()
        })
        .next()
}

/// Each message as `Role: text`, with an elision marker's token count replaced by `<elided>` so a
/// comparison pins which messages went without pinning the marker's arithmetic.
fn marked_texts(messages: &[Message]) -> Vec<String> {
    messages
        .iter()
        .map(|message| {
            let text = message.text();
            let text = match text.find("[... earlier messages elided") {
                Some(start) => format!("{}<elided>", &text[..start]),
                None => text,
            };
            format!("{:?}: {text}", message.role)
        })
        .collect()
}

fn shape_of(messages: &[Message]) -> Vec<(Role, Vec<ContentBlock>)> {
    messages
        .iter()
        .map(|message| (message.role, message.content.clone()))
        .collect()
}

#[test]
fn auto_creates_a_context_manager_instance() {
    assert!(agent(Some(ContextManagerStrategy::Auto)).context_manager().is_some());
}

#[tokio::test]
async fn auto_registers_context_manager_as_a_plugin() {
    let mut agent = agent(Some(ContextManagerStrategy::Auto));
    agent.invoke("hi").await.unwrap();
    assert!(agent.plugins.names().iter().any(|name| name == CONTEXT_MANAGER_NAME));
}

#[test]
fn agentic_creates_a_context_manager_instance() {
    assert!(agent(Some(ContextManagerStrategy::Agentic)).context_manager().is_some());
}

#[test]
fn throws_when_used_with_a_stateful_model() {
    let model = model();
    let mut info = ModelInfo::default();
    info.capabilities.stateful = Some(true);
    model
        .update_config(BaseModelConfig {
            model_info: Some(info),
            ..BaseModelConfig::default()
        })
        .unwrap();
    let error = Agent::builder()
        .model(model.clone())
        .context_manager(ContextManagerStrategy::Auto)
        .printer(false)
        .build()
        .unwrap_err();
    assert!(error.to_string().contains("stateful model"));
    assert!(
        Agent::builder()
            .model(model)
            .context_manager(ContextManagerStrategy::Disabled)
            .printer(false)
            .build()
            .is_ok()
    );
}

#[test]
fn a_stateful_model_gets_no_fallback() {
    let model = model();
    let mut info = ModelInfo::default();
    info.capabilities.stateful = Some(true);
    model
        .update_config(BaseModelConfig {
            model_info: Some(info),
            ..BaseModelConfig::default()
        })
        .unwrap();
    let agent = Agent::builder().model(model).printer(false).build().unwrap();
    assert!(agent.context_manager().is_none());
}

#[test]
fn false_does_not_set_context_manager() {
    assert!(
        agent(Some(ContextManagerStrategy::Disabled))
            .context_manager()
            .is_none()
    );
}

#[tokio::test]
async fn config_registers_context_manager_as_a_plugin() {
    let mut agent = agent(Some(noop_config().into()));
    agent.invoke("hi").await.unwrap();
    assert!(agent.plugins.names().iter().any(|name| name == CONTEXT_MANAGER_NAME));
}

#[test]
fn uses_the_instance_as_is() {
    let manager = ContextManager::new(noop_config()).unwrap();
    let agent = agent(Some(manager.clone().into()));
    assert_eq!(agent.context_manager().unwrap(), &manager);
}

#[tokio::test]
async fn registers_the_instance_as_a_plugin() {
    let manager = Arc::new(ContextManager::new(noop_config()).unwrap());
    let mut agent = agent(Some(manager.clone().into()));
    agent.invoke("hi").await.unwrap();
    assert!(agent.plugins.names().iter().any(|name| name == CONTEXT_MANAGER_NAME));
    assert!(manager.archive().is_some());
}

/// A manager registered through `plugins` registers under the same name as a resolved one, so the
/// fallback stands down for it — and the manager the getter reports has to be the one whose hooks
/// registered (<https://github.com/strands-agents/harness-sdk/pull/7174>).
#[tokio::test]
async fn a_manager_passed_as_a_plugin_replaces_the_fallback() {
    let manager = Arc::new(ContextManager::new(ContextManagerConfig::default()).unwrap());
    let mut agent = Agent::builder()
        .model(model())
        .plugins([manager.clone() as Arc<dyn Plugin>])
        .printer(false)
        .build()
        .unwrap();

    agent.invoke("hi").await.unwrap();

    assert!(agent.context_manager().is_none(), "the fallback resolved anyway");
    assert!(agent.tools().iter().any(|tool| tool.name() == RETRIEVAL_TOOL_NAME));
    assert!(manager.archive().is_some());
}

/// Standing the fallback down is for an agent that configured nothing. Setting `context_manager`
/// and passing a manager as a plugin asks for two, which is still an error.
#[tokio::test]
async fn a_configured_manager_and_a_plugin_manager_still_collide() {
    let mut agent = Agent::builder()
        .model(model())
        .context_manager(ContextManagerStrategy::Auto)
        .plugins([Arc::new(ContextManager::new(ContextManagerConfig::default()).unwrap()) as Arc<dyn Plugin>])
        .printer(false)
        .build()
        .unwrap();

    let error = agent.initialize().await.unwrap_err();

    assert_eq!(
        error.to_string(),
        "plugin_name=<strands:context-manager> | plugin already registered"
    );
}

#[tokio::test]
async fn auto_created_context_manager_uses_agent_storage_when_provided() {
    let storage = Arc::new(InMemoryStorage::new());
    let mut agent = Agent::builder()
        .model(model())
        .context_manager(ContextManagerStrategy::Auto)
        .storage(storage.clone())
        .printer(false)
        .build()
        .unwrap();
    agent.invoke("hi").await.unwrap();
    let manager = agent.context_manager().unwrap();
    assert!(manager.archive().is_some());
    let session = agent.local.session_id().to_owned();
    let keys = storage.list("").await.unwrap();
    assert!(!keys.is_empty());
    assert!(
        keys.iter()
            .all(|key| key.starts_with(&format!("context/{session}/scopes/agent/agent/")))
    );
}

#[tokio::test]
async fn auto_created_context_manager_uses_in_memory_storage_when_no_agent_storage() {
    let mut agent = agent(Some(ContextManagerStrategy::Auto));
    agent.invoke("hi").await.unwrap();
    let manager = agent.context_manager().unwrap();
    assert_eq!(manager.archive().unwrap().storage_type_name(), "InMemoryStorage");
    assert!(!manager.archive_is_durable());
}

fn usage(input: u64, output: u64) -> Usage {
    Usage::new(input, output, input + output)
}

fn with_limit(model: MockModel) -> MockModel {
    model
        .update_config(BaseModelConfig {
            context_window_limit: Some(100_000),
            ..BaseModelConfig::default()
        })
        .unwrap();
    model
}

fn last_block_text(request: &crate::models::ModelRequest) -> String {
    let last = request.messages.last().unwrap();
    last.content
        .last()
        .and_then(ContentBlock::as_text)
        .unwrap_or_default()
        .to_owned()
}

#[tokio::test]
async fn injects_context_status_into_messages_sent_to_model_on_second_call() {
    let model = with_limit(MockModel::from_turns([
        MockTurn::text("First response").with_usage(usage(1000, 200)),
        MockTurn::text("Second response").with_usage(usage(2000, 300)),
    ]));
    let mut agent = Agent::builder()
        .model(model.clone())
        .context_manager(ContextManagerStrategy::Agentic)
        .printer(false)
        .build()
        .unwrap();
    agent.invoke("First message").await.unwrap();
    agent.invoke("Second message").await.unwrap();
    let text = last_block_text(&model.requests()[1]);
    assert!(text.contains("<context-status>"));
    assert!(text.contains("100,000"));
    assert!(text.contains("<remaining>"));
}

#[tokio::test]
async fn injects_on_first_call_when_token_estimation_succeeds() {
    let model = with_limit(MockModel::new().with_turn(MockTurn::text("First response").with_usage(usage(1000, 200))));
    let mut agent = Agent::builder()
        .model(model.clone())
        .context_manager(ContextManagerStrategy::Agentic)
        .printer(false)
        .build()
        .unwrap();
    agent.invoke("First message").await.unwrap();
    let text = last_block_text(&model.requests()[0]);
    assert!(text.contains("<context-status>"));
    assert!(text.contains("100,000"));
}

#[tokio::test]
async fn stores_its_summary_as_text() {
    let model = MockModel::from_turns([MockTurn::text("a summary"), MockTurn::text("reply")]);
    model
        .update_config(BaseModelConfig {
            model_id: Some("claude-sonnet-5-5".into()),
            ..BaseModelConfig::default()
        })
        .unwrap();
    assert_eq!(model.model_info().capabilities.server_side_summary, Some(true));
    let messages = vec![
        Message::user("task"),
        Message::assistant("old1"),
        Message::user("old2"),
        Message::assistant("old3"),
        Message::user("recent"),
    ];
    let tokens = model
        .count_tokens(&messages[1..4], CountTokensOptions::default())
        .await
        .unwrap();
    let mut agent = Agent::builder()
        .model(model.clone())
        .messages(messages)
        .printer(false)
        .build()
        .unwrap();
    let strategy = crate::context_manager::Offload::summarize(OffloadTarget::All, SummarizeConfig::default())
        .unwrap()
        .when(OffloadConditions {
            context_utilization: Some("80%".into()),
            preserve_recent: Some(1.into()),
            ..OffloadConditions::default()
        })
        .unwrap();
    let mut state = ContextState::new(&mut agent.local, 0.9);
    assert!(strategy.apply(&mut state).await.unwrap());
    agent.invoke("next").await.unwrap();
    let marker = super::super::placeholder::offload_placeholder(
        crate::types::OffloadMethod::Summarize,
        &super::super::placeholder::format_summarized(
            super::super::placeholder::REMOVED_MESSAGES,
            tokens,
            Some("a summary"),
        ),
        None,
        tokens,
    );
    let shape: Vec<(crate::types::Role, Vec<ContentBlock>)> = agent.messages()[..3]
        .iter()
        .map(|message| (message.role, message.content.clone()))
        .collect();
    assert_eq!(
        shape,
        [
            (crate::types::Role::User, vec![ContentBlock::text("task")]),
            (crate::types::Role::Assistant, vec![ContentBlock::Text(marker)]),
            (crate::types::Role::User, vec![ContentBlock::text("recent")]),
        ]
    );
    let sent_summary = model
        .requests()
        .iter()
        .flat_map(|request| request.messages.iter().flat_map(|message| message.content.clone()))
        .any(|block| matches!(block, ContentBlock::Summary(_)));
    assert!(!sent_summary);
}

// A size-only threshold keeps unmeasured media until the model receives it (#6195).
#[tokio::test]
async fn sends_the_model_a_new_tool_image_when_targeting_all_tools_or_a_named_tool() {
    use crate::types::{ImageBlock, ImageFormat, ImageSource, Toggle, ToolResultBlock, ToolResultContent};

    for target in [OffloadTarget::ToolResults, OffloadTarget::tools(["tool::readFile"])] {
        let image = ImageBlock::new(ImageFormat::Png, ImageSource::Bytes(vec![0; 4000]));
        let tool_image = image.clone();
        let read_file = crate::test_support::MockTool::new("readFile")
            .with_description("reads an image")
            .with_result(move |context| {
                ToolResultBlock::success(
                    context.tool_use().tool_use_id.clone(),
                    vec![ToolResultContent::Image(tool_image.clone())],
                )
                .into()
            });
        let model = MockModel::new()
            .with_turn(MockTurn::content([crate::types::ToolUseBlock::new(
                "readFile",
                "image-1",
                serde_json::json!({}),
            )]))
            .with_turn("done");
        let drop = crate::context_manager::Offload::drop(target.clone())
            .unwrap()
            .when(OffloadConditions {
                block_threshold: Some(500.into()),
                ..OffloadConditions::default()
            })
            .unwrap();
        let mut agent = Agent::builder()
            .model(model.clone())
            .tools([crate::tools::ToolSource::from(read_file)])
            .printer(false)
            .context_manager(ContextManagerStrategy::Config(ContextManagerConfig {
                strategies: Some(vec![drop.into()]),
                archive: Some(Toggle::Off),
            }))
            .build()
            .unwrap();

        agent.invoke("describe the image").await.unwrap();

        let requests = model.requests();
        assert_eq!(requests.len(), 2, "{target:?}");
        assert_eq!(
            requests[1].messages[2].content,
            [ContentBlock::ToolResult(ToolResultBlock::success(
                "image-1",
                vec![ToolResultContent::Image(image)],
            ))],
            "{target:?}"
        );
    }
}

#[tokio::test]
async fn stores_and_sends_the_model_its_text_and_resolves_the_tool_use_id_to_the_original() {
    let rows: String = (1..=5000)
        .map(|index| format!("row-{index}"))
        .collect::<Vec<_>>()
        .join("\n");
    let tool_rows = rows.clone();
    let tool = crate::test_support::MockTool::new("rows")
        .with_description("lists rows")
        .with_result(move |context| {
            crate::types::ToolResultBlock::success(
                context.tool_use().tool_use_id.clone(),
                vec![crate::types::ToolResultContent::text(tool_rows.clone())],
            )
            .into()
        });
    let model = MockModel::new()
        .with_turn(MockTurn::content([crate::types::ToolUseBlock::new(
            "rows",
            "tu-1",
            serde_json::json!({}),
        )]))
        .with_turn("done");
    let truncate = crate::context_manager::Offload::truncate(
        OffloadTarget::ToolResults,
        crate::context_manager::TruncateConfig {
            preview_tokens: Some(100.0),
            ..Default::default()
        },
    )
    .unwrap()
    .when(OffloadConditions {
        block_threshold: Some(200.into()),
        ..OffloadConditions::default()
    })
    .unwrap();
    let mut agent = Agent::builder()
        .model(model.clone())
        .tools([crate::tools::ToolSource::from(tool)])
        .printer(false)
        .context_manager(ContextManagerStrategy::Config(ContextManagerConfig {
            strategies: Some(vec![truncate.into()]),
            ..ContextManagerConfig::default()
        }))
        .build()
        .unwrap();
    agent.invoke("list the rows").await.unwrap();
    let ContentBlock::ToolResult(result) = &agent.messages()[2].content[0] else {
        panic!("not a tool result");
    };
    let crate::types::ToolResultContent::Text(stored) = &result.content[0] else {
        panic!("not text");
    };
    let offloaded = stored.offloaded.as_ref().expect("a placeholder");
    assert_eq!(offloaded.method, crate::types::OffloadMethod::Truncate);
    assert_eq!(offloaded.reference.as_deref(), Some("tu-1"));
    assert!(offloaded.tokens.is_some());
    assert!(stored.text.ends_with(" [ref: tu-1]"));
    let sent = &model.requests()[1].messages[2].content[0];
    let ContentBlock::ToolResult(sent) = sent else {
        panic!("not a tool result");
    };
    let crate::types::ToolResultContent::Text(received) = &sent.content[0] else {
        panic!("not text");
    };
    assert_eq!(received.text, stored.text);
    let archive = agent.context_manager().unwrap().archive().unwrap();
    for reference in ["tu-1", "tu-1_0"] {
        let input = serde_json::from_value(serde_json::json!({"reference": reference, "pattern": "row-4321"})).unwrap();
        let found = super::super::retrieval_tool::retrieve_context(&archive, input, 40_000)
            .await
            .unwrap();
        assert!(found.as_str().unwrap().contains("row-4321"), "{reference}");
    }
}
