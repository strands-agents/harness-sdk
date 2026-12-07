//! Ports `strands-ts/src/multiagent/__tests__/nodes.test.ts`.
//!
//! A node runs through `run_node`, the orchestrators' `Node.stream`; the orchestrator, not the
//! node, emits the `NodeResultEvent`, so the "result event" assertions are in the graph tests.

use std::sync::{Arc, Mutex};

use serde_json::json;

use super::*;
use crate::hooks::BeforeInvocationEvent;
use crate::hooks::HookRegistry;
use crate::multiagent::multiagent::Emitter;
use crate::multiagent::test_support::agent_with;
use crate::multiagent::{MultiAgentHandoffEventData, MultiAgentResult, MultiAgentStream, NodeResultUpdate, Status};
use crate::testing::MockModel;
use crate::types::ContentBlock;

/// Runs `node` to completion and returns its streamed events and result.
async fn run(
    node: &dyn Node,
    input: impl Into<MultiAgentInput>,
    options: NodeInputOptions,
) -> (Vec<NodeStreamUpdateEventData>, NodeResult, Option<Snapshot>) {
    let (events, mut receiver) = NodeEvents::channel();
    let input = input.into();
    let execution = async move {
        let outcome = run_node(node, input, options, &events).await;
        drop(events);
        outcome
    };
    let collected = async {
        let mut updates = Vec::new();
        while let Some(message) = receiver.recv().await {
            if let NodeMessage::Update(update) = message {
                updates.push(update);
            }
        }
        updates
    };
    let ((result, snapshot), updates) = futures::join!(execution, collected);
    (updates, result, snapshot)
}

/// A node that answers with a closure.
struct TestNode {
    id: &'static str,
    outcome: fn() -> Result<NodeResultUpdate>,
}

#[async_trait]
impl Node for TestNode {
    fn id(&self) -> &str {
        self.id
    }

    async fn handle(&self, _: MultiAgentInput, _: NodeInputOptions, _: &NodeEvents) -> Result<NodeResultUpdate> {
        (self.outcome)()
    }
}

// --- Node.stream --------------------------------------------------------------------------------

#[tokio::test]
async fn returns_completed_node_result_on_successful_execution() {
    let node = TestNode {
        id: "test-node",
        outcome: || Ok(NodeResultUpdate::content(vec![ContentBlock::text("result")])),
    };
    let (_, result, _) = run(&node, "", NodeInputOptions::default()).await;
    assert_eq!(node.node_type(), "node");
    assert_eq!(
        serde_json::to_value(&result).unwrap(),
        json!({
            "type": "nodeResult",
            "nodeId": "test-node",
            "status": "COMPLETED",
            "duration": result.duration,
            "content": [{"text": "result"}],
        })
    );
}

#[tokio::test]
async fn catches_errors_and_returns_failed_node_result() {
    let node = TestNode {
        id: "fail-node",
        outcome: || Err(Error::other("boom")),
    };
    let (_, result, _) = run(&node, "", NodeInputOptions::default()).await;
    assert_eq!(result.status, Status::Failed);
    assert!(result.content.is_empty());
    assert_eq!(result.error.unwrap().to_string(), "boom");
}

#[tokio::test]
async fn maps_an_error_after_cancellation_to_a_cancelled_result() {
    let node = TestNode {
        id: "fail-node",
        outcome: || Err(Error::other("stopped")),
    };
    let cancel = crate::cancel::CancelHandle::new();
    cancel.cancel(crate::cancel::CancelOptions::default());
    let options = NodeInputOptions {
        cancel_signal: Some(cancel.signal()),
        ..NodeInputOptions::default()
    };
    let (_, result, _) = run(&node, "", options).await;
    assert_eq!(result.status, Status::Cancelled);
}

// --- AgentNode ----------------------------------------------------------------------------------

fn agent() -> Agent {
    Agent::builder()
        .id("agent-1")
        .model(MockModel::new().with_turn("reply"))
        .app_state(json!({"key1": "value1"}).as_object().unwrap().clone())
        .printer(false)
        .build()
        .unwrap()
}

#[test]
fn throws_when_timeout_lt_1() {
    let options = AgentNodeOptions {
        timeout: NodeTimeout::After(Duration::ZERO),
        ..AgentNodeOptions::default()
    };
    let error = AgentNode::with_options(agent(), options).unwrap_err();
    assert_eq!(error.to_string(), "timeout=<0>, node_id=<agent-1> | must be at least 1");
}

#[test]
fn accepts_a_positive_timeout() {
    let options = AgentNodeOptions {
        timeout: NodeTimeout::After(Duration::from_millis(5000)),
        ..AgentNodeOptions::default()
    };
    let node = AgentNode::with_options(agent(), options).unwrap();
    assert_eq!(node.timeout(), NodeTimeout::After(Duration::from_millis(5000)));
}

#[test]
fn accepts_infinity_as_an_explicit_opt_out() {
    let options = AgentNodeOptions {
        timeout: NodeTimeout::Unlimited,
        ..AgentNodeOptions::default()
    };
    assert_eq!(
        AgentNode::with_options(agent(), options).unwrap().timeout(),
        NodeTimeout::Unlimited
    );
    assert_eq!(AgentNode::new(agent()).timeout(), NodeTimeout::Inherit);
}

#[test]
fn defaults_preserve_context_to_false() {
    assert!(!AgentNode::new(agent()).preserve_context());
}

#[test]
fn stores_the_preserve_context_flag_when_provided() {
    let options = AgentNodeOptions {
        preserve_context: true,
        ..AgentNodeOptions::default()
    };
    assert!(AgentNode::with_options(agent(), options).unwrap().preserve_context());
}

#[tokio::test]
async fn wraps_agent_events_and_returns_content() {
    let node = AgentNode::new(agent());
    let (updates, result, _) = run(&node, vec![ContentBlock::text("prompt")], NodeInputOptions::default()).await;
    assert!(!updates.is_empty());
    assert!(
        updates
            .iter()
            .all(|update| update.node_id == "agent-1" && update.node_type == "agentNode")
    );
    assert!(
        updates
            .iter()
            .all(|update| matches!(update.inner, NodeStreamUpdateInner::Agent(_)))
    );
    assert_eq!(result.node_id, "agent-1");
    assert_eq!(result.status, Status::Completed);
    assert_eq!(result.content[0].as_text(), Some("reply"));
    assert_eq!(result.usage, Some(crate::models::streaming::Usage::default()));
}

#[tokio::test]
async fn restores_agent_messages_and_state_after_execution() {
    let node = AgentNode::new(agent());
    let (messages_before, state_before) = {
        let agent = node.agent().await;
        (agent.messages().to_vec(), agent.app_state().get_all())
    };
    run(&node, vec![ContentBlock::text("prompt")], NodeInputOptions::default()).await;
    let agent = node.agent().await;
    assert_eq!(agent.messages(), messages_before);
    assert_eq!(agent.app_state().get_all(), state_before);
}

fn preserving(agent: Agent) -> AgentNode {
    let options = AgentNodeOptions {
        preserve_context: true,
        ..AgentNodeOptions::default()
    };
    AgentNode::with_options(agent, options).unwrap()
}

#[tokio::test]
async fn retains_agent_messages_across_executions_when_preserve_context_is_true() {
    let node = preserving(agent_with(
        "preserve-context-agent",
        MockModel::from_turns(["reply-1", "reply-2"]),
    ));
    run(&node, "first", NodeInputOptions::default()).await;
    let after_first = node.agent().await.messages().len();
    assert!(after_first > 0);
    run(&node, "second", NodeInputOptions::default()).await;
    assert!(node.agent().await.messages().len() > after_first);
}

#[tokio::test]
async fn retains_app_state_mutations_across_executions_when_preserve_context_is_true() {
    let agent = agent_with("preserve-context-agent", MockModel::from_turns(["reply-1", "reply-2"]));
    agent.add_hook(|event: &mut BeforeInvocationEvent<'_>| -> crate::Result<()> {
        let count: u64 = event.agent().app_state().get("count")?.unwrap_or(0);
        event.agent().app_state().set("count", count + 1)
    });
    let node = preserving(agent);
    run(&node, "first", NodeInputOptions::default()).await;
    assert_eq!(node.agent().await.app_state().get_value("count"), Some(json!(1)));
    run(&node, "second", NodeInputOptions::default()).await;
    assert_eq!(node.agent().await.app_state().get_value("count"), Some(json!(2)));
}

/// Runs `node` and reports whether `writes` had output while the node was still streaming.
async fn printed_while_streaming(
    node: &AgentNode,
    options: NodeInputOptions,
    writes: &Arc<Mutex<Vec<String>>>,
) -> bool {
    let (events, mut receiver) = NodeEvents::channel();
    let execution = async move {
        let outcome = run_node(node, "prompt".into(), options, &events).await;
        drop(events);
        outcome
    };
    let watch = async {
        let mut seen = false;
        while let Some(message) = receiver.recv().await {
            if let NodeMessage::Update(_) = message {
                seen |= !writes.lock().unwrap().is_empty();
            }
        }
        seen
    };
    futures::join!(execution, watch).1
}

fn recording_printer(writes: &Arc<Mutex<Vec<String>>>) -> AgentPrinter {
    let writes = writes.clone();
    AgentPrinter::new(Box::new(move |text| writes.lock().unwrap().push(text.to_owned())))
}

#[tokio::test]
async fn leaves_the_original_printer_in_place_when_buffer_output_is_not_set() {
    let writes = Arc::new(Mutex::new(Vec::new()));
    let mut agent = agent();
    agent.printer = Some(recording_printer(&writes));
    let node = AgentNode::new(agent);
    let seen = printed_while_streaming(&node, NodeInputOptions::default(), &writes).await;
    assert!(seen, "the printer writes as the agent streams");
    assert!(writes.lock().unwrap().concat().contains("reply"));
}

#[tokio::test]
async fn buffers_printer_output_when_buffer_output_is_true_and_flushes_on_completion() {
    let writes = Arc::new(Mutex::new(Vec::new()));
    let mut agent = agent();
    agent.printer = Some(recording_printer(&writes));
    let node = AgentNode::new(agent);
    let options = NodeInputOptions {
        buffer_output: true,
        ..NodeInputOptions::default()
    };
    printed_while_streaming(&node, options, &writes).await;
    let writes = writes.lock().unwrap();
    assert_eq!(writes.len(), 1, "the buffer is flushed once: {writes:?}");
    assert!(writes[0].contains("reply"));
    assert!(node.agent.try_lock().unwrap().printer.is_some());
}

#[tokio::test]
async fn exposes_the_wrapped_agent_instance() {
    let node = AgentNode::new(agent());
    assert_eq!(node.agent().await.id(), "agent-1");
    assert_eq!(node.id(), "agent-1");
}

#[tokio::test]
async fn fails_the_node_with_its_usage_when_the_agent_reaches_a_limit() {
    let model = MockModel::new().with_turn(
        crate::testing::MockTurn::content([ContentBlock::ToolUse(crate::types::ToolUseBlock::new(
            "missing",
            "t-1",
            json!({}),
        ))])
        .with_usage(crate::models::streaming::Usage::new(2, 3, 5)),
    );
    let node = AgentNode::new(agent_with("limited", model));
    let context = InvocationContext::new(Some(crate::agent::InvokeLimits {
        turns: Some(1),
        ..crate::agent::InvokeLimits::default()
    }));
    let options = NodeInputOptions {
        invocation_context: Some(context),
        ..NodeInputOptions::default()
    };
    let (_, result, _) = run(&node, "go", options).await;
    assert_eq!(result.status, Status::Failed);
    assert_eq!(
        result.error.unwrap().to_string(),
        "Agent 'limited' stopped early (limitTurns): a limit on this call was reached, so its answer is incomplete"
    );
    assert_eq!(result.usage, Some(crate::models::streaming::Usage::new(2, 3, 5)));
}

// --- MultiAgentNode -----------------------------------------------------------------------------

/// An orchestrator that streams fixed events and returns a fixed result.
struct Scripted {
    id: &'static str,
    hooks: HookRegistry,
    events: Vec<MultiAgentStreamEvent>,
    result: MultiAgentResult,
}

impl Scripted {
    fn new(id: &'static str, events: Vec<MultiAgentStreamEvent>, result: MultiAgentResult) -> Self {
        Self {
            id,
            hooks: HookRegistry::new(),
            events,
            result,
        }
    }

    fn completed(id: &'static str, events: Vec<MultiAgentStreamEvent>) -> Self {
        let content = vec![ContentBlock::text("inner-result")];
        let result = MultiAgentResult::new(
            vec![NodeResult::new(id, Status::Completed, 0).with_content(content.clone())],
            content,
            0,
        );
        Self::new(id, events, result)
    }
}

impl MultiAgent for Scripted {
    fn id(&self) -> &str {
        self.id
    }

    fn hook_registry(&self) -> &HookRegistry {
        &self.hooks
    }

    fn stream(&self, _: MultiAgentInput, _: MultiAgentInvokeOptions) -> MultiAgentStream<'_> {
        let emitter = Emitter::default();
        let run_emitter = emitter.clone();
        MultiAgentStream::new(&emitter, async move {
            for event in &self.events {
                run_emitter.emit(event.clone()).await;
            }
            Ok(self.result.clone())
        })
    }
}

fn handoff(source: &str, target: &str) -> MultiAgentStreamEvent {
    MultiAgentStreamEvent::MultiAgentHandoff(MultiAgentHandoffEventData::new(
        source.to_owned(),
        vec![target.to_owned()],
    ))
}

#[test]
fn derives_id_from_orchestrator() {
    assert_eq!(
        MultiAgentNode::new(Scripted::completed("inner", Vec::new())).id(),
        "inner"
    );
}

#[tokio::test]
async fn passes_through_inner_node_stream_update_events() {
    let deep = NodeStreamUpdateEventData::new(
        "deep-node".to_owned(),
        "agentNode".to_owned(),
        NodeStreamUpdateInner::MultiAgent(Box::new(handoff("x", "y"))),
    );
    let node = MultiAgentNode::new(Scripted::completed(
        "inner",
        vec![MultiAgentStreamEvent::NodeStreamUpdate(deep.clone())],
    ));
    let (updates, _, _) = run(&node, "", NodeInputOptions::default()).await;
    let passthrough = updates.iter().find(|update| update.node_id == "deep-node").unwrap();
    assert_eq!(
        serde_json::to_value(passthrough).unwrap(),
        serde_json::to_value(&deep).unwrap()
    );
}

#[tokio::test]
async fn wraps_non_node_stream_update_events_with_this_node_identity() {
    let node = MultiAgentNode::new(Scripted::completed("inner", vec![handoff("a", "b")]));
    let (updates, _, _) = run(&node, "", NodeInputOptions::default()).await;
    let wrapped = &updates[0];
    assert_eq!(
        (wrapped.node_id.as_str(), wrapped.node_type.as_str()),
        ("inner", "multiAgentNode")
    );
    let NodeStreamUpdateInner::MultiAgent(event) = &wrapped.inner else {
        panic!("expected a multi-agent event");
    };
    assert_eq!(event.event_type(), "multiAgentHandoffEvent");
}

#[tokio::test]
async fn returns_orchestrator_content() {
    let node = MultiAgentNode::new(Scripted::completed("inner", Vec::new()));
    let (_, result, _) = run(&node, "", NodeInputOptions::default()).await;
    assert_eq!((result.node_id.as_str(), result.status), ("inner", Status::Completed));
    assert_eq!(result.content[0].as_text(), Some("inner-result"));
}

#[tokio::test]
async fn propagates_failed_status_from_inner_orchestrator() {
    let inner_result = MultiAgentResult::new(
        vec![NodeResult::new("x", Status::Failed, 0).with_error(Error::other("inner boom"))],
        Vec::new(),
        0,
    )
    .with_status(Status::Failed)
    .with_error(Error::other("inner boom"));
    let node = MultiAgentNode::new(Scripted::new("inner", Vec::new(), inner_result));
    let (_, result, _) = run(&node, "", NodeInputOptions::default()).await;
    assert_eq!(result.status, Status::Failed);
    assert_eq!(result.error.unwrap().to_string(), "inner boom");
}

#[tokio::test]
async fn propagates_cancelled_status_from_inner_orchestrator() {
    let inner_result = MultiAgentResult::new(Vec::new(), Vec::new(), 0).with_status(Status::Cancelled);
    let node = MultiAgentNode::new(Scripted::new("inner", Vec::new(), inner_result));
    let (_, result, _) = run(&node, "", NodeInputOptions::default()).await;
    assert_eq!(result.status, Status::Cancelled);
}

#[test]
fn exposes_the_wrapped_orchestrator_instance() {
    let orchestrator: Arc<dyn MultiAgent> = Arc::new(Scripted::completed("test", Vec::new()));
    let node = MultiAgentNode::from_arc(orchestrator.clone());
    assert!(Arc::ptr_eq(node.orchestrator(), &orchestrator));
}

#[tokio::test]
async fn passes_structured_output_schema_from_options_to_the_agent() {
    let model = MockModel::from_turns([
        crate::testing::MockTurn::content([ContentBlock::ToolUse(crate::types::ToolUseBlock::new(
            "strands_structured_output",
            "tool-1",
            json!({"message": "hello"}),
        ))]),
        crate::testing::MockTurn::text("Done"),
    ]);
    let node = AgentNode::new(agent_with("schema-agent", model));
    let options = NodeInputOptions {
        structured_output_schema: Some(json!({
            "type": "object",
            "properties": {"agentName": {"type": "string"}, "message": {"type": "string"}},
            "required": ["message"],
        })),
        ..NodeInputOptions::default()
    };
    let (_, result, _) = run(&node, "test", options).await;
    assert_eq!(result.structured_output, Some(json!({"message": "hello"})));
}

// --- options builders, as on `AgentAsToolOptions` -----------------------------------------------

#[test]
fn builds_agent_node_options_through_their_builder() {
    let options = AgentNodeOptions::builder()
        .timeout(NodeTimeout::After(Duration::from_secs(30)))
        .preserve_context(true)
        .build();
    assert_eq!(
        options,
        AgentNodeOptions {
            timeout: NodeTimeout::After(Duration::from_secs(30)),
            preserve_context: true,
        }
    );
    assert_eq!(AgentNodeOptions::builder().build(), AgentNodeOptions::default());
    let node = AgentNode::with_options(agent(), options).unwrap();
    assert!(node.preserve_context());
}

#[test]
fn builds_node_input_options_through_their_builder() {
    let state = InvocationState::new();
    state.insert(7_u32);
    let options = NodeInputOptions::builder()
        .invocation_state(state)
        .buffer_output(true)
        .build();
    assert!(options.buffer_output);
    assert_eq!(options.invocation_state.get::<u32>(), Some(7));
    assert!(options.cancel_signal.is_none() && options.invocation_context.is_none());
    let empty = NodeInputOptions::builder().build();
    assert!(!empty.buffer_output && empty.interrupted_snapshot.is_none());
}
