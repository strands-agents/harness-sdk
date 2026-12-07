//! Ports `strands-ts/src/multiagent/__tests__/swarm.invocation-context.test.ts`,
//! `swarm.invocation-state.test.ts` and the Swarm cases of `interrupts.test.ts`.

use std::sync::{Arc, Mutex};

use serde_json::json;

use super::tests::{decision, final_agent, handoff_agent, handoff_agent_on};
use super::*;
use crate::agent::{Agent, InvocationContextUsage, InvokeLimits};
use crate::hooks::{AfterInvocationEvent, BeforeModelCallEvent};
use crate::interrupt::InterruptSource;
use crate::models::streaming::Usage;
use crate::multiagent::test_support::{agent_with, collect, event_types, node_ids};
use crate::storage::InMemoryStorage;
use crate::test_support::MockTool;
use crate::testing::{MockModel, MockTurn};
use crate::tools::ToolOutcome;
use crate::types::{InterruptParams, InterruptResponse, ToolResultBlock, ToolUseBlock};

/// An agent that hands off to `next` (or ends) and reports `usage` for its one call.
fn usage_agent(id: &str, next: Option<&str>, usage: Usage) -> Agent {
    let mut handoff = json!({"message": format!("from {id}")});
    if let Some(next) = next {
        handoff["agentId"] = json!(next);
    }
    handoff_agent_on(
        id,
        MockModel::new().with_turn(decision(&format!("tool-{id}"), handoff).with_usage(usage)),
    )
}

fn limits(turns: u64) -> Option<InvokeLimits> {
    Some(InvokeLimits {
        turns: Some(turns),
        ..InvokeLimits::default()
    })
}

fn limit_message(id: &str) -> String {
    format!("Agent '{id}' stopped early (limitTurns): a limit on this call was reached, so its answer is incomplete")
}

fn one_turn(usage: Usage) -> InvocationContextUsage {
    InvocationContextUsage { turns_taken: 1, usage }
}

fn chain() -> Swarm {
    let usage = Usage::new(1, 1, 2);
    Swarm::builder()
        .nodes([usage_agent("a", Some("b"), usage), usage_agent("b", None, usage)])
        .build()
        .unwrap()
}

// --- invocation context -------------------------------------------------------------------------

#[tokio::test]
async fn folds_every_node_model_usage_into_one_shared_request_total() {
    let agent_a = usage_agent("a", Some("b"), Usage::new(10, 25, 35));
    let agent_b = usage_agent("b", None, Usage::new(20, 35, 55));
    let shared = Arc::new(Mutex::new(None));
    let seen = shared.clone();
    agent_b.add_hook(move |event: &mut AfterInvocationEvent<'_>| {
        *seen.lock().unwrap() = event.invocation_context().cloned();
    });
    let swarm = Swarm::builder().nodes([agent_a, agent_b]).build().unwrap();
    swarm
        .invoke("hello".into(), MultiAgentInvokeOptions::default())
        .await
        .unwrap();
    let shared = shared.lock().unwrap().clone().unwrap();
    assert_eq!(
        shared.usage(),
        InvocationContextUsage {
            turns_taken: 2,
            usage: Usage::new(30, 60, 90)
        }
    );
}

#[tokio::test]
async fn fails_the_node_that_reaches_the_limits_a_root_swarm_starts_its_request_with() {
    let options = MultiAgentInvokeOptions {
        limits: limits(1),
        ..MultiAgentInvokeOptions::default()
    };
    let result = chain().invoke("hello".into(), options).await.unwrap();
    assert_eq!(result.status, Status::Failed);
    let nodes: Vec<(&str, Status, Option<String>)> = result
        .results
        .iter()
        .map(|result| {
            (
                result.node_id.as_str(),
                result.status,
                result.error.as_ref().map(ToString::to_string),
            )
        })
        .collect();
    assert_eq!(
        nodes,
        [
            ("a", Status::Completed, None),
            ("b", Status::Failed, Some(limit_message("b")))
        ]
    );
    assert_eq!(
        result.invocation_context.unwrap().usage(),
        one_turn(Usage::new(1, 1, 2))
    );
}

#[tokio::test]
async fn stops_a_nested_swarm_with_its_own_limits_when_either_is_stricter() {
    for (request_limits, own_limits) in [(5, 1), (1, 5)] {
        let request = InvocationContext::new(limits(request_limits));
        let options = MultiAgentInvokeOptions {
            invocation_context: Some(request.clone()),
            limits: limits(own_limits),
            ..MultiAgentInvokeOptions::default()
        };
        let result = chain().invoke("hello".into(), options).await.unwrap();
        let failed = result
            .results
            .iter()
            .find(|result| result.status == Status::Failed)
            .unwrap();
        assert_eq!(failed.error.as_ref().unwrap().to_string(), limit_message("b"));
        let own = result.invocation_context.unwrap();
        assert_eq!(own.usage(), one_turn(Usage::new(1, 1, 2)));
        assert_eq!(request.usage(), one_turn(Usage::new(1, 1, 2)));
        assert!(!own.ptr_eq(&request));
    }
}

#[tokio::test]
async fn rejects_a_non_positive_limit() {
    let options = MultiAgentInvokeOptions {
        limits: limits(0),
        ..MultiAgentInvokeOptions::default()
    };
    let error = chain().invoke("hello".into(), options).await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "limits.turns must be a positive finite number, got 0"
    );
}

type SeenContext = (&'static str, Option<InvocationContext>);

fn record_contexts(swarm: &Swarm) -> Arc<Mutex<Vec<SeenContext>>> {
    let contexts: Arc<Mutex<Vec<SeenContext>>> = Arc::default();
    macro_rules! record {
        ($event:ty, $name:literal) => {{
            let contexts = contexts.clone();
            swarm.add_hook(move |event: &mut $event| {
                contexts
                    .lock()
                    .unwrap()
                    .push(($name, event.invocation_context().cloned()));
            });
        }};
    }
    record!(BeforeMultiAgentInvocationEvent<'_>, "beforeMultiAgentInvocationEvent");
    record!(BeforeNodeCallEvent<'_>, "beforeNodeCallEvent");
    record!(NodeStreamUpdateEvent<'_>, "nodeStreamUpdateEvent");
    record!(NodeResultEvent<'_>, "nodeResultEvent");
    record!(AfterNodeCallEvent<'_>, "afterNodeCallEvent");
    record!(MultiAgentHandoffEvent<'_>, "multiAgentHandoffEvent");
    record!(NodeCancelEvent<'_>, "nodeCancelEvent");
    record!(AfterMultiAgentInvocationEvent<'_>, "afterMultiAgentInvocationEvent");
    record!(MultiAgentResultEvent, "multiAgentResultEvent");
    contexts
}

#[tokio::test]
async fn attaches_the_requests_invocation_context_to_every_multi_agent_event() {
    let swarm = chain();
    swarm.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
        if event.node_id() == "b" {
            event.set_cancel(true);
        }
    });
    let contexts = record_contexts(&swarm);
    let options = MultiAgentInvokeOptions {
        limits: limits(5),
        ..MultiAgentInvokeOptions::default()
    };
    let (events, result) = collect(&swarm, "hello", options).await;
    let context = result.unwrap().invocation_context.unwrap();
    let mut types = event_types(&events);
    types.sort_unstable();
    types.dedup();
    assert_eq!(
        types,
        [
            "afterMultiAgentInvocationEvent",
            "afterNodeCallEvent",
            "beforeMultiAgentInvocationEvent",
            "beforeNodeCallEvent",
            "multiAgentHandoffEvent",
            "multiAgentResultEvent",
            "nodeCancelEvent",
            "nodeResultEvent",
            "nodeStreamUpdateEvent",
        ]
    );
    let contexts = contexts.lock().unwrap();
    let mut seen: Vec<&str> = contexts.iter().map(|(name, _)| *name).collect();
    seen.sort_unstable();
    seen.dedup();
    assert_eq!(seen, types);
    assert!(
        contexts
            .iter()
            .all(|(_, seen)| seen.as_ref().is_some_and(|seen| seen.ptr_eq(&context)))
    );
}

#[tokio::test]
async fn binds_a_resumed_run_to_its_own_request() {
    let swarm = Swarm::builder()
        .node(usage_agent("a", None, Usage::new(1, 1, 2)))
        .build()
        .unwrap();
    swarm.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
        let _ = event.interrupt(InterruptParams::new("approval").with_reason("approve?"));
    });
    let interrupted = swarm
        .invoke("hello".into(), MultiAgentInvokeOptions::default())
        .await
        .unwrap();
    let response = vec![InterruptResponse::new(interrupted.interrupts[0].id.clone(), "yes")];
    let contexts = record_contexts(&swarm);
    let (_, result) = collect(&swarm, response, MultiAgentInvokeOptions::default()).await;
    let context = result.unwrap().invocation_context.unwrap();
    assert!(!context.ptr_eq(interrupted.invocation_context.as_ref().unwrap()));
    let contexts = contexts.lock().unwrap();
    assert!(!contexts.is_empty());
    assert!(
        contexts
            .iter()
            .all(|(_, seen)| seen.as_ref().is_some_and(|seen| seen.ptr_eq(&context)))
    );
}

// --- invocation state ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
struct RequestId(&'static str);

#[derive(Clone, Debug, PartialEq)]
struct TouchedByA;

#[tokio::test]
async fn forwards_invocation_state_to_every_node_and_mutations_from_one_node_are_visible_to_the_next() {
    let agent_a = handoff_agent("a", json!({"agentId": "b", "message": "to b"}));
    agent_a.add_hook(|event: &mut BeforeModelCallEvent<'_>| {
        assert_eq!(event.invocation_state().get::<RequestId>(), Some(RequestId("r-1")));
        event.invocation_state().insert(TouchedByA);
    });
    let agent_b = final_agent("b", "done");
    let seen_by_b = Arc::new(Mutex::new(None));
    let seen = seen_by_b.clone();
    agent_b.add_hook(move |event: &mut BeforeModelCallEvent<'_>| {
        *seen.lock().unwrap() = Some(event.invocation_state().get::<TouchedByA>());
    });
    let swarm = Swarm::builder().nodes([agent_a, agent_b]).build().unwrap();
    let state = InvocationState::new();
    state.insert(RequestId("r-1"));
    let options = MultiAgentInvokeOptions {
        invocation_state: Some(state.clone()),
        ..MultiAgentInvokeOptions::default()
    };
    swarm.invoke("hello".into(), options).await.unwrap();
    assert_eq!(*seen_by_b.lock().unwrap(), Some(Some(TouchedByA)));
    assert_eq!(state.get::<TouchedByA>(), Some(TouchedByA));
}

#[tokio::test]
async fn defaults_invocation_state_to_empty_when_none_is_passed() {
    let agent = final_agent("a", "done");
    let observed = Arc::new(Mutex::new(None));
    let seen = observed.clone();
    agent.add_hook(move |event: &mut BeforeModelCallEvent<'_>| {
        *seen.lock().unwrap() = Some(event.invocation_state().is_empty());
    });
    let swarm = Swarm::builder().node(agent).build().unwrap();
    swarm
        .invoke("hello".into(), MultiAgentInvokeOptions::default())
        .await
        .unwrap();
    assert_eq!(*observed.lock().unwrap(), Some(true));
}

// --- interrupts ---------------------------------------------------------------------------------

fn session_manager(storage: &Arc<InMemoryStorage>) -> SessionManager {
    SessionManager::builder()
        .session_id("test-session")
        .storage(storage.clone())
        .build()
        .unwrap()
}

fn interrupting_tool(name: &str, interrupt_name: &'static str) -> MockTool {
    MockTool::new(name).with_result(move |context| {
        let params = InterruptParams::new(interrupt_name).with_reason(format!("need {interrupt_name}"));
        match context.interrupt(params) {
            Ok(_) => ToolResultBlock::success(context.tool_use().tool_use_id.clone(), Vec::new()).into(),
            Err(interrupt) => ToolOutcome::Interrupt(interrupt),
        }
    })
}

fn tool_use(name: &str, tool_use_id: &str) -> MockTurn {
    MockTurn::content([ContentBlock::ToolUse(ToolUseBlock::new(name, tool_use_id, json!({})))])
}

fn tool_agent(id: &str, model: MockModel, tool: MockTool) -> Agent {
    Agent::builder()
        .id(id)
        .model(model)
        .tools([tool])
        .printer(false)
        .build()
        .unwrap()
}

fn answer(result: &MultiAgentResult, response: JsonValue) -> MultiAgentInput {
    vec![InterruptResponse::new(result.interrupts[0].id.clone(), response)].into()
}

#[tokio::test]
async fn swarm_agent_interrupts_resumes_via_top_level_session_manager() {
    let storage = Arc::new(InMemoryStorage::new());
    let first = Swarm::builder()
        .node(tool_agent(
            "a",
            MockModel::new().with_turn(tool_use("confirmTool", "tool-A")),
            interrupting_tool("confirmTool", "confirm_a"),
        ))
        .session_manager(session_manager(&storage))
        .build()
        .unwrap();
    let interrupted = first
        .invoke("start".into(), MultiAgentInvokeOptions::default())
        .await
        .unwrap();
    assert_eq!(interrupted.status, Status::Interrupted);
    assert_eq!(interrupted.interrupts.len(), 1);

    let second = Swarm::builder()
        .node(tool_agent(
            "a",
            MockModel::new().with_turn(decision("so-1", json!({"message": "all done"}))),
            interrupting_tool("confirmTool", "confirm_a"),
        ))
        .session_manager(session_manager(&storage))
        .build()
        .unwrap();
    let result = second
        .invoke(answer(&interrupted, json!("ok")), MultiAgentInvokeOptions::default())
        .await
        .unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(result.content, [ContentBlock::text("all done")]);
}

#[tokio::test]
async fn swarm_repetitive_handoff_detection_does_not_swallow_a_session_restored_interrupt_response() {
    let storage = Arc::new(InMemoryStorage::new());
    let tool = || interrupting_tool("confirmTool", "confirm_b");
    let agent_b1 = tool_agent(
        "b",
        MockModel::from_turns([
            decision("handoff-b", json!({"agentId": "a", "message": "to a"})),
            tool_use("confirmTool", "tool-int"),
        ]),
        tool(),
    );
    let first = Swarm::builder()
        .id("my-swarm")
        .node(handoff_agent_on(
            "a",
            MockModel::from_turns([
                decision("t-1", json!({"agentId": "b", "message": "to b"})),
                decision("t-2", json!({"agentId": "b", "message": "to b"})),
            ]),
        ))
        .node(agent_b1)
        .node(final_agent("c", "unused"))
        .repetitive_handoff_detection_window(4)
        .repetitive_handoff_min_unique_agents(3)
        .session_manager(session_manager(&storage))
        .build()
        .unwrap();
    let interrupted = first
        .invoke("start".into(), MultiAgentInvokeOptions::default())
        .await
        .unwrap();
    assert_eq!(interrupted.status, Status::Interrupted);
    let statuses: Vec<(&str, Status)> = interrupted
        .results
        .iter()
        .map(|result| (result.node_id.as_str(), result.status))
        .collect();
    assert_eq!(
        statuses,
        [
            ("a", Status::Completed),
            ("b", Status::Completed),
            ("a", Status::Completed),
            ("b", Status::Interrupted)
        ]
    );

    let second = Swarm::builder()
        .id("my-swarm")
        .node(handoff_agent("a", json!({"agentId": "b", "message": "to b"})))
        .node(tool_agent(
            "b",
            MockModel::new().with_turn(decision("so-b", json!({"message": "all done"}))),
            tool(),
        ))
        .node(final_agent("c", "unused"))
        .repetitive_handoff_detection_window(4)
        .repetitive_handoff_min_unique_agents(3)
        .session_manager(session_manager(&storage))
        .build()
        .unwrap();
    let result = second
        .invoke(answer(&interrupted, json!("yes")), MultiAgentInvokeOptions::default())
        .await
        .unwrap();
    assert_eq!(result.status, Status::Completed);
    assert!(result.error.is_none());
    assert!(result.interrupts.is_empty());
    assert_eq!(node_ids(&result), ["a", "b", "a", "b"]);
}

#[tokio::test]
async fn swarm_before_node_call_event_interrupt_gates_a_node_before_it_runs_resumes_via_session_manager() {
    let storage = Arc::new(InMemoryStorage::new());
    let build = || {
        let swarm = Swarm::builder()
            .node(final_agent("a", "ran"))
            .session_manager(session_manager(&storage))
            .build()
            .unwrap();
        swarm.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
            let _ = event.interrupt(InterruptParams::new("gate").with_reason("approve?"));
        });
        swarm
    };
    let interrupted = build()
        .invoke("begin".into(), MultiAgentInvokeOptions::default())
        .await
        .unwrap();
    assert_eq!(interrupted.status, Status::Interrupted);
    assert_eq!(interrupted.interrupts[0].source, InterruptSource::MultiagentHook);
    let result = build()
        .invoke(
            answer(&interrupted, json!("approved")),
            MultiAgentInvokeOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(result.content, [ContentBlock::text("ran")]);
}

#[tokio::test]
async fn swarm_hook_gated_node_still_emits_node_result_event_and_after_node_call_event() {
    let swarm = Swarm::builder()
        .node(agent_with("a", MockModel::new()))
        .build()
        .unwrap();
    swarm.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
        let _ = event.interrupt(InterruptParams::new("gate").with_reason("approve?"));
    });
    let (events, result) = collect(&swarm, "hi", MultiAgentInvokeOptions::default()).await;
    assert_eq!(result.unwrap().status, Status::Interrupted);
    let types = event_types(&events);
    let position = |name: &str| types.iter().position(|t| *t == name).unwrap();
    assert!(position("beforeNodeCallEvent") < position("nodeResultEvent"));
    assert!(position("nodeResultEvent") < position("afterNodeCallEvent"));
}

#[tokio::test]
async fn swarm_resumes_an_interrupted_run_on_the_same_instance_without_a_session_manager() {
    let swarm = Swarm::builder()
        .nodes([
            handoff_agent("a", json!({"agentId": "b", "message": "to b"})),
            final_agent("b", "done by b"),
        ])
        .build()
        .unwrap();
    swarm.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
        if event.node_id() == "b" {
            let _ = event.interrupt("approve");
        }
    });
    let interrupted = swarm
        .invoke("task".into(), MultiAgentInvokeOptions::default())
        .await
        .unwrap();
    assert_eq!(interrupted.status, Status::Interrupted);
    let result = swarm
        .invoke(answer(&interrupted, json!("yes")), MultiAgentInvokeOptions::default())
        .await
        .unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(node_ids(&result), ["a", "b"]);
    assert_eq!(result.content, [ContentBlock::text("done by b")]);
}

#[tokio::test]
async fn swarm_resume_against_a_swarm_whose_topology_changed_throws_a_descriptive_error() {
    let storage = Arc::new(InMemoryStorage::new());
    let first = Swarm::builder()
        .node(tool_agent(
            "will-vanish",
            MockModel::new().with_turn(tool_use("confirmTool", "tool-topo")),
            interrupting_tool("confirmTool", "confirm_top"),
        ))
        .session_manager(session_manager(&storage))
        .build()
        .unwrap();
    let interrupted = first
        .invoke("go".into(), MultiAgentInvokeOptions::default())
        .await
        .unwrap();
    let second = Swarm::builder()
        .node(final_agent("different", "x"))
        .session_manager(session_manager(&storage))
        .build()
        .unwrap();
    let error = second
        .invoke(answer(&interrupted, json!("yes")), MultiAgentInvokeOptions::default())
        .await
        .unwrap_err();
    assert_eq!(
        error.to_string(),
        "node_id=<will-vanish>, swarm_id=<swarm> | resume response targets a node missing from the swarm; topology changed between save and resume?"
    );
}
