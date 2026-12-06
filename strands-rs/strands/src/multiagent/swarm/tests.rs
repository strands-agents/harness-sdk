//! Ports `strands-ts/src/multiagent/__tests__/swarm.test.ts`.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use futures::StreamExt;
use serde_json::json;

use super::*;
use crate::agent::Agent;
use crate::multiagent::test_support::{agent_with, collect, event_types, node_ids};
use crate::multiagent::{AgentNodeOptions, MultiAgentPlugin};
use crate::storage::InMemoryStorage;
use crate::testing::{MockModel, MockTurn};
use crate::tools::{STRUCTURED_OUTPUT_TOOL_NAME, SchemaValidator};
use crate::types::ToolUseBlock;

pub(super) fn decision(tool_use_id: &str, handoff: JsonValue) -> MockTurn {
    MockTurn::content([ContentBlock::ToolUse(ToolUseBlock::new(
        STRUCTURED_OUTPUT_TOOL_NAME,
        tool_use_id,
        handoff,
    ))])
}

/// An agent whose one turn is `handoff` (`createHandoffAgent`).
pub(super) fn handoff_agent(id: &str, handoff: JsonValue) -> Agent {
    handoff_agent_on(id, MockModel::new().with_turn(decision("tool-1", handoff)))
}

pub(super) fn handoff_agent_on(id: &str, model: MockModel) -> Agent {
    Agent::builder()
        .id(id)
        .description(format!("Agent {id}"))
        .model(model)
        .printer(false)
        .build()
        .unwrap()
}

/// An agent that ends the run with `message` (`createFinalAgent`).
pub(super) fn final_agent(id: &str, message: &str) -> Agent {
    handoff_agent(id, json!({"message": message}))
}

/// An agent whose turns are `handoffs`, in order (`createHandoffSequenceAgent`).
fn sequence_agent(id: &str, handoffs: &[JsonValue]) -> Agent {
    let turns = handoffs
        .iter()
        .enumerate()
        .map(|(index, handoff)| decision(&format!("tool-{}", index + 1), handoff.clone()));
    handoff_agent_on(id, MockModel::from_turns(turns))
}

fn swarm(builder: SwarmBuilder) -> Swarm {
    builder.build().unwrap()
}

fn build_error(builder: SwarmBuilder) -> String {
    builder.build().unwrap_err().to_string()
}

async fn invoke(swarm: &Swarm, input: &str) -> Result<MultiAgentResult> {
    swarm.invoke(input.into(), MultiAgentInvokeOptions::default()).await
}

/// The text blocks of the last user message `model` received.
fn last_input(model: &MockModel) -> Vec<String> {
    let requests = model.requests();
    let request = requests.first().expect("the model was called");
    let message = request.messages.last().expect("a message");
    message
        .content
        .iter()
        .map(|block| block.as_text().unwrap_or("<non-text>").to_owned())
        .collect()
}

// --- constructor --------------------------------------------------------------------------------

#[test]
fn defaults_id_to_swarm() {
    assert_eq!(
        swarm(Swarm::builder().node(final_agent("a", "hi")).start("a")).id(),
        "swarm"
    );
}

#[test]
fn accepts_a_custom_id() {
    let swarm = swarm(Swarm::builder().id("my-swarm").node(final_agent("a", "hi")));
    assert_eq!(swarm.id(), "my-swarm");
}

#[test]
fn accepts_agent_node_options_with_per_node_config() {
    let node = AgentNode::with_options(
        final_agent("a", "hi"),
        AgentNodeOptions {
            timeout: NodeTimeout::After(Duration::from_secs(5)),
            ..AgentNodeOptions::default()
        },
    )
    .unwrap();
    let swarm = swarm(Swarm::builder().node(node).start("a"));
    let node = swarm.node("a").unwrap();
    assert_eq!(node.node_type(), "agentNode");
    assert_eq!(node.timeout(), NodeTimeout::After(Duration::from_secs(5)));
}

#[test]
fn defaults_start_to_the_first_node_when_not_specified() {
    let swarm = swarm(Swarm::builder().nodes([final_agent("first", "hi"), final_agent("second", "bye")]));
    assert_eq!(swarm.start(), "first");
}

#[test]
fn throws_when_start_references_unknown_agent() {
    let error = build_error(Swarm::builder().node(final_agent("a", "hi")).start("missing"));
    assert_eq!(error, "start=<missing> | start references unknown agent");
}

#[test]
fn throws_when_nodes_list_is_empty() {
    assert_eq!(build_error(Swarm::builder()), "nodes list is empty");
}

#[test]
fn throws_on_duplicate_agent_ids() {
    let error = build_error(Swarm::builder().nodes([final_agent("a", "hi"), final_agent("a", "hi")]));
    assert_eq!(error, "agent_id=<a> | duplicate agent id");
}

#[test]
fn throws_when_max_steps_lt_1() {
    let error = build_error(Swarm::builder().node(final_agent("a", "hi")).max_steps(0));
    assert_eq!(error, "max_steps=<0> | must be at least 1");
}

#[test]
fn defaults_execution_limits_and_disables_repetitive_handoff_detection() {
    let swarm = swarm(Swarm::builder().node(final_agent("a", "hi")));
    assert_eq!(*swarm.config(), SwarmConfig::default());
    assert_eq!(swarm.config().max_steps, None);
    assert_eq!(swarm.config().repetitive_handoff_detection_window, 0);
    assert_eq!(swarm.config().repetitive_handoff_min_unique_agents, 0);
    assert_eq!(swarm.config().timeout, None);
    assert_eq!(swarm.config().node_timeout, None);
}

#[test]
fn throws_when_only_one_repetitive_handoff_setting_is_enabled() {
    let nodes = || [final_agent("a", "hi"), final_agent("b", "bye")];
    let window_only = build_error(Swarm::builder().nodes(nodes()).repetitive_handoff_detection_window(4));
    assert_eq!(
        window_only,
        "repetitive_handoff_detection_window=<4>, repetitive_handoff_min_unique_agents=<0> | must both be 0 or both be positive"
    );
    let minimum_only = build_error(Swarm::builder().nodes(nodes()).repetitive_handoff_min_unique_agents(2));
    assert!(minimum_only.ends_with("must both be 0 or both be positive"));
}

#[test]
fn throws_when_the_uniqueness_threshold_exceeds_the_detection_window() {
    let error = build_error(
        Swarm::builder()
            .nodes([final_agent("a", "a"), final_agent("b", "b"), final_agent("c", "c")])
            .repetitive_handoff_detection_window(2)
            .repetitive_handoff_min_unique_agents(3),
    );
    assert_eq!(
        error,
        "repetitive_handoff_min_unique_agents=<3>, repetitive_handoff_detection_window=<2> | minimum unique agents cannot exceed detection window"
    );
}

#[test]
fn throws_when_the_uniqueness_threshold_exceeds_the_swarm_node_count() {
    let error = build_error(
        Swarm::builder()
            .nodes([final_agent("a", "a"), final_agent("b", "b")])
            .repetitive_handoff_detection_window(4)
            .repetitive_handoff_min_unique_agents(3),
    );
    assert_eq!(
        error,
        "repetitive_handoff_min_unique_agents=<3>, nodes=<2> | minimum unique agents cannot exceed node count"
    );
}

#[test]
fn throws_when_timeout_lt_1() {
    let error = build_error(Swarm::builder().node(final_agent("a", "hi")).timeout(Duration::ZERO));
    assert_eq!(error, "timeout=<0> | must be at least 1");
}

#[test]
fn throws_when_node_timeout_lt_1() {
    let error = build_error(
        Swarm::builder()
            .node(final_agent("a", "hi"))
            .node_timeout(Duration::ZERO),
    );
    assert_eq!(error, "node_timeout=<0> | must be at least 1");
}

// --- invoke -------------------------------------------------------------------------------------

#[tokio::test]
async fn returns_completed_result_with_content_and_duration() {
    let swarm = swarm(Swarm::builder().node(final_agent("a", "final answer")));
    let result = invoke(&swarm, "hello").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(result.content, [ContentBlock::text("final answer")]);
    assert_eq!(node_ids(&result), ["a"]);
    assert_eq!(
        result.results[0].structured_output,
        Some(json!({"message": "final answer"}))
    );
}

#[tokio::test]
async fn hands_off_from_a_to_b_and_returns_final_output() {
    let swarm = swarm(Swarm::builder().nodes([
        handoff_agent("a", json!({"agentId": "b", "message": "please handle this"})),
        final_agent("b", "done by b"),
    ]));
    let result = invoke(&swarm, "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(node_ids(&result), ["a", "b"]);
    assert_eq!(result.content, [ContentBlock::text("done by b")]);
}

#[tokio::test]
async fn chains_handoffs_across_multiple_agents_a_to_b_to_c() {
    let swarm = swarm(Swarm::builder().nodes([
        handoff_agent("a", json!({"agentId": "b", "message": "go to b"})),
        handoff_agent("b", json!({"agentId": "c", "message": "go to c"})),
        final_agent("c", "final from c"),
    ]));
    let result = invoke(&swarm, "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(node_ids(&result), ["a", "b", "c"]);
}

#[tokio::test]
async fn passes_serialized_context_in_handoff_input() {
    let context = json!({"key": "value", "num": 42});
    let model_b = MockModel::new().with_turn(decision("tool-1", json!({"message": "done"})));
    let swarm = swarm(Swarm::builder().nodes([
        handoff_agent(
            "a",
            json!({"agentId": "b", "message": "handle this", "context": context}),
        ),
        handoff_agent_on("b", model_b.clone()),
    ]));
    invoke(&swarm, "start").await.unwrap();
    let texts = last_input(&model_b);
    assert_eq!(texts[0], "handle this");
    assert_eq!(
        texts[1],
        format!("Context:\n{}", serde_json::to_string_pretty(&context).unwrap())
    );
    assert_eq!(texts[1], "Context:\n{\n  \"key\": \"value\",\n  \"num\": 42\n}");
}

fn handoff_validator(model: &MockModel) -> SchemaValidator {
    let request = model.requests().into_iter().next().unwrap();
    let spec = request
        .tool_specs
        .iter()
        .find(|spec| spec.name == STRUCTURED_OUTPUT_TOOL_NAME)
        .unwrap();
    SchemaValidator::new(spec.input_schema.as_ref().unwrap()).unwrap()
}

#[tokio::test]
async fn excludes_current_agent_from_handoff_schema() {
    let model_a = MockModel::new().with_turn(decision("tool-1", json!({"agentId": "b", "message": "go to b"})));
    let model_b = MockModel::new().with_turn(decision("tool-1", json!({"message": "done"})));
    let swarm = swarm(Swarm::builder().nodes([
        handoff_agent_on("a", model_a.clone()),
        handoff_agent_on("b", model_b.clone()),
    ]));
    invoke(&swarm, "start").await.unwrap();
    let schema_a = handoff_validator(&model_a);
    assert!(schema_a.validate(&json!({"agentId": "b", "message": "ok"})).is_ok());
    assert!(schema_a.validate(&json!({"agentId": "a", "message": "ok"})).is_err());
    let schema_b = handoff_validator(&model_b);
    assert!(schema_b.validate(&json!({"agentId": "a", "message": "ok"})).is_ok());
    assert!(schema_b.validate(&json!({"agentId": "b", "message": "ok"})).is_err());
}

#[tokio::test]
async fn a_single_agent_swarm_cannot_hand_off() {
    let model = MockModel::new().with_turn(decision("tool-1", json!({"message": "alone"})));
    let swarm = swarm(Swarm::builder().node(handoff_agent_on("a", model.clone())));
    invoke(&swarm, "start").await.unwrap();
    let schema = handoff_validator(&model);
    assert!(schema.validate(&json!({"message": "ok"})).is_ok());
    assert!(schema.validate(&json!({"agentId": "a", "message": "ok"})).is_err());
}

#[tokio::test]
async fn throws_when_max_steps_is_exceeded() {
    let swarm = swarm(
        Swarm::builder()
            .nodes([
                handoff_agent("a", json!({"agentId": "b", "message": "to b"})),
                final_agent("b", "done"),
            ])
            .max_steps(1),
    );
    let error = invoke(&swarm, "start").await.unwrap_err();
    assert_eq!(error.to_string(), "max_steps=<1> | swarm reached step limit");
}

#[tokio::test]
async fn does_not_throw_when_swarm_completes_normally_using_exactly_max_steps() {
    let swarm = swarm(
        Swarm::builder()
            .nodes([
                handoff_agent("a", json!({"agentId": "b", "message": "to b"})),
                final_agent("b", "done by b"),
            ])
            .max_steps(2),
    );
    let result = invoke(&swarm, "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(node_ids(&result), ["a", "b"]);
}

/// An agent that hands off the same way on every turn.
fn looping_agent(id: &str, target: &str, turns: usize) -> Agent {
    let handoffs: Vec<JsonValue> = (0..turns)
        .map(|_| json!({"agentId": target, "message": format!("to {target}")}))
        .collect();
    sequence_agent(id, &handoffs)
}

#[tokio::test]
async fn returns_a_failed_result_when_recent_handoffs_do_not_meet_the_uniqueness_threshold() {
    let swarm = swarm(
        Swarm::builder()
            .nodes([
                looping_agent("a", "b", 2),
                looping_agent("b", "a", 2),
                final_agent("c", "unused"),
            ])
            .repetitive_handoff_detection_window(4)
            .repetitive_handoff_min_unique_agents(3),
    );
    let result = invoke(&swarm, "start").await.unwrap();
    assert_eq!(result.status, Status::Failed);
    assert_eq!(
        result.error.as_ref().unwrap().to_string(),
        "Repetitive handoff: 2 unique nodes out of 4 recent iterations"
    );
    assert_eq!(node_ids(&result), ["a", "b", "a", "b"]);
    assert!(result.results.iter().all(|result| result.status == Status::Completed));
}

#[tokio::test]
async fn checks_the_trailing_window_after_earlier_diverse_handoffs() {
    let swarm = swarm(
        Swarm::builder()
            .nodes([
                looping_agent("a", "b", 3),
                sequence_agent(
                    "b",
                    &[
                        json!({"agentId": "c", "message": "to c"}),
                        json!({"agentId": "a", "message": "to a"}),
                    ],
                ),
                handoff_agent("c", json!({"agentId": "a", "message": "to a"})),
            ])
            .repetitive_handoff_detection_window(3)
            .repetitive_handoff_min_unique_agents(3),
    );
    let result = invoke(&swarm, "start").await.unwrap();
    assert_eq!(result.status, Status::Failed);
    assert_eq!(
        result.error.as_ref().unwrap().to_string(),
        "Repetitive handoff: 2 unique nodes out of 3 recent iterations"
    );
    assert_eq!(node_ids(&result), ["a", "b", "c", "a", "b", "a"]);
}

#[tokio::test]
async fn continues_when_recent_handoffs_meet_the_uniqueness_threshold() {
    let swarm = swarm(
        Swarm::builder()
            .nodes([
                handoff_agent("a", json!({"agentId": "b", "message": "to b"})),
                handoff_agent("b", json!({"agentId": "c", "message": "to c"})),
                final_agent("c", "done"),
            ])
            .repetitive_handoff_detection_window(2)
            .repetitive_handoff_min_unique_agents(2),
    );
    let result = invoke(&swarm, "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(node_ids(&result), ["a", "b", "c"]);
}

/// An agent whose decision arrives after `delay` (`createCancellableAgent`).
fn slow_agent(id: &str, delay: Duration, handoff: JsonValue) -> Agent {
    handoff_agent_on(
        id,
        MockModel::new().with_turn(decision("tool-1", handoff).with_delay(delay)),
    )
}

fn with_timeout(agent: Agent, timeout: NodeTimeout) -> AgentNode {
    AgentNode::with_options(
        agent,
        AgentNodeOptions {
            timeout,
            ..AgentNodeOptions::default()
        },
    )
    .unwrap()
}

#[tokio::test(start_paused = true)]
async fn throws_when_a_node_exceeds_node_timeout() {
    let swarm = swarm(
        Swarm::builder()
            .node(slow_agent(
                "slow",
                Duration::from_millis(100),
                json!({"message": "done"}),
            ))
            .node_timeout(Duration::from_millis(20)),
    );
    let error = invoke(&swarm, "go").await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "node_timeout=<20>, node_id=<slow>, swarm_id=<swarm> | node exceeded wall-clock budget"
    );
}

#[tokio::test(start_paused = true)]
async fn applies_per_node_timeout_over_node_timeout() {
    let node = with_timeout(
        slow_agent("slow", Duration::from_millis(100), json!({"message": "done"})),
        NodeTimeout::After(Duration::from_millis(15)),
    );
    let swarm = swarm(Swarm::builder().node(node).node_timeout(Duration::from_secs(10)));
    let error = invoke(&swarm, "go").await.unwrap_err();
    assert!(
        error.to_string().starts_with("node_timeout=<15>, node_id=<slow>"),
        "{error}"
    );
}

#[tokio::test(start_paused = true)]
async fn does_not_throw_when_node_timeout_is_infinity() {
    let swarm = swarm(Swarm::builder().node(slow_agent("a", Duration::from_millis(20), json!({"message": "done"}))));
    assert_eq!(invoke(&swarm, "go").await.unwrap().status, Status::Completed);
}

#[tokio::test(start_paused = true)]
async fn per_node_timeout_of_infinity_disables_a_finite_node_timeout() {
    let node = with_timeout(
        slow_agent("slow", Duration::from_millis(30), json!({"message": "done"})),
        NodeTimeout::Unlimited,
    );
    let swarm = swarm(Swarm::builder().node(node).node_timeout(Duration::from_millis(10)));
    assert_eq!(invoke(&swarm, "go").await.unwrap().status, Status::Completed);
}

#[tokio::test(start_paused = true)]
async fn throws_when_timeout_is_exceeded_between_steps() {
    let swarm = swarm(
        Swarm::builder()
            .node(slow_agent(
                "a",
                Duration::from_millis(30),
                json!({"agentId": "b", "message": "to b"}),
            ))
            .node(slow_agent("b", Duration::from_millis(30), json!({"message": "done"})))
            .timeout(Duration::from_millis(20)),
    );
    let error = invoke(&swarm, "go").await.unwrap_err();
    assert!(
        error.to_string().starts_with("timeout=<20>, swarm_id=<swarm>"),
        "{error}"
    );
}

#[tokio::test(start_paused = true)]
async fn aborts_an_in_flight_node_when_the_swarm_timeout_expires_mid_step() {
    let swarm = swarm(
        Swarm::builder()
            .node(slow_agent(
                "slow",
                Duration::from_millis(200),
                json!({"message": "done"}),
            ))
            .timeout(Duration::from_millis(20)),
    );
    let error = invoke(&swarm, "go").await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "timeout=<20>, swarm_id=<swarm>, node_id=<slow> | swarm exceeded wall-clock budget during node execution"
    );
}

#[tokio::test]
async fn returns_failed_result_when_agent_throws() {
    let model = MockModel::new().with_turn(MockTurn::error(|| Error::other("agent exploded")));
    let swarm = swarm(Swarm::builder().node(handoff_agent_on("a", model)));
    let result = invoke(&swarm, "go").await.unwrap();
    assert_eq!(result.status, Status::Failed);
    assert_eq!(result.results.len(), 1);
    assert_eq!(
        (result.results[0].node_id.as_str(), result.results[0].status),
        ("a", Status::Failed)
    );
}

#[tokio::test]
async fn calls_initialize_only_once_across_invocations() {
    let count = Arc::new(AtomicUsize::new(0));
    let swarm = swarm(Swarm::builder().node(sequence_agent(
        "a",
        &[json!({"message": "hi"}), json!({"message": "hi"})],
    )));
    let counter = count.clone();
    swarm.add_hook(move |_: &mut MultiAgentInitializedEvent<'_>| {
        counter.fetch_add(1, Ordering::SeqCst);
    });
    invoke(&swarm, "first").await.unwrap();
    invoke(&swarm, "second").await.unwrap();
    assert_eq!(count.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn preserves_agent_messages_and_state_after_execution() {
    let swarm = swarm(Swarm::builder().node(final_agent("a", "reply")));
    let (messages_before, state_before) = {
        let agent = swarm.node("a").unwrap().agent().await;
        (agent.messages().to_vec(), agent.app_state().get_all())
    };
    invoke(&swarm, "hello").await.unwrap();
    let agent = swarm.node("a").unwrap().agent().await;
    assert_eq!(agent.messages(), messages_before);
    assert_eq!(agent.app_state().get_all(), state_before);
}

// --- stream -------------------------------------------------------------------------------------

#[tokio::test]
async fn yields_lifecycle_events_in_correct_order_for_single_agent() {
    let swarm = swarm(Swarm::builder().node(final_agent("a", "reply")));
    let (events, result) = collect(&swarm, "go", MultiAgentInvokeOptions::default()).await;
    let result = result.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(node_ids(&result), ["a"]);
    let types = event_types(&events);
    let updates = types.iter().filter(|t| **t == "nodeStreamUpdateEvent").count();
    assert!(updates > 0);
    let mut expected = vec!["beforeMultiAgentInvocationEvent", "beforeNodeCallEvent"];
    expected.extend(std::iter::repeat_n("nodeStreamUpdateEvent", updates));
    expected.extend([
        "nodeResultEvent",
        "afterNodeCallEvent",
        "afterMultiAgentInvocationEvent",
        "multiAgentResultEvent",
    ]);
    assert_eq!(types, expected);
}

#[tokio::test]
async fn yields_handoff_event_between_agents() {
    let swarm = swarm(Swarm::builder().nodes([
        handoff_agent("a", json!({"agentId": "b", "message": "go"})),
        final_agent("b", "done"),
    ]));
    let (events, _) = collect(&swarm, "start", MultiAgentInvokeOptions::default()).await;
    let handoffs: Vec<JsonValue> = events
        .iter()
        .filter(|event| event.event_type() == "multiAgentHandoffEvent")
        .map(|event| serde_json::to_value(event).unwrap())
        .collect();
    assert_eq!(
        handoffs,
        [json!({"type": "multiAgentHandoffEvent", "source": "a", "targets": ["b"]})]
    );
}

fn cancel_message(events: &[MultiAgentStreamEvent]) -> Option<(String, String)> {
    events.iter().find_map(|event| match event {
        MultiAgentStreamEvent::NodeCancel(cancel) => Some((cancel.node_id.clone(), cancel.message.clone())),
        _ => None,
    })
}

#[tokio::test]
async fn returns_cancelled_result_with_default_message_when_cancel_is_true() {
    let swarm = swarm(Swarm::builder().node(final_agent("a", "hi")));
    swarm.add_hook(|event: &mut BeforeNodeCallEvent<'_>| event.set_cancel(true));
    let (events, result) = collect(&swarm, "go", MultiAgentInvokeOptions::default()).await;
    let result = result.unwrap();
    assert_eq!(result.status, Status::Cancelled);
    assert_eq!(result.results.len(), 1);
    assert_eq!(
        (result.results[0].status, result.results[0].duration),
        (Status::Cancelled, 0)
    );
    assert_eq!(
        cancel_message(&events),
        Some(("a".to_owned(), "node cancelled by hook".to_owned()))
    );
}

#[tokio::test]
async fn returns_cancelled_result_with_custom_message_when_cancel_is_a_string() {
    let swarm = swarm(Swarm::builder().node(final_agent("a", "hi")));
    swarm.add_hook(|event: &mut BeforeNodeCallEvent<'_>| event.set_cancel("agent not ready"));
    let (events, result) = collect(&swarm, "go", MultiAgentInvokeOptions::default()).await;
    assert_eq!(result.unwrap().status, Status::Cancelled);
    assert_eq!(
        cancel_message(&events),
        Some(("a".to_owned(), "agent not ready".to_owned()))
    );
}

// --- resume with session manager ----------------------------------------------------------------

fn session_manager(storage: &Arc<InMemoryStorage>) -> SessionManager {
    SessionManager::builder()
        .session_id("test-session")
        .storage(storage.clone())
        .build()
        .unwrap()
}

fn resume_swarm(storage: &Arc<InMemoryStorage>, max_steps: Option<u64>) -> Swarm {
    let mut builder = Swarm::builder()
        .id("my-swarm")
        .nodes([
            handoff_agent("a", json!({"agentId": "b", "message": "go to b"})),
            final_agent("b", "done by b"),
        ])
        .plugin(session_manager(storage));
    if let Some(max_steps) = max_steps {
        builder = builder.max_steps(max_steps);
    }
    swarm(builder)
}

#[tokio::test]
async fn resumes_from_the_pending_handoff_target_after_a_crash() {
    let storage = Arc::new(InMemoryStorage::new());
    let error = invoke(&resume_swarm(&storage, Some(1)), "start").await.unwrap_err();
    assert_eq!(error.to_string(), "max_steps=<1> | swarm reached step limit");
    let result = invoke(&resume_swarm(&storage, None), "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(node_ids(&result), ["a", "b"]);
}

#[tokio::test]
async fn starts_fresh_when_the_previous_run_completed_normally() {
    let storage = Arc::new(InMemoryStorage::new());
    let swarm = swarm(
        Swarm::builder()
            .id("my-swarm")
            .node(sequence_agent(
                "a",
                &[json!({"message": "all done"}), json!({"message": "all done"})],
            ))
            .node(final_agent("b", "done by b"))
            .plugin(session_manager(&storage)),
    );
    assert_eq!(node_ids(&invoke(&swarm, "start").await.unwrap()), ["a"]);
    let result = invoke(&swarm, "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(node_ids(&result), ["a"]);
}

#[tokio::test]
async fn does_not_apply_restored_completed_history_to_a_new_invocation() {
    let storage = Arc::new(InMemoryStorage::new());
    let prior = swarm(
        Swarm::builder()
            .id("my-swarm")
            .node(sequence_agent(
                "a",
                &[
                    json!({"agentId": "b", "message": "to b"}),
                    json!({"agentId": "b", "message": "to b again"}),
                ],
            ))
            .node(sequence_agent(
                "b",
                &[
                    json!({"agentId": "a", "message": "to a"}),
                    json!({"message": "prior run complete"}),
                ],
            ))
            .node(final_agent("c", "unused"))
            .plugin(session_manager(&storage)),
    );
    assert_eq!(node_ids(&invoke(&prior, "start").await.unwrap()), ["a", "b", "a", "b"]);

    let resumed = swarm(
        Swarm::builder()
            .id("my-swarm")
            .nodes([
                final_agent("a", "a"),
                final_agent("b", "b"),
                final_agent("c", "fresh result"),
            ])
            .start("c")
            .repetitive_handoff_detection_window(4)
            .repetitive_handoff_min_unique_agents(3)
            .plugin(session_manager(&storage)),
    );
    let result = invoke(&resumed, "new request").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert!(result.error.is_none());
    assert_eq!(node_ids(&result), ["a", "b", "a", "b", "c"]);
}

#[tokio::test]
async fn carries_forward_steps_count_from_the_previous_invocation() {
    let storage = Arc::new(InMemoryStorage::new());
    invoke(&resume_swarm(&storage, Some(1)), "start").await.unwrap_err();
    let result = invoke(&resume_swarm(&storage, Some(2)), "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(node_ids(&result), ["a", "b"]);
}

#[tokio::test]
async fn passes_the_last_handoff_context_to_the_resumed_node() {
    let storage = Arc::new(InMemoryStorage::new());
    let context = json!({"research": "quantum computing basics"});
    let handoff = json!({"agentId": "b", "message": "write this up", "context": context});
    let first = swarm(
        Swarm::builder()
            .id("my-swarm")
            .nodes([handoff_agent("a", handoff.clone()), final_agent("b", "done")])
            .max_steps(1)
            .plugin(session_manager(&storage)),
    );
    invoke(&first, "start").await.unwrap_err();

    let model_b = MockModel::new().with_turn(decision("tool-1", json!({"message": "done"})));
    let second = swarm(
        Swarm::builder()
            .id("my-swarm")
            .nodes([handoff_agent("a", handoff), handoff_agent_on("b", model_b.clone())])
            .plugin(session_manager(&storage)),
    );
    invoke(&second, "start").await.unwrap();
    let texts = last_input(&model_b);
    assert_eq!(texts[0], "write this up");
    assert!(texts[1].contains(&serde_json::to_string_pretty(&context).unwrap()));
}

#[tokio::test]
async fn starts_fresh_when_the_resume_target_agent_was_removed_from_the_swarm() {
    let storage = Arc::new(InMemoryStorage::new());
    invoke(&resume_swarm(&storage, Some(1)), "start").await.unwrap_err();
    let second = swarm(
        Swarm::builder()
            .id("my-swarm")
            .nodes([final_agent("a", "fresh start"), final_agent("c", "done by c")])
            .plugin(session_manager(&storage)),
    );
    let result = invoke(&second, "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(node_ids(&result), ["a", "a"]);
}

#[test]
fn throws_when_session_manager_appears_in_both_constructor_arg_and_plugins() {
    let storage = Arc::new(InMemoryStorage::new());
    let manager = session_manager(&storage);
    let error = build_error(
        Swarm::builder()
            .node(final_agent("a", "hi"))
            .session_manager(manager.clone())
            .plugin(manager),
    );
    assert_eq!(
        error,
        "sessionManager was provided as both a constructor argument and in the plugins array"
    );
}

// --- plugin initialization failure --------------------------------------------------------------

struct Failing;

#[async_trait::async_trait]
impl MultiAgentPlugin for Failing {
    fn name(&self) -> &str {
        "failing-plugin"
    }

    async fn init_multi_agent(&self, _: &dyn MultiAgent) -> Result<()> {
        Err(Error::other("plugin initialization failed"))
    }
}

#[tokio::test]
async fn keeps_a_plugin_initialization_failure_fail_closed_across_retries() {
    let swarm = swarm(
        Swarm::builder()
            .node(agent_with("a", MockModel::new().with_turn("hi")))
            .plugin(Failing),
    );
    for _ in 0..2 {
        assert_eq!(
            swarm.initialize().await.unwrap_err().to_string(),
            "plugin initialization failed"
        );
    }
}

#[tokio::test]
async fn nests_a_swarm_in_a_graph() {
    let inner = swarm(Swarm::builder().id("inner").node(final_agent("x", "inner answer")));
    let graph = crate::multiagent::Graph::builder().node(inner).build().unwrap();
    let result = graph
        .invoke("go".into(), MultiAgentInvokeOptions::default())
        .await
        .unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(result.content, [ContentBlock::text("inner answer")]);
}

// --- prototype scenarios (strands-agents-rust `tests/multiagent_swarm_unit.rs`) ----------------

#[tokio::test]
async fn rejects_a_handoff_to_an_agent_outside_the_swarm_and_fails_the_run() {
    // The decision schema limits `agentId` to the other agents, so the structured output tool
    // rejects `ghost` and returns the validation error to the model. This model repeats the
    // mistake, then has no turn left, so the node fails and no handoff happens.
    let ghost = json!({"agentId": "ghost", "message": "hi"});
    let model = MockModel::from_turns([decision("tool-1", ghost.clone()), decision("tool-2", ghost)]);
    let swarm = swarm(Swarm::builder().nodes([handoff_agent_on("a", model.clone()), final_agent("b", "done")]));
    let (events, result) = collect(&swarm, "go", MultiAgentInvokeOptions::default()).await;
    let result = result.unwrap();
    assert_eq!(result.status, Status::Failed);
    assert_eq!(node_ids(&result), ["a"]);
    assert_eq!(result.results[0].status, Status::Failed);
    assert!(!event_types(&events).contains(&"multiAgentHandoffEvent"));
    let requests = model.requests();
    assert_eq!(requests.len(), 3);
    let rejection = requests[1].messages.last().unwrap();
    let rejection = serde_json::to_string(rejection).unwrap();
    assert!(rejection.contains(r#"\"ghost\" is not one of \"b\""#), "{rejection}");
}

#[tokio::test]
async fn saves_the_session_snapshot_when_a_streamed_run_completes() {
    let storage = Arc::new(InMemoryStorage::new());
    let swarm = resume_swarm(&storage, None);
    let mut stream = swarm.stream("hello".into(), MultiAgentInvokeOptions::default());
    while let Some(event) = stream.next().await {
        event.unwrap();
    }
    drop(stream);
    let mut state = MultiAgentState::new(["a", "b"]);
    let restored = session_manager(&storage)
        .restore_multi_agent_snapshot(&swarm, Some(&mut state), None)
        .await
        .unwrap();
    assert!(restored);
    for id in ["a", "b"] {
        assert_eq!(state.node(id).unwrap().status, Status::Completed, "{id}");
    }
}

#[tokio::test]
async fn dropping_a_stream_early_keeps_the_last_saved_snapshot_and_a_later_run_resumes_from_it() {
    let storage = Arc::new(InMemoryStorage::new());
    let first = resume_swarm(&storage, None);
    {
        let mut stream = first.stream("start".into(), MultiAgentInvokeOptions::default());
        while let Some(event) = stream.next().await {
            if let MultiAgentStreamEvent::AfterNodeCall(data) = event.unwrap()
                && data.node_id == "a"
            {
                break;
            }
        }
    }

    let mut state = MultiAgentState::new(["a", "b"]);
    let restored = session_manager(&storage)
        .restore_multi_agent_snapshot(&first, Some(&mut state), None)
        .await
        .unwrap();
    assert!(restored);
    assert_eq!(state.node("a").unwrap().status, Status::Completed);
    assert_ne!(state.node("b").unwrap().status, Status::Completed);

    // `a`'s model has no second turn, so re-running it would fail the node.
    let result = invoke(&resume_swarm(&storage, None), "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(node_ids(&result), ["a", "b"]);
    assert_eq!(result.content, [ContentBlock::text("done by b")]);
}

// --- options and hook registration, as on `Agent` ------------------------------------------------

#[test]
fn builds_a_swarm_config_through_its_builder() {
    let config = SwarmConfig::builder()
        .max_steps(6)
        .repetitive_handoff_detection_window(4)
        .repetitive_handoff_min_unique_agents(2)
        .timeout(Duration::from_secs(60))
        .node_timeout(Duration::from_secs(10))
        .build();
    assert_eq!(
        config,
        SwarmConfig {
            max_steps: Some(6),
            repetitive_handoff_detection_window: 4,
            repetitive_handoff_min_unique_agents: 2,
            timeout: Some(Duration::from_secs(60)),
            node_timeout: Some(Duration::from_secs(10)),
        }
    );
    assert_eq!(SwarmConfig::builder().build(), SwarmConfig::default());
    let swarm = swarm(
        Swarm::builder()
            .nodes([final_agent("a", "hi"), final_agent("b", "hi")])
            .config(config),
    );
    assert_eq!(swarm.config(), &config);
}

struct CountNodes(Arc<AtomicUsize>);

#[async_trait::async_trait]
impl<'a> crate::hooks::Hook<BeforeNodeCallEvent<'a>> for CountNodes {
    async fn handle(&self, _event: &mut BeforeNodeCallEvent<'a>) -> std::result::Result<(), crate::BoxError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

#[tokio::test]
async fn registers_a_hook_implementation_and_removes_it_through_its_cleanup() {
    let swarm = swarm(Swarm::builder().nodes([
        handoff_agent("a", json!({"agentId": "b", "message": "go to b"})),
        final_agent("b", "done by b"),
    ]));
    let count = Arc::new(AtomicUsize::new(0));
    let cleanup = swarm.add_hook_impl::<BeforeNodeCallEvent<'_>>(CountNodes(count.clone()));
    assert_eq!(invoke(&swarm, "go").await.unwrap().status, Status::Completed);
    assert_eq!(count.load(Ordering::SeqCst), 2);
    cleanup.remove();
    invoke(&swarm, "again").await.unwrap();
    assert_eq!(count.load(Ordering::SeqCst), 2);
}
