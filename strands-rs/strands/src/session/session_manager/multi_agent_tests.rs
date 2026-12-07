//! Ports the multi-agent cases of `strands-ts/src/session/__tests__/session-manager.test.ts`
//! (`SessionManager — multi-agent`). The orchestrator hooks fire through a mock orchestrator's
//! registry, as the TS `invokeOrchestratorHook` does.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use super::*;
use crate::agent::Agent;
use crate::multiagent::test_support::MockOrchestrator;
use crate::multiagent::{BeforeNodeCallEvent, Graph, MultiAgent, MultiAgentInvokeOptions, NodeResult, Status};
use crate::storage::InMemoryStorage;
use crate::testing::MockModel;
use crate::types::ContentBlock;

const SESSION: &str = "test-session";

/// Storage that counts snapshot reads and writes and can fail the next read.
#[derive(Default)]
struct Spy {
    inner: InMemoryStorage,
    reads: AtomicUsize,
    writes: AtomicUsize,
    fail_next_read: AtomicBool,
}

#[async_trait]
impl Storage for Spy {
    async fn write(&self, key: &str, data: &[u8]) -> Result<()> {
        if key.contains("snapshot_") {
            self.writes.fetch_add(1, Ordering::SeqCst);
        }
        self.inner.write(key, data).await
    }

    async fn read(&self, key: &str) -> Result<Option<Vec<u8>>> {
        if key.ends_with("snapshot_latest.json") {
            self.reads.fetch_add(1, Ordering::SeqCst);
            if self.fail_next_read.swap(false, Ordering::SeqCst) {
                return Err(Error::other("transient read failure"));
            }
        }
        self.inner.read(key).await
    }

    async fn delete(&self, key: &str) -> Result<()> {
        self.inner.delete(key).await
    }

    async fn list(&self, prefix: &str) -> Result<Vec<String>> {
        self.inner.list(prefix).await
    }
}

struct Fixture {
    storage: Arc<Spy>,
    adapter: SnapshotStorageAdapter,
}

impl Fixture {
    fn new() -> Self {
        let storage = Arc::new(Spy::default());
        let view = NamespacedStorage::new(storage.clone(), SESSION_NAMESPACE).unwrap();
        Self {
            adapter: SnapshotStorageAdapter::new(Arc::new(view)),
            storage,
        }
    }

    fn manager(&self, session_id: &str, strategy: Option<MultiAgentSaveLatestStrategy>) -> SessionManager {
        SessionManager::new(SessionManagerConfig {
            storage: Some(self.storage.clone()),
            session_id: Some(session_id.to_owned()),
            multi_agent_save_latest_on: strategy,
            ..SessionManagerConfig::default()
        })
        .unwrap()
    }

    fn location(&self, session_id: &str, scope: Scope, id: &str) -> SnapshotLocation {
        SnapshotLocation::new(session_id, scope, id)
    }

    async fn latest(&self, session_id: &str, id: &str) -> Option<Snapshot> {
        let location = self.location(session_id, Scope::MultiAgent, id);
        self.adapter.load_snapshot(&location, None).await.unwrap()
    }

    async fn store_state(&self, id: &str, state: &MultiAgentState) {
        let snapshot = multi_agent_snapshot::take_snapshot(id, Some(state), None).unwrap();
        let location = self.location(SESSION, Scope::MultiAgent, id);
        self.adapter
            .save_snapshot(&location, LATEST_SNAPSHOT_ID, true, &snapshot)
            .await
            .unwrap();
    }
}

fn state_with_steps(steps: u64) -> MultiAgentState {
    let mut state = MultiAgentState::new(["a"]);
    state.steps = steps;
    state
}

async fn fire_before(orchestrator: &MockOrchestrator, state: &mut MultiAgentState) -> Result<()> {
    let mut event = BeforeMultiAgentInvocationEvent::new(orchestrator, state, Default::default());
    orchestrator.hooks.invoke(&mut event).await
}

async fn fire_after_node(orchestrator: &MockOrchestrator, state: &mut MultiAgentState) {
    let mut event = AfterNodeCallEvent::new(orchestrator, state, "a", Default::default(), None);
    orchestrator.hooks.invoke(&mut event).await.unwrap();
}

async fn fire_after(orchestrator: &MockOrchestrator, state: &mut MultiAgentState) {
    let mut event = AfterMultiAgentInvocationEvent::new(orchestrator, state, Default::default());
    orchestrator.hooks.invoke(&mut event).await.unwrap();
}

async fn attach(manager: &SessionManager, orchestrator: &MockOrchestrator) {
    manager.init_multi_agent(orchestrator).await.unwrap();
}

// --- initMultiAgent -----------------------------------------------------------------------------

#[tokio::test]
async fn registers_before_multi_agent_invocation_event_hook() {
    let fixture = Fixture::new();
    let orchestrator = MockOrchestrator::new("test-graph");
    attach(&fixture.manager("test", None), &orchestrator).await;
    fixture.store_state("test-graph", &state_with_steps(4)).await;
    let mut state = MultiAgentState::new(["a"]);
    let mut event = BeforeMultiAgentInvocationEvent::new(&orchestrator, &mut state, Default::default());
    orchestrator.hooks.invoke(&mut event).await.unwrap();
    assert_eq!(fixture.storage.reads.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn registers_after_node_call_event_hook_by_default_node_strategy() {
    let fixture = Fixture::new();
    let orchestrator = MockOrchestrator::new("test-graph");
    attach(&fixture.manager("test", None), &orchestrator).await;
    assert_eq!(orchestrator.hooks.len(), 3);
}

#[tokio::test]
async fn registers_after_multi_agent_invocation_event_hook_when_strategy_is_invocation() {
    let fixture = Fixture::new();
    let orchestrator = MockOrchestrator::new("test-graph");
    attach(
        &fixture.manager("test", Some(MultiAgentSaveLatestStrategy::Invocation)),
        &orchestrator,
    )
    .await;
    assert_eq!(orchestrator.hooks.len(), 2);
    fire_after(&orchestrator, &mut MultiAgentState::default()).await;
    assert!(fixture.latest("test", "test-graph").await.is_some());
}

#[tokio::test]
async fn init_multi_agent_requires_a_configured_storage() {
    let manager = SessionManager::new(SessionManagerConfig::default()).unwrap();
    let error = manager
        .init_multi_agent(&MockOrchestrator::new("test-graph"))
        .await
        .unwrap_err();
    assert_eq!(error.to_string(), NO_MULTI_AGENT_STORAGE_ERROR);
}

// --- saveSnapshot / restoreSnapshot -------------------------------------------------------------

#[tokio::test]
async fn saves_orchestrator_snapshot_as_latest() {
    let fixture = Fixture::new();
    let manager = fixture.manager(SESSION, None);
    manager
        .save_multi_agent_snapshot(&MockOrchestrator::new("test-graph"), None, true)
        .await
        .unwrap();
    let snapshot = fixture.latest(SESSION, "test-graph").await.unwrap();
    assert_eq!(snapshot.scope, Scope::MultiAgent);
}

#[tokio::test]
async fn saves_orchestrator_snapshot_with_state() {
    let fixture = Fixture::new();
    let manager = fixture.manager(SESSION, None);
    let state = state_with_steps(3);
    manager
        .save_multi_agent_snapshot(&MockOrchestrator::new("test-graph"), Some(&state), true)
        .await
        .unwrap();
    let snapshot = fixture.latest(SESSION, "test-graph").await.unwrap();
    assert_eq!(snapshot.data["state"]["steps"], 3);
}

#[tokio::test]
async fn saves_immutable_orchestrator_snapshot() {
    let fixture = Fixture::new();
    let manager = fixture.manager(SESSION, None);
    manager
        .save_multi_agent_snapshot(&MockOrchestrator::new("test-graph"), None, false)
        .await
        .unwrap();
    let location = fixture.location(SESSION, Scope::MultiAgent, "test-graph");
    let ids = fixture.adapter.list_snapshot_ids(&location, None, None).await.unwrap();
    assert_eq!(ids.len(), 1);
}

#[tokio::test]
async fn restores_orchestrator_snapshot() {
    let fixture = Fixture::new();
    fixture.store_state("test-graph", &state_with_steps(2)).await;
    let manager = fixture.manager(SESSION, None);
    let mut state = MultiAgentState::default();
    let restored = manager
        .restore_multi_agent_snapshot(&MockOrchestrator::new("test-graph"), Some(&mut state), None)
        .await
        .unwrap();
    assert!(restored);
    assert_eq!(state.steps, 2);
}

#[tokio::test]
async fn returns_false_when_no_snapshot_exists() {
    let fixture = Fixture::new();
    let manager = fixture.manager(SESSION, None);
    let restored = manager
        .restore_multi_agent_snapshot(&MockOrchestrator::new("test-graph"), None, None)
        .await
        .unwrap();
    assert!(!restored);
}

// --- save hooks ---------------------------------------------------------------------------------

#[tokio::test]
async fn saves_snapshot_after_node_call_when_multi_agent_save_latest_on_is_node_default() {
    let fixture = Fixture::new();
    let orchestrator = MockOrchestrator::new("test-graph");
    attach(&fixture.manager(SESSION, None), &orchestrator).await;
    fire_after_node(&orchestrator, &mut MultiAgentState::new(["a"])).await;
    assert_eq!(
        fixture.latest(SESSION, "test-graph").await.unwrap().scope,
        Scope::MultiAgent
    );
}

#[tokio::test]
async fn saves_snapshot_after_invocation_when_multi_agent_save_latest_on_is_invocation() {
    let fixture = Fixture::new();
    let orchestrator = MockOrchestrator::new("test-graph");
    attach(
        &fixture.manager(SESSION, Some(MultiAgentSaveLatestStrategy::Invocation)),
        &orchestrator,
    )
    .await;
    fire_after_node(&orchestrator, &mut MultiAgentState::new(["a"])).await;
    assert!(fixture.latest(SESSION, "test-graph").await.is_none());
    fire_after(&orchestrator, &mut MultiAgentState::new(["a"])).await;
    assert_eq!(
        fixture.latest(SESSION, "test-graph").await.unwrap().scope,
        Scope::MultiAgent
    );
}

#[tokio::test]
async fn saves_snapshot_independently_of_agent_save_latest_on_setting() {
    let fixture = Fixture::new();
    let manager = SessionManager::new(SessionManagerConfig {
        storage: Some(fixture.storage.clone()),
        session_id: Some(SESSION.to_owned()),
        save_latest_on: Some(SaveLatestStrategy::Trigger),
        multi_agent_save_latest_on: Some(MultiAgentSaveLatestStrategy::Invocation),
        ..SessionManagerConfig::default()
    })
    .unwrap();
    let orchestrator = MockOrchestrator::new("test-graph");
    attach(&manager, &orchestrator).await;
    fire_after(&orchestrator, &mut MultiAgentState::new(["a"])).await;
    assert!(fixture.latest(SESSION, "test-graph").await.is_some());
}

#[tokio::test]
async fn agent_and_multi_agent_snapshots_use_separate_storage_paths() {
    let fixture = Fixture::new();
    let manager = fixture.manager("shared-session", None);
    let agent = LocalAgent::new("test-agent", Arc::new(MockModel::new()));
    manager.save_snapshot(&agent, true).await.unwrap();
    manager
        .save_multi_agent_snapshot(&MockOrchestrator::new("test-graph"), None, true)
        .await
        .unwrap();
    let agent_location = fixture.location("shared-session", Scope::Agent, "test-agent");
    let agent_snapshot = fixture
        .adapter
        .load_snapshot(&agent_location, None)
        .await
        .unwrap()
        .unwrap();
    let multi_agent_snapshot = fixture.latest("shared-session", "test-graph").await.unwrap();
    assert_eq!(agent_snapshot.scope, Scope::Agent);
    assert_eq!(multi_agent_snapshot.scope, Scope::MultiAgent);
}

// --- restore on BeforeMultiAgentInvocationEvent -------------------------------------------------

#[tokio::test]
async fn restores_state_into_event_state_when_snapshot_exists() {
    let fixture = Fixture::new();
    let mut saved = state_with_steps(7);
    let node = saved.node_mut("a").unwrap();
    node.status = Status::Completed;
    node.results
        .push(NodeResult::new("a", Status::Completed, 100).with_content(vec![ContentBlock::text("done")]));
    fixture.store_state("test-graph", &saved).await;
    let orchestrator = MockOrchestrator::new("test-graph");
    attach(&fixture.manager(SESSION, None), &orchestrator).await;
    let mut fresh = MultiAgentState::new(["a"]);
    fire_before(&orchestrator, &mut fresh).await.unwrap();
    assert_eq!(fresh.steps, 7);
    let node = fresh.node("a").unwrap();
    assert_eq!(node.status, Status::Completed);
    assert_eq!(node.results.len(), 1);
    assert_eq!(node.results[0].node_id, "a");
    assert_eq!(node.results[0].status, Status::Completed);
    assert_eq!(node.content()[0].as_text(), Some("done"));
}

fn agent_with(id: &str, model: MockModel) -> Agent {
    Agent::builder().id(id).model(model).printer(false).build().unwrap()
}

#[tokio::test]
async fn does_not_repeat_restore_after_a_successful_read_with_no_snapshot() {
    let fixture = Fixture::new();
    let graph = Graph::builder()
        .id("test-graph")
        .node(agent_with("a", MockModel::from_turns(["first", "second"])))
        .max_steps(10)
        .session_manager(fixture.manager("empty-session", None))
        .build()
        .unwrap();
    for input in ["first", "second"] {
        let result = graph
            .invoke(input.into(), MultiAgentInvokeOptions::default())
            .await
            .unwrap();
        assert_eq!(result.status, Status::Completed);
    }
    assert_eq!(fixture.storage.reads.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn retries_restore_after_a_snapshot_read_failure() {
    let fixture = Fixture::new();
    let mut saved = MultiAgentState::new(["a", "b"]);
    saved.steps = 1;
    let node = saved.node_mut("a").unwrap();
    node.status = Status::Completed;
    node.results
        .push(NodeResult::new("a", Status::Completed, 100).with_content(vec![ContentBlock::text("done")]));
    fixture.store_state("test-graph", &saved).await;
    let writes_before = fixture.storage.writes.load(Ordering::SeqCst);
    fixture.storage.fail_next_read.store(true, Ordering::SeqCst);

    let graph = Graph::builder()
        .id("test-graph")
        .node(agent_with("a", MockModel::new().with_turn("unexpected")))
        .node(agent_with("b", MockModel::from_turns(["done", "done again"])))
        .edge("a", "b")
        .max_steps(10)
        .session_manager(fixture.manager(SESSION, None))
        .build()
        .unwrap();
    let executed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = executed.clone();
    graph.add_hook(move |event: &mut BeforeNodeCallEvent<'_>| {
        seen.lock().unwrap().push(event.node_id().to_owned());
    });

    let error = graph
        .invoke("go".into(), MultiAgentInvokeOptions::default())
        .await
        .unwrap_err();
    assert_eq!(
        error.to_string(),
        "Failed to read 'test-session/scopes/multiAgent/test-graph/snapshots/snapshot_latest.json' from storage"
    );
    assert_eq!(fixture.storage.writes.load(Ordering::SeqCst), writes_before);
    assert!(executed.lock().unwrap().is_empty());

    let result = graph
        .invoke("go".into(), MultiAgentInvokeOptions::default())
        .await
        .unwrap();
    assert_eq!(fixture.storage.reads.load(Ordering::SeqCst), 2);
    assert_eq!(*executed.lock().unwrap(), ["b"]);
    assert_eq!(result.status, Status::Completed);
    let completed: Vec<&str> = result
        .results
        .iter()
        .filter(|result| result.status == Status::Completed)
        .map(|result| result.node_id.as_str())
        .collect();
    assert_eq!(completed, ["b"]);
    let persisted = fixture.latest(SESSION, "test-graph").await.unwrap();
    let mut persisted_state = MultiAgentState::default();
    multi_agent_snapshot::load_snapshot("test-graph", &persisted, Some(&mut persisted_state)).unwrap();
    assert_eq!(persisted_state.node("a").unwrap().status, Status::Completed);
    assert_eq!(persisted_state.node("b").unwrap().status, Status::Completed);

    executed.lock().unwrap().clear();
    let reads = fixture.storage.reads.load(Ordering::SeqCst);
    graph
        .invoke("go again".into(), MultiAgentInvokeOptions::default())
        .await
        .unwrap();
    assert_eq!(fixture.storage.reads.load(Ordering::SeqCst), reads);
    assert_eq!(*executed.lock().unwrap(), ["a", "b"]);
}

#[tokio::test]
async fn does_not_modify_state_when_no_snapshot_exists() {
    let fixture = Fixture::new();
    let orchestrator = MockOrchestrator::new("test-graph");
    attach(&fixture.manager("empty-session", None), &orchestrator).await;
    let mut fresh = MultiAgentState::new(["a"]);
    fire_before(&orchestrator, &mut fresh).await.unwrap();
    assert_eq!(fresh.steps, 0);
}

#[tokio::test]
async fn restores_state_independently_for_two_orchestrators_sharing_one_session_manager() {
    let fixture = Fixture::new();
    for (id, steps) in [("graph-a", 3), ("swarm-b", 5)] {
        let mut state = MultiAgentState::new(["x"]);
        state.steps = steps;
        fixture.store_state(id, &state).await;
    }
    let manager = fixture.manager(SESSION, None);
    let first = MockOrchestrator::new("graph-a");
    let second = MockOrchestrator::new("swarm-b");
    attach(&manager, &first).await;
    attach(&manager, &second).await;
    let mut state_a = MultiAgentState::new(["x"]);
    fire_before(&first, &mut state_a).await.unwrap();
    assert_eq!(state_a.steps, 3);
    let mut state_b = MultiAgentState::new(["x"]);
    fire_before(&second, &mut state_b).await.unwrap();
    assert_eq!(state_b.steps, 5);
}

#[tokio::test]
async fn consumes_snapshot_once_second_invocation_gets_fresh_state() {
    let fixture = Fixture::new();
    fixture.store_state("test-graph", &state_with_steps(7)).await;
    let orchestrator = MockOrchestrator::new("test-graph");
    attach(&fixture.manager(SESSION, None), &orchestrator).await;
    let mut first = MultiAgentState::new(["a"]);
    fire_before(&orchestrator, &mut first).await.unwrap();
    assert_eq!(first.steps, 7);
    let mut second = MultiAgentState::new(["a"]);
    fire_before(&orchestrator, &mut second).await.unwrap();
    assert_eq!(second.steps, 0);
}
