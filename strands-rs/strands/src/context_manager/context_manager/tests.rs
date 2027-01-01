//! Tests for the context manager, including its tool registration.

use std::sync::atomic::AtomicBool;

use super::*;
use crate::agent::InvocationState;
use crate::context_manager::placeholder::is_offloaded_content;
use crate::context_manager::retrieval_tool::RETRIEVAL_TOOL_NAME;
use crate::context_manager::test_support::{
    TestModel, agent_with, assistant, tool_result_message, tool_use_message, user,
};
use crate::error::ContextWindowOverflowError;
use crate::logging::forget_warning;
use crate::models::{CountTokensOptions, Model};
use crate::plugins::PluginRegistry;
use crate::test_support::record_logs;
use crate::types::{ContentBlock, Message, Role, ToolResultBlock, ToolResultContent};

struct Scripted {
    acts: bool,
    fails: bool,
    called: Arc<AtomicBool>,
    init_called: Arc<AtomicBool>,
    utilization: Arc<Mutex<Option<f64>>>,
}

impl Scripted {
    fn new(acts: bool) -> Self {
        Self {
            acts,
            fails: false,
            called: Arc::default(),
            init_called: Arc::default(),
            utilization: Arc::default(),
        }
    }
}

#[async_trait]
impl ContextStrategy for Scripted {
    fn name(&self) -> &str {
        "test"
    }

    fn init(&self, _agent: &mut LocalAgent, _archive: Option<&Archive>) -> Result<()> {
        self.init_called.store(true, Ordering::Relaxed);
        Ok(())
    }

    async fn apply(&self, context: &mut ContextState<'_>) -> Result<bool> {
        self.called.store(true, Ordering::Relaxed);
        *self.utilization.lock().unwrap() = Some(context.utilization);
        if self.fails {
            return Err(Error::other("summarizer rejected"));
        }
        Ok(self.acts)
    }
}

fn manager_with(strategy: impl ContextStrategy) -> ContextManager {
    ContextManager::new(ContextManagerConfig {
        strategies: Some(vec![strategy.into()]),
        ..ContextManagerConfig::default()
    })
    .unwrap()
}

fn model(count: u64, utilization: f64) -> Arc<TestModel> {
    Arc::new(
        TestModel::new()
            .with_count(move |_| count)
            .with_utilization(move |_| utilization),
    )
}

async fn installed(manager: &ContextManager, model: Arc<dyn Model>, messages: Vec<Message>) -> LocalAgent {
    let mut agent = agent_with(model, messages);
    manager.init_agent(&mut agent).await.unwrap();
    agent
}

async fn fire_overflow(agent: &mut LocalAgent) -> bool {
    fire_after_model_call(agent, Some(ContextWindowOverflowError::new("overflow").into())).await
}

async fn fire_after_model_call(agent: &mut LocalAgent, error: Option<Error>) -> bool {
    let hooks = agent.hooks().clone();
    let model = agent.model().clone();
    let mut event = AfterModelCallEvent::new(agent, InvocationState::new(), model, 1);
    if let Some(error) = error {
        event = event.with_error(error);
    }
    hooks.invoke(&mut event).await.unwrap();
    event.retry()
}

async fn fire_before_model_call(agent: &mut LocalAgent, projected: u64) {
    let hooks = agent.hooks().clone();
    let model = agent.model().clone();
    let mut event =
        BeforeModelCallEvent::new(agent, InvocationState::new(), model).with_projected_input_tokens(projected);
    hooks.invoke(&mut event).await.unwrap();
}

fn alternating(texts: &[&str]) -> Vec<Message> {
    texts
        .iter()
        .enumerate()
        .map(|(index, text)| if index % 2 == 0 { user(text) } else { assistant(text) })
        .collect()
}

#[test]
fn has_correct_plugin_name() {
    let manager = ContextManager::new(ContextManagerConfig::default()).unwrap();
    assert_eq!(manager.name(), "strands:context-manager");
}

#[test]
fn accepts_custom_strategies() {
    let manager = manager_with(Scripted::new(false));
    assert_eq!(manager.strategies.len(), 2);
}

#[test]
fn returns_a_context_manager_instance_as_is() {
    let manager = manager_with(Scripted::new(false));
    let resolved = ContextManager::from_strategy(Some(manager.clone().into()))
        .unwrap()
        .unwrap();
    assert_eq!(resolved, manager);
}

#[tokio::test]
async fn registers_after_model_call_event_hook() {
    let manager = Arc::new(ContextManager::new(ContextManagerConfig::default()).unwrap());
    let agent = installed(&manager, Arc::new(TestModel::new()), Vec::new()).await;
    assert!(!agent.hooks().is_empty());
}

#[tokio::test]
async fn initializes_strategies_with_init_context() {
    let strategy = Scripted::new(false);
    let init_called = strategy.init_called.clone();
    let manager = manager_with(strategy);
    installed(&manager, Arc::new(TestModel::new()), Vec::new()).await;
    assert!(init_called.load(Ordering::Relaxed));
}

#[tokio::test]
async fn uses_an_explicitly_configured_scoped_archive_storage_as_the_exact_root() {
    let storage = InMemoryStorage::new();
    let manager = Arc::new(
        ContextManager::new(ContextManagerConfig {
            archive: Some(
                crate::context_manager::ArchiveConfig {
                    storage: Some(Arc::new(storage.namespace("team").unwrap())),
                    ..Default::default()
                }
                .into(),
            ),
            ..ContextManagerConfig::default()
        })
        .unwrap(),
    );
    installed(&manager, Arc::new(TestModel::new()), Vec::new()).await;
    manager.archive().unwrap().store("tool-1", 0, b"{}").await.unwrap();
    assert_eq!(storage.list("").await.unwrap(), ["team/tool-1_0"]);
}

#[tokio::test]
async fn keeps_the_per_agent_root_under_a_scoped_agent_storage() {
    let storage = InMemoryStorage::new();
    let manager = Arc::new(ContextManager::new(ContextManagerConfig::default()).unwrap());
    let mut agent = agent_with(Arc::new(TestModel::new()), Vec::new());
    agent.set_session_id("test-ses".into());
    agent.set_storage(Some(Arc::new(storage.namespace("tenant").unwrap())));
    manager.init_agent(&mut agent).await.unwrap();
    manager.archive().unwrap().store("tool-1", 0, b"{}").await.unwrap();
    assert_eq!(
        storage.list("").await.unwrap(),
        ["tenant/context/test-ses/scopes/agent/test-agent/tool-1_0"]
    );
}

#[tokio::test]
async fn does_not_overwrite_an_archived_original_with_a_seeded_preview() {
    let storage = InMemoryStorage::new();
    let view = Arc::new(storage.namespace("team").unwrap());
    view.write("tu-1_0", br#"{"text":"original full result"}"#)
        .await
        .unwrap();
    let preview = Message::new(
        Role::User,
        vec![ContentBlock::ToolResult(ToolResultBlock::success(
            "tu-1",
            vec![ToolResultContent::Text(crate::types::TextBlock::offloaded(
                "[Truncated: 1 block, ~7,500 tokens] preview [ref: tu-1]",
                crate::types::Offloaded::new(crate::types::OffloadMethod::Truncate).with_reference("tu-1"),
            ))],
        ))],
    );
    let manager = Arc::new(
        ContextManager::new(ContextManagerConfig {
            archive: Some(
                crate::context_manager::ArchiveConfig {
                    storage: Some(view),
                    ..Default::default()
                }
                .into(),
            ),
            ..ContextManagerConfig::default()
        })
        .unwrap(),
    );
    installed(&manager, Arc::new(TestModel::new()), vec![preview]).await;
    assert_eq!(
        manager.archive().unwrap().retrieve("tu-1_0").await.unwrap(),
        Some(serde_json::json!({"text": "original full result"}))
    );
}

#[tokio::test]
async fn does_not_overwrite_an_archived_original_with_a_text_only_preview() {
    let storage = InMemoryStorage::new();
    let view = Arc::new(storage.namespace("team").unwrap());
    view.write("tu-1_0", br#"{"text":"original full result"}"#)
        .await
        .unwrap();
    view.write("msg-1_0", br#"{"text":"original user text"}"#)
        .await
        .unwrap();
    let restored = Message::new(
        Role::User,
        vec![
            ContentBlock::text("[Truncated: ~2,000 tokens] original [ref: msg-1_0]"),
            ContentBlock::ToolResult(ToolResultBlock::success(
                "tu-1",
                vec![ToolResultContent::text(
                    "[Truncated: 1 block, ~7,500 tokens] preview [ref: tu-1_0]",
                )],
            )),
        ],
    )
    .with_tracking_id("msg-1");
    let manager = Arc::new(
        ContextManager::new(ContextManagerConfig {
            archive: Some(
                crate::context_manager::ArchiveConfig {
                    storage: Some(view),
                    ..Default::default()
                }
                .into(),
            ),
            ..ContextManagerConfig::default()
        })
        .unwrap(),
    );
    installed(&manager, Arc::new(TestModel::new()), vec![restored]).await;
    let archive = manager.archive().unwrap();
    assert_eq!(
        archive.retrieve("tu-1_0").await.unwrap(),
        Some(serde_json::json!({"text": "original full result"}))
    );
    assert_eq!(
        archive.retrieve("msg-1_0").await.unwrap(),
        Some(serde_json::json!({"text": "original user text"}))
    );
}

#[tokio::test]
async fn runs_strategies_on_context_window_overflow_error_and_sets_retry() {
    let strategy = Scripted::new(true);
    let called = strategy.called.clone();
    let manager = manager_with(strategy);
    let mut agent = installed(&manager, model(0, 0.0), Vec::new()).await;
    assert!(fire_overflow(&mut agent).await);
    assert!(called.load(Ordering::Relaxed));
}

#[tokio::test]
async fn does_not_run_strategies_on_non_overflow_errors() {
    let strategy = Scripted::new(true);
    let called = strategy.called.clone();
    let manager = manager_with(strategy);
    let mut agent = installed(&manager, model(0, 0.0), Vec::new()).await;
    assert!(!fire_after_model_call(&mut agent, Some(Error::other("some other error"))).await);
    assert!(!called.load(Ordering::Relaxed));
}

#[tokio::test]
async fn truncates_when_utilization_remains_ge_1_0_after_strategies() {
    let messages = alternating(&[
        "system",
        "response 1",
        "msg 2",
        "response 2",
        "msg 3",
        "response 3",
        "msg 4",
        "response 4",
        "msg 5",
        "response 5",
    ]);
    let manager = manager_with(Scripted::new(false));
    let mut agent = installed(&manager, model(10000, 1.5), messages).await;
    assert!(fire_overflow(&mut agent).await);
    assert!(agent.messages().len() < 10);
}

#[tokio::test]
async fn truncates_when_a_strategy_throws() {
    let messages: Vec<Message> = (0..10)
        .map(|index| {
            if index % 2 == 0 {
                user(&format!("msg {index}"))
            } else {
                assistant(&format!("msg {index}"))
            }
        })
        .collect();
    let mut strategy = Scripted::new(false);
    strategy.fails = true;
    let manager = manager_with(strategy);
    let mut agent = installed(&manager, model(10000, 1.5), messages).await;
    assert!(fire_overflow(&mut agent).await);
    assert!(agent.messages().len() < 10);
}

#[tokio::test]
async fn continues_when_the_recount_after_a_strategy_fails() {
    let first = Scripted::new(true);
    let second = Scripted::new(false);
    let second_called = second.called.clone();
    let manager = Arc::new(
        ContextManager::new(ContextManagerConfig {
            strategies: Some(vec![first.into(), second.into()]),
            ..ContextManagerConfig::default()
        })
        .unwrap(),
    );
    let failing = Arc::new(TestModel::new().with_utilization(|_| 0.9).with_failing_count());
    let mut agent = installed(&manager, failing, alternating(&["a", "b"])).await;
    fire_before_model_call(&mut agent, 100).await;
    assert!(second_called.load(Ordering::Relaxed));
}

/// Serializes the tests that emit or expect the one-time count-failure warning, since a warning
/// one test emits is not emitted again in another.
static COUNT_WARNING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn serial() -> tokio::sync::MutexGuard<'static, ()> {
    COUNT_WARNING.lock().await
}

/// An agent of its own id, so a warning keyed on the id would be emitted once for each.
fn agent_named(id: &str, model: Arc<dyn Model>) -> LocalAgent {
    let mut agent = LocalAgent::new(id, model);
    *agent.messages_mut() = alternating(&["a", "b"]);
    agent
}

#[tokio::test]
async fn runs_on_a_zero_count_when_the_count_fails_and_nothing_is_projected() {
    let _serial = serial().await;
    let strategy = Scripted::new(false);
    let utilization = strategy.utilization.clone();
    let manager = manager_with(strategy);
    let failing = Arc::new(
        TestModel::new()
            .with_utilization(|tokens| if tokens == 0 { 0.0 } else { 0.9 })
            .with_failing_count(),
    );
    let mut agent = installed(&manager, failing, alternating(&["a", "b"])).await;

    fire_before_model_call_unprojected(&mut agent).await;

    assert_eq!(*utilization.lock().unwrap(), Some(0.0));
}

/// Running unmeasured ahead of the limit means not reducing at all, which is worth saying — but a
/// counting API stays down for more than one turn and a server builds an agent per request, so
/// saying it per turn, or per agent, floods the logs
/// (<https://github.com/strands-agents/harness-sdk/pull/7174>). Each turn still records which
/// agent hit it and why, one level down.
#[tokio::test]
async fn warns_once_a_process_that_a_failing_count_stops_reduction_ahead_of_the_limit() {
    let _serial = serial().await;
    forget_warning(COUNT_FAILURE_WARNING);
    let (logs, _guard) = record_logs();
    let manager = manager_with(Scripted::new(false));
    let failing = Arc::new(TestModel::new().with_utilization(|_| 0.9).with_failing_count());
    let mut first = agent_named("first-count-agent", failing.clone());
    let mut second = agent_named("second-count-agent", failing);
    manager.init_agent(&mut first).await.unwrap();
    manager.init_agent(&mut second).await.unwrap();

    fire_before_model_call_unprojected(&mut first).await;
    fire_before_model_call_unprojected(&mut first).await;
    fire_before_model_call_unprojected(&mut second).await;

    let text = logs.text();
    assert_eq!(text.matches(COUNT_FAILURE_WARNING).count(), 1, "{text}");
    assert_eq!(
        text.matches("| token count failed").count(),
        3,
        "a turn went unrecorded: {text}"
    );
    assert!(text.contains("agent_id=<second-count-agent>, error=<"), "{text}");
}

/// An overflow pass skips the utilization check, so a count it could not get changed nothing and
/// warning about it would be noise.
#[tokio::test]
async fn does_not_warn_about_a_failing_count_on_overflow() {
    let (logs, _guard) = record_logs();
    let manager = manager_with(Scripted::new(true));
    let failing = Arc::new(TestModel::new().with_utilization(|_| 0.0).with_failing_count());
    let mut agent = installed(&manager, failing, alternating(&["a", "b"])).await;

    assert!(fire_overflow(&mut agent).await);

    let warnings = logs.text();
    let warnings: Vec<&str> = warnings
        .lines()
        .filter(|line| line.contains("WARN") && line.contains("token count failed"))
        .collect();
    assert!(warnings.is_empty(), "{warnings:?}");
}

#[tokio::test]
async fn still_reduces_on_overflow_when_the_count_fails() {
    let manager = manager_with(Scripted::new(true));
    let failing = Arc::new(TestModel::new().with_utilization(|_| 0.0).with_failing_count());
    let mut agent = installed(&manager, failing, alternating(&["a", "b"])).await;

    assert!(fire_overflow(&mut agent).await);
}

/// The marker a removal leaves states the tokens it stands for, so a count the provider cannot
/// give must not fail the reduction the overflow depends on.
#[tokio::test]
async fn emergency_truncate_marks_removed_tokens_when_the_count_fails() {
    let messages = alternating(&["system", "r1", "m2", "r2", "m3", "r3", "m4", "r4"]);
    let manager = manager_with(Scripted::new(false));
    let failing = Arc::new(TestModel::new().with_utilization(|_| 1.5).with_failing_count());
    let mut agent = installed(&manager, failing, messages).await;

    assert!(fire_overflow(&mut agent).await);

    assert!(agent.messages().len() < 8, "nothing was removed");
    let marked = agent
        .messages()
        .iter()
        .flat_map(|message| &message.content)
        .any(|block| matches!(block, ContentBlock::Text(text) if text.offloaded.is_some()));
    assert!(marked, "the removal left no marker");
}

#[tokio::test]
async fn does_not_truncate_on_non_overflow_when_utilization_is_below_1_0() {
    let messages = alternating(&["system", "response 1", "msg 2", "response 2", "msg 3", "response 3"]);
    let manager = manager_with(Scripted::new(false));
    let mut agent = installed(&manager, model(100, 0.5), messages).await;
    fire_before_model_call(&mut agent, 100).await;
    assert_eq!(agent.messages().len(), 6);
}

#[tokio::test]
async fn emergency_truncate_fires_when_estimate_undercounts_on_overflow() {
    let messages = alternating(&[
        "system",
        "response 1",
        "msg 2",
        "response 2",
        "msg 3",
        "response 3",
        "msg 4",
        "response 4",
    ]);
    let manager = manager_with(Scripted::new(false));
    let mut agent = installed(&manager, model(100, 0.5), messages).await;
    assert!(fire_overflow(&mut agent).await);
    assert!(agent.messages().len() < 8);
}

#[tokio::test]
async fn caps_retries_at_3_and_stops_setting_retry() {
    let messages = alternating(&["system", "a", "b", "c", "d", "e", "f", "g", "h", "i"]);
    let manager = manager_with(Scripted::new(false));
    let mut agent = installed(&manager, model(10000, 1.5), messages).await;
    for _ in 0..3 {
        assert!(fire_overflow(&mut agent).await);
    }
    assert!(!fire_overflow(&mut agent).await);
}

#[tokio::test]
async fn resets_retry_counter_on_successful_non_overflow_model_call() {
    let mut messages = vec![user("system")];
    for index in 0..20 {
        messages.push(assistant(&format!("r{index}")));
        messages.push(user(&format!("m{index}")));
    }
    let manager = manager_with(Scripted::new(false));
    let mut agent = installed(&manager, model(10000, 1.5), messages).await;
    for _ in 0..2 {
        assert!(fire_overflow(&mut agent).await);
    }
    fire_after_model_call(&mut agent, None).await;
    for _ in 0..3 {
        assert!(fire_overflow(&mut agent).await);
    }
}

#[tokio::test]
async fn preserves_the_first_message_content() {
    let messages = alternating(&["system prompt", "r1", "m2", "r2", "m3", "r3", "m4", "r4", "m5", "r5"]);
    let manager = manager_with(Scripted::new(false));
    let mut agent = installed(&manager, model(10000, 1.5), messages).await;
    fire_overflow(&mut agent).await;
    assert_eq!(agent.messages()[0].content[0].as_text(), Some("system prompt"));
}

#[tokio::test]
async fn does_not_orphan_tool_use_tool_result_pairs_in_preserved_region() {
    let mut messages = vec![
        user("system"),
        tool_use_message("tu-1", "myTool"),
        tool_result_message("result", "tu-1"),
    ];
    messages.extend(
        alternating(&["after tool", "m4", "r4", "m5", "r5", "m6", "r6", "m7", "r7"])
            .into_iter()
            .map(|message| {
                let role = if message.role == Role::User {
                    Role::Assistant
                } else {
                    Role::User
                };
                Message::new(role, message.content)
            }),
    );
    let manager = manager_with(Scripted::new(false));
    let mut agent = installed(&manager, model(10000, 1.5), messages).await;
    fire_overflow(&mut agent).await;
    let blocks: Vec<&ContentBlock> = agent.messages().iter().flat_map(|message| &message.content).collect();
    let has_use = blocks
        .iter()
        .any(|block| matches!(block, ContentBlock::ToolUse(tool_use) if tool_use.name == "myTool"));
    let has_result = blocks
        .iter()
        .any(|block| matches!(block, ContentBlock::ToolResult(result) if result.tool_use_id == "tu-1"));
    if has_use {
        assert!(has_result);
    }
}

#[tokio::test]
async fn does_not_truncate_when_messages_le_3() {
    let manager = manager_with(Scripted::new(false));
    let mut agent = installed(&manager, model(10000, 1.5), alternating(&["system", "r1", "m2"])).await;
    fire_overflow(&mut agent).await;
    assert_eq!(agent.messages().len(), 3);
}

#[tokio::test]
async fn runs_strategies_with_projected_input_tokens() {
    let strategy = Scripted::new(false);
    let utilization = strategy.utilization.clone();
    let manager = manager_with(strategy);
    let model = Arc::new(TestModel::new().with_utilization(|tokens| tokens as f64 / 10000.0));
    let mut agent = installed(&manager, model, Vec::new()).await;
    fire_before_model_call(&mut agent, 5000).await;
    assert_eq!(*utilization.lock().unwrap(), Some(0.5));
}

#[tokio::test]
async fn registers_retrieve_context_after_plugin_initialization() {
    let manager: Arc<dyn Plugin> = Arc::new(ContextManager::new(ContextManagerConfig::default()).unwrap());
    let mut agent = agent_with(Arc::new(TestModel::new()), Vec::new());
    PluginRegistry::new(vec![manager]).initialize(&mut agent).await.unwrap();
    assert!(agent.tool_registry().get(RETRIEVAL_TOOL_NAME).is_some());
}

#[tokio::test]
async fn does_not_register_retrieve_context_when_archive_is_disabled() {
    let manager: Arc<dyn Plugin> = Arc::new(
        ContextManager::new(ContextManagerConfig {
            archive: Some(false.into()),
            ..ContextManagerConfig::default()
        })
        .unwrap(),
    );
    let mut agent = agent_with(Arc::new(TestModel::new()), Vec::new());
    PluginRegistry::new(vec![manager]).initialize(&mut agent).await.unwrap();
    assert!(agent.tool_registry().get(RETRIEVAL_TOOL_NAME).is_none());
}

#[tokio::test]
async fn keeps_the_archive_but_not_the_tool_when_the_retrieval_tool_is_off() {
    let manager = Arc::new(
        ContextManager::new(ContextManagerConfig {
            archive: Some(
                crate::context_manager::ArchiveConfig {
                    retrieval_tool: Some(false),
                    ..Default::default()
                }
                .into(),
            ),
            ..ContextManagerConfig::default()
        })
        .unwrap(),
    );
    let mut agent = agent_with(Arc::new(TestModel::new()), Vec::new());
    PluginRegistry::new(vec![manager.clone() as Arc<dyn Plugin>])
        .initialize(&mut agent)
        .await
        .unwrap();
    assert!(agent.tool_registry().get(RETRIEVAL_TOOL_NAME).is_none());
    assert!(manager.archive().is_some());
    assert!(!manager.archive_is_durable());
}

#[tokio::test]
async fn backfills_archive_from_pre_existing_messages_at_init() {
    let text = "restored content ".repeat(500);
    let manager = Arc::new(ContextManager::new(ContextManagerConfig::default()).unwrap());
    installed(
        &manager,
        Arc::new(TestModel::new()),
        vec![tool_result_message(&text, "tool-123")],
    )
    .await;
    let archive = manager.archive().unwrap();
    let keys = archive.list("").await.unwrap();
    assert_eq!(keys.len(), 1);
    assert_eq!(
        archive.retrieve(&keys[0]).await.unwrap().unwrap()["text"],
        serde_json::json!(text)
    );
}

#[tokio::test]
async fn archives_messages_as_they_arrive_and_skips_retrieval_results() {
    let manager = Arc::new(ContextManager::new(ContextManagerConfig::default()).unwrap());
    let mut agent = installed(&manager, Arc::new(TestModel::new()), Vec::new()).await;
    for message in [
        tool_use_message("call-1", RETRIEVAL_TOOL_NAME),
        tool_result_message("retrieved", "call-1"),
        tool_result_message("fresh", "call-2"),
    ] {
        agent.messages_mut().push(message.clone());
        let hooks = agent.hooks().clone();
        let mut event = MessageAddedEvent::new(&mut agent, InvocationState::new(), message);
        hooks.invoke(&mut event).await.unwrap();
    }
    assert_eq!(manager.archive().unwrap().list("").await.unwrap(), ["call-2_0"]);
}

#[tokio::test]
async fn reports_a_durable_archive_for_persistent_storage() {
    let dir = tempfile::tempdir().unwrap();
    let manager = Arc::new(
        ContextManager::new(ContextManagerConfig {
            archive: Some(
                crate::context_manager::ArchiveConfig {
                    storage: Some(Arc::new(crate::storage::LocalFileStorage::new(dir.path()))),
                    ..Default::default()
                }
                .into(),
            ),
            ..ContextManagerConfig::default()
        })
        .unwrap(),
    );
    installed(&manager, Arc::new(TestModel::new()), Vec::new()).await;
    assert!(manager.archive_is_durable());
    assert_eq!(manager.archive().unwrap().storage_type_name(), "LocalFileStorage");
}

#[tokio::test]
async fn gives_each_agent_of_a_shared_manager_its_own_archive() {
    let manager = Arc::new(ContextManager::new(ContextManagerConfig::default()).unwrap());
    let mut first = LocalAgent::new("first", Arc::new(TestModel::new()));
    *first.messages_mut() = vec![tool_result_message("first content", "call-first")];
    let mut second = LocalAgent::new("second", Arc::new(TestModel::new()));
    *second.messages_mut() = vec![tool_result_message("second content", "call-second")];
    for agent in [&mut first, &mut second] {
        PluginRegistry::new(vec![manager.clone() as Arc<dyn Plugin>])
            .initialize(agent)
            .await
            .unwrap();
    }

    let first_archive = first.context_archive().unwrap().clone();
    let second_archive = second.context_archive().unwrap().clone();
    assert_eq!(first_archive.list("").await.unwrap(), ["call-first_0"]);
    assert_eq!(second_archive.list("").await.unwrap(), ["call-second_0"]);
    assert_eq!(manager.archive().unwrap().list("").await.unwrap(), ["call-second_0"]);

    let message = tool_result_message("later", "call-later");
    first.messages_mut().push(message.clone());
    let hooks = first.hooks().clone();
    let mut event = MessageAddedEvent::new(&mut first, InvocationState::new(), message);
    hooks.invoke(&mut event).await.unwrap();
    assert_eq!(first_archive.list("").await.unwrap(), ["call-first_0", "call-later_0"]);
    assert_eq!(second_archive.list("").await.unwrap(), ["call-second_0"]);

    let retrieve = first.tool_registry().get(RETRIEVAL_TOOL_NAME).unwrap();
    let second_retrieve = second.tool_registry().get(RETRIEVAL_TOOL_NAME).unwrap();
    assert!(!Arc::ptr_eq(retrieve, second_retrieve));
}

#[tokio::test]
async fn offloads_eagerly_into_the_archive_of_the_agent_the_message_arrived_on() {
    let strategy = Offload::truncate(OffloadTarget::ToolResults, TruncateConfig::default())
        .unwrap()
        .when(OffloadConditions::builder().block_threshold(1500).build())
        .unwrap();
    let manager = Arc::new(
        ContextManager::new(ContextManagerConfig {
            strategies: Some(vec![strategy.into()]),
            ..ContextManagerConfig::default()
        })
        .unwrap(),
    );
    let mut first = LocalAgent::new("first", Arc::new(TestModel::new()));
    let mut second = LocalAgent::new("second", Arc::new(TestModel::new()));
    for agent in [&mut first, &mut second] {
        PluginRegistry::new(vec![manager.clone() as Arc<dyn Plugin>])
            .initialize(agent)
            .await
            .unwrap();
    }
    let first_archive = first.context_archive().unwrap().clone();
    let second_archive = second.context_archive().unwrap().clone();

    // Four characters per token, so the result is over the strategy's 1,500-token threshold.
    let message = tool_result_message(&"x".repeat(1500 * 4 + 100), "tool-1");
    first.messages_mut().push(message.clone());
    let hooks = first.hooks().clone();
    let mut event = MessageAddedEvent::new(&mut first, InvocationState::new(), message);
    hooks.invoke(&mut event).await.unwrap();
    drop(event);

    let ContentBlock::ToolResult(result) = &first.messages()[0].content[0] else {
        panic!("expected a tool result");
    };
    assert!(is_offloaded_content(&result.content[0]));
    assert_eq!(first_archive.list("").await.unwrap(), ["tool-1_0"]);
    assert!(second_archive.list("").await.unwrap().is_empty());
}

async fn fire_before_model_call_unprojected(agent: &mut LocalAgent) {
    let hooks = agent.hooks().clone();
    let model = agent.model().clone();
    let mut event = BeforeModelCallEvent::new(agent, InvocationState::new(), model);
    hooks.invoke(&mut event).await.unwrap();
}

fn without_archive(strategy: impl ContextStrategy) -> ContextManager {
    ContextManager::new(ContextManagerConfig {
        strategies: Some(vec![strategy.into()]),
        archive: Some(Toggle::Off),
    })
    .unwrap()
}

#[tokio::test]
async fn counts_the_system_prompt_and_tool_specs_alongside_the_messages() {
    let model = model(100, 0.5);
    let manager = without_archive(Scripted::new(true));
    let mut agent = agent_with(model.clone(), vec![user("hello")]);
    agent.set_system_prompt(Some(crate::types::SystemPrompt::from("be helpful")));
    agent
        .tool_registry_mut()
        .add(crate::test_support::MockTool::new("lookup"))
        .unwrap();
    manager.init_agent(&mut agent).await.unwrap();
    // No projected input tokens, so the initial gate counts too; both counts see the same inputs.
    fire_before_model_call_unprojected(&mut agent).await;
    let expected = CountTokensOptions {
        system_prompt: Some(crate::types::SystemPrompt::from("be helpful")),
        tool_specs: agent
            .tool_registry()
            .list()
            .iter()
            .map(|tool| tool.tool_spec())
            .collect(),
    };
    assert_eq!(model.count_options(), [expected.clone(), expected]);
}

#[tokio::test]
async fn omits_the_system_prompt_when_the_agent_has_none() {
    let model = model(100, 0.5);
    let manager = without_archive(Scripted::new(false));
    let mut agent = agent_with(model.clone(), vec![user("hello")]);
    manager.init_agent(&mut agent).await.unwrap();
    fire_before_model_call_unprojected(&mut agent).await;
    assert_eq!(model.count_options(), [CountTokensOptions::default()]);
}

// The gate measures the messages it would drop, not the whole request the other gates measure.
#[tokio::test]
async fn leaves_messages_that_fit_the_window_in_the_emergency_truncate_gate() {
    // The request is over the window, the messages are a tenth of it: dropping them cannot be what
    // helps.
    let model = Arc::new(
        TestModel::new()
            .with_count(|_| 1_000)
            .with_utilization(|tokens| tokens as f64 / 10_000.0),
    );
    let manager = without_archive(Scripted::new(false));
    let mut agent = agent_with(model.clone(), alternating(&["a", "b", "c", "d"]));
    agent.set_system_prompt(Some(crate::types::SystemPrompt::from("be helpful")));
    agent
        .tool_registry_mut()
        .add(crate::test_support::MockTool::new("lookup"))
        .unwrap();
    manager.init_agent(&mut agent).await.unwrap();
    fire_before_model_call(&mut agent, 20_000).await;
    assert_eq!(agent.messages().len(), 4);
    assert_eq!(model.count_calls().len(), 1);
}

mod deferred_tool_loading {
    use super::*;
    use crate::Agent;
    use crate::context_manager::{DeferTarget, StrategyEntry, StrategyPresetName};
    use crate::testing::MockModel;
    use crate::tools::{LOAD_TOOLS_TOOL_NAME, ToolSource};

    fn defer(target: DeferTarget) -> StrategyEntry {
        Offload::defer(target).unwrap().into()
    }

    fn config(strategies: Vec<StrategyEntry>) -> ContextManagerConfig {
        ContextManagerConfig {
            strategies: Some(strategies),
            ..ContextManagerConfig::default()
        }
    }

    #[tokio::test]
    async fn registers_the_loader_of_an_offload_defer_strategy_as_a_context_manager_tool() {
        let mut agent = Agent::builder()
            .model(MockModel::new())
            .context_manager(ContextManagerStrategy::Config(config(vec![defer(
                DeferTarget::ToolSpecs,
            )])))
            .printer(false)
            .build()
            .unwrap();

        agent.initialize().await.unwrap();

        assert!(agent.tool_registry().get(RETRIEVAL_TOOL_NAME).is_some());
        assert!(agent.tool_registry().get(LOAD_TOOLS_TOOL_NAME).is_some());
        let tools: Vec<String> = agent
            .context_manager()
            .unwrap()
            .get_tools()
            .into_iter()
            .flat_map(ToolSource::into_tools)
            .map(|tool| tool.name().to_owned())
            .collect();
        assert_eq!(tools, [RETRIEVAL_TOOL_NAME, LOAD_TOOLS_TOOL_NAME]);
    }

    #[tokio::test]
    async fn rejects_an_agent_tool_named_load_tools_when_it_defers_tools() {
        let load_tools = crate::tools::FunctionTool::builder("load_tools", "Load data.")
            .input_schema(serde_json::json!({"type": "object", "properties": {}}))
            .callback(|_, _| async { Ok(serde_json::json!("done")) });
        let mut agent = Agent::builder()
            .model(MockModel::new())
            .tools([load_tools])
            .context_manager(ContextManagerStrategy::Config(config(vec![
                StrategyPresetName::DeferredToolLoading.into(),
            ])))
            .printer(false)
            .build()
            .unwrap();

        assert_eq!(
            agent.initialize().await.unwrap_err().to_string(),
            "contextManager adds a tool named 'load_tools' for Offload.defer and the 'deferredToolLoading' preset, and the agent already has one; rename the agent's tool"
        );
    }

    #[test]
    fn rejects_the_preset_and_offload_defer_or_two_offload_defer_strategies_which_would_share_one_tools_list() {
        for strategies in [
            vec![
                StrategyPresetName::DeferredToolLoading.into(),
                defer(DeferTarget::tools(["!shell"])),
            ],
            vec![defer(DeferTarget::ToolSpecs), defer(DeferTarget::tools(["shell"]))],
        ] {
            assert_eq!(
                ContextManager::new(config(strategies)).unwrap_err().to_string(),
                "contextManager takes one Offload.defer strategy, and the 'deferredToolLoading' preset is one; to change what the preset defers or when, use Offload.defer(target).when(conditions) in its place"
            );
        }
    }
}
