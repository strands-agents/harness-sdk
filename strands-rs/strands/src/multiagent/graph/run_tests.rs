//! Ports the Graph cases of `strands-ts/src/multiagent/__tests__/interrupts.test.ts` and
//! `graph.invocation-state.test.ts`, and `graph.invocation-context.test.ts`.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;

use super::*;
use crate::agent::{Agent, InvokeLimits};
use crate::hooks::{AfterInvocationEvent, BeforeModelCallEvent};
use crate::interrupt::InterruptSource;
use crate::models::streaming::Usage;
use crate::multiagent::test_support::{agent_with, collect, event_types, make_agent};
use crate::storage::InMemoryStorage;
use crate::test_support::MockTool;
use crate::testing::{MockModel, MockTurn};
use crate::tools::ToolOutcome;
use crate::types::{InterruptParams, InterruptResponse, ToolResultBlock, ToolUseBlock};

fn session_manager(storage: &Arc<InMemoryStorage>) -> SessionManager {
    SessionManager::builder()
        .session_id("test-session")
        .storage(storage.clone())
        .build()
        .unwrap()
}

/// A tool that interrupts once, then returns `resume_value`.
fn interrupting_tool(name: &str, interrupt_name: &'static str) -> MockTool {
    MockTool::new(name).with_result(move |context| {
        let params = InterruptParams::new(interrupt_name).with_reason(format!("need {interrupt_name}"));
        match context.interrupt(params) {
            Ok(_) => ToolResultBlock::success(context.tool_use().tool_use_id.clone(), Vec::new()).into(),
            Err(interrupt) => ToolOutcome::Interrupt(interrupt),
        }
    })
}

fn tool_use_turn(name: &str, tool_use_id: &str) -> MockTurn {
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

async fn invoke(graph: &Graph, input: impl Into<MultiAgentInput>) -> Result<MultiAgentResult> {
    graph.invoke(input.into(), MultiAgentInvokeOptions::default()).await
}

use crate::types::JsonValue;

// --- interrupts ---------------------------------------------------------------------------------

#[tokio::test]
async fn graph_agent_interrupts_resumes_via_top_level_session_manager() {
    let storage = Arc::new(InMemoryStorage::new());
    let first = Graph::builder()
        .node(tool_agent(
            "a",
            MockModel::new().with_turn(tool_use_turn("confirmTool", "tool-1")),
            interrupting_tool("confirmTool", "confirm"),
        ))
        .session_manager(session_manager(&storage))
        .build()
        .unwrap();
    let interrupted = invoke(&first, "go").await.unwrap();
    assert_eq!(interrupted.status, Status::Interrupted);
    assert_eq!(interrupted.interrupts.len(), 1);

    let model = MockModel::from_turns(["done", "unreachable"]);
    let second = Graph::builder()
        .node(tool_agent(
            "a",
            model.clone(),
            interrupting_tool("confirmTool", "confirm"),
        ))
        .session_manager(session_manager(&storage))
        .build()
        .unwrap();
    let result = invoke(&second, answer(&interrupted, json!("yes"))).await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert!(result.interrupts.is_empty());
    assert!(result.results.iter().all(|result| result.interrupts.is_empty()));
    assert_eq!(model.call_count(), 1);
}

#[tokio::test(start_paused = true)]
async fn graph_parallel_interrupt_on_one_branch_lets_in_flight_sibling_finish() {
    let graph = Graph::builder()
        .node(make_agent("start", "go"))
        .node(tool_agent(
            "interrupter",
            MockModel::new().with_turn(tool_use_turn("confirmTool", "tool-i")),
            interrupting_tool("confirmTool", "confirm"),
        ))
        .node(agent_with(
            "sibling",
            MockModel::new().with_turn(MockTurn::text("done").with_delay(Duration::from_millis(50))),
        ))
        .edges([("start", "interrupter"), ("start", "sibling")])
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let result = invoke(&graph, "begin").await.unwrap();
    assert_eq!(result.status, Status::Interrupted);
    let find = |id: &str| result.results.iter().find(|result| result.node_id == id).unwrap();
    assert_eq!(find("sibling").status, Status::Completed);
    assert_eq!(find("interrupter").status, Status::Interrupted);
    assert_eq!(find("interrupter").interrupts.len(), 1);
}

#[tokio::test]
async fn nested_orchestrator_interrupts_bubble_up_but_do_not_round_trip_without_a_nested_session_manager() {
    let storage = Arc::new(InMemoryStorage::new());
    let build_inner = || {
        Graph::builder()
            .id("inner")
            .node(tool_agent(
                "inner-agent",
                MockModel::new().with_turn(tool_use_turn("confirmTool", "tool-n")),
                interrupting_tool("confirmTool", "confirm_nested"),
            ))
            .build()
            .unwrap()
    };
    let first = Graph::builder()
        .node(build_inner())
        .session_manager(session_manager(&storage))
        .build()
        .unwrap();
    let interrupted = invoke(&first, "go").await.unwrap();
    assert_eq!(interrupted.status, Status::Interrupted);
    assert_eq!(interrupted.interrupts.len(), 1);

    let second = Graph::builder()
        .node(build_inner())
        .session_manager(session_manager(&storage))
        .build()
        .unwrap();
    let result = invoke(&second, answer(&interrupted, json!("yes"))).await.unwrap();
    let inner = result.results.iter().find(|result| result.node_id == "inner").unwrap();
    assert_eq!(inner.status, Status::Failed);
    assert!(
        inner
            .error
            .as_ref()
            .unwrap()
            .to_string()
            .contains("no node found with matching interrupt")
    );
}

#[tokio::test]
async fn graph_before_node_call_event_interrupt_gates_a_node_before_it_runs_resumes_via_session_manager() {
    let storage = Arc::new(InMemoryStorage::new());
    let first = Graph::builder()
        .node(make_agent("execute", "executed"))
        .session_manager(session_manager(&storage))
        .build()
        .unwrap();
    first.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
        if event.node_id() == "execute" {
            let _ = event.interrupt(InterruptParams::new("node_approval").with_reason("approve?"));
        }
    });
    let interrupted = invoke(&first, "begin").await.unwrap();
    assert_eq!(interrupted.status, Status::Interrupted);
    assert_eq!(interrupted.interrupts.len(), 1);
    assert_eq!(interrupted.interrupts[0].source, InterruptSource::MultiagentHook);

    let second = Graph::builder()
        .node(make_agent("execute", "executed"))
        .session_manager(session_manager(&storage))
        .build()
        .unwrap();
    second.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
        if event.node_id() != "execute" {
            return;
        }
        let approved = event
            .interrupt(InterruptParams::new("node_approval").with_reason("approve?"))
            .is_ok_and(|response| response["approved"] == json!(true));
        if !approved {
            event.set_cancel("not approved");
        }
    });
    let result = invoke(&second, answer(&interrupted, json!({"approved": true})))
        .await
        .unwrap();
    assert_eq!(result.status, Status::Completed);
    let executed = result
        .results
        .iter()
        .find(|result| result.node_id == "execute")
        .unwrap();
    assert_eq!(executed.status, Status::Completed);
    assert!(executed.content.iter().any(|block| block.as_text() == Some("executed")));
}

#[tokio::test]
async fn graph_hook_gate_plus_tool_interrupt_across_successive_runs_each_layer_resumed_in_turn() {
    let storage = Arc::new(InMemoryStorage::new());
    let build = |model: MockModel| {
        let graph = Graph::builder()
            .node(tool_agent(
                "a",
                model,
                interrupting_tool("toolInterrupt", "tool_confirm"),
            ))
            .session_manager(session_manager(&storage))
            .build()
            .unwrap();
        graph.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
            let _ = event.interrupt(InterruptParams::new("hook_gate").with_reason("approve node?"));
        });
        graph
    };
    let run1 = invoke(
        &build(MockModel::new().with_turn(tool_use_turn("toolInterrupt", "tool-1"))),
        "begin",
    )
    .await
    .unwrap();
    assert_eq!(run1.status, Status::Interrupted);
    assert_eq!(run1.interrupts[0].source, InterruptSource::MultiagentHook);

    let run2 = invoke(
        &build(MockModel::new().with_turn(tool_use_turn("toolInterrupt", "tool-1"))),
        answer(&run1, json!({"approved": true})),
    )
    .await
    .unwrap();
    assert_eq!(run2.status, Status::Interrupted);
    assert_eq!(run2.interrupts[0].source, InterruptSource::Tool);
}

#[tokio::test]
async fn graph_hook_gated_node_still_emits_node_result_event_and_after_node_call_event() {
    let graph = Graph::builder()
        .node(agent_with("gated", MockModel::new()))
        .build()
        .unwrap();
    graph.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
        let _ = event.interrupt(InterruptParams::new("gate").with_reason("approve?"));
    });
    let (events, result) = collect(&graph, "hi", MultiAgentInvokeOptions::default()).await;
    assert_eq!(result.unwrap().status, Status::Interrupted);
    let types = event_types(&events);
    let position = |name: &str| types.iter().position(|t| *t == name).unwrap();
    assert!(position("beforeNodeCallEvent") < position("nodeResultEvent"));
    assert!(position("nodeResultEvent") < position("afterNodeCallEvent"));
}

#[tokio::test]
async fn graph_resume_against_a_graph_whose_topology_changed_throws_a_descriptive_error() {
    let storage = Arc::new(InMemoryStorage::new());
    let first = Graph::builder()
        .node(tool_agent(
            "will-vanish",
            MockModel::new().with_turn(tool_use_turn("confirmTool", "tool-topo")),
            interrupting_tool("confirmTool", "confirm_top"),
        ))
        .session_manager(session_manager(&storage))
        .build()
        .unwrap();
    let interrupted = invoke(&first, "go").await.unwrap();
    assert_eq!(interrupted.status, Status::Interrupted);

    let second = Graph::builder()
        .node(agent_with("different-node", MockModel::new()))
        .session_manager(session_manager(&storage))
        .build()
        .unwrap();
    let error = invoke(&second, answer(&interrupted, json!("yes"))).await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "node_id=<will-vanish>, graph_id=<graph> | resume response targets a node missing from the graph; topology changed between save and resume?"
    );
}

#[tokio::test]
async fn resumes_an_interrupted_run_on_the_same_graph_without_a_session_manager() {
    let graph = Graph::builder()
        .node(make_agent("a", "a-reply"))
        .node(make_agent("b", "b-reply"))
        .edge("a", "b")
        .build()
        .unwrap();
    graph.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
        if event.node_id() == "b" {
            let _ = event.interrupt("approve");
        }
    });
    let interrupted = invoke(&graph, "task").await.unwrap();
    assert_eq!(interrupted.status, Status::Interrupted);
    let result = invoke(&graph, answer(&interrupted, json!("yes"))).await.unwrap();
    assert_eq!(result.status, Status::Completed);
    let completed: Vec<&str> = result.results.iter().map(|result| result.node_id.as_str()).collect();
    assert_eq!(completed, ["a", "b"]);
    assert_eq!(result.content[0].as_text(), Some("b-reply"));
}

// --- invocation state ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
struct RequestId(&'static str);

#[derive(Clone, Debug, PartialEq)]
struct TouchedByA;

/// An event label and the request id its invocation state held.
type Observed = (String, Option<RequestId>);

/// An event name and the invocation context it carried.
type SeenContext = (&'static str, Option<InvocationContext>);

#[tokio::test]
async fn forwards_invocation_state_to_every_node_and_mutations_from_one_node_are_visible_to_the_next() {
    let seen_by_b = Arc::new(Mutex::new(None));
    let agent_a = make_agent("a", "A done");
    agent_a.add_hook(|event: &mut BeforeModelCallEvent<'_>| {
        assert_eq!(event.invocation_state().get::<RequestId>(), Some(RequestId("r-1")));
        event.invocation_state().insert(TouchedByA);
    });
    let agent_b = make_agent("b", "B done");
    let seen = seen_by_b.clone();
    agent_b.add_hook(move |event: &mut BeforeModelCallEvent<'_>| {
        *seen.lock().unwrap() = Some(event.invocation_state().get::<TouchedByA>());
    });
    let graph = Graph::builder()
        .node(agent_a)
        .node(agent_b)
        .edge("a", "b")
        .build()
        .unwrap();
    let state = InvocationState::new();
    state.insert(RequestId("r-1"));
    let options = MultiAgentInvokeOptions {
        invocation_state: Some(state.clone()),
        ..MultiAgentInvokeOptions::default()
    };
    graph.invoke("hello".into(), options).await.unwrap();
    assert_eq!(*seen_by_b.lock().unwrap(), Some(Some(TouchedByA)));
    assert_eq!(state.get::<TouchedByA>(), Some(TouchedByA));
}

#[tokio::test]
async fn defaults_invocation_state_to_empty_when_none_is_passed() {
    let observed = Arc::new(Mutex::new(None));
    let agent = make_agent("a", "A done");
    let seen = observed.clone();
    agent.add_hook(move |event: &mut BeforeModelCallEvent<'_>| {
        *seen.lock().unwrap() = Some(event.invocation_state().is_empty());
    });
    let graph = Graph::builder().node(agent).build().unwrap();
    invoke(&graph, "hello").await.unwrap();
    assert_eq!(*observed.lock().unwrap(), Some(true));
}

#[tokio::test]
async fn every_orchestrator_and_node_event_in_a_run_carries_the_same_invocation_state() {
    let graph = Graph::builder()
        .nodes([make_agent("a", "A done"), make_agent("b", "B done")])
        .edge("a", "b")
        .build()
        .unwrap();
    let observed: Arc<Mutex<Vec<Observed>>> = Arc::default();
    macro_rules! record {
        ($event:ty, $label:expr) => {{
            let observed = observed.clone();
            graph.add_hook(move |event: &mut $event| {
                let label: String = $label(&*event);
                observed
                    .lock()
                    .unwrap()
                    .push((label, event.invocation_state().get::<RequestId>()));
            });
        }};
    }
    record!(
        BeforeMultiAgentInvocationEvent<'_>,
        |_: &BeforeMultiAgentInvocationEvent<'_>| "BeforeMultiAgentInvocation".to_owned()
    );
    record!(
        AfterMultiAgentInvocationEvent<'_>,
        |_: &AfterMultiAgentInvocationEvent<'_>| "AfterMultiAgentInvocation".to_owned()
    );
    record!(BeforeNodeCallEvent<'_>, |e: &BeforeNodeCallEvent<'_>| format!(
        "BeforeNodeCall:{}",
        e.node_id()
    ));
    record!(AfterNodeCallEvent<'_>, |e: &AfterNodeCallEvent<'_>| format!(
        "AfterNodeCall:{}",
        e.node_id()
    ));
    record!(NodeStreamUpdateEvent<'_>, |e: &NodeStreamUpdateEvent<'_>| format!(
        "NodeStreamUpdate:{}",
        e.node_id()
    ));
    record!(NodeResultEvent<'_>, |e: &NodeResultEvent<'_>| format!(
        "NodeResult:{}",
        e.node_id()
    ));
    record!(MultiAgentHandoffEvent<'_>, |_: &MultiAgentHandoffEvent<'_>| {
        "MultiAgentHandoff".to_owned()
    });
    record!(MultiAgentResultEvent, |_: &MultiAgentResultEvent| "MultiAgentResult"
        .to_owned());
    let state = InvocationState::new();
    state.insert(RequestId("r-1"));
    let options = MultiAgentInvokeOptions {
        invocation_state: Some(state),
        ..MultiAgentInvokeOptions::default()
    };
    graph.invoke("hello".into(), options).await.unwrap();
    let observed = observed.lock().unwrap();
    assert!(observed.len() > 8);
    for (label, request_id) in observed.iter() {
        assert_eq!(
            request_id,
            &Some(RequestId("r-1")),
            "event={label} saw another invocation state"
        );
    }
}

// --- invocation context -------------------------------------------------------------------------

fn one_turn_agent(id: &str) -> Agent {
    agent_with(
        id,
        MockModel::new().with_turn(MockTurn::text(format!("{id} done")).with_usage(Usage::new(1, 1, 2))),
    )
}

fn chain(ids: &[&str]) -> GraphBuilder {
    let mut builder = Graph::builder().nodes(ids.iter().map(|id| one_turn_agent(id)));
    for pair in ids.windows(2) {
        builder = builder.edge(pair[0], pair[1]);
    }
    builder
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

fn usage(turns_taken: u64, usage: Usage) -> crate::agent::InvocationContextUsage {
    crate::agent::InvocationContextUsage { turns_taken, usage }
}

fn summary(result: &MultiAgentResult) -> Vec<(String, Status, Option<String>)> {
    result
        .results
        .iter()
        .map(|result| {
            (
                result.node_id.clone(),
                result.status,
                result.error.as_ref().map(ToString::to_string),
            )
        })
        .collect()
}

#[tokio::test]
async fn folds_every_node_model_usage_and_turn_into_one_shared_request_total() {
    let agent_a = agent_with(
        "a",
        MockModel::new().with_turn(MockTurn::text("A done").with_usage(Usage::new(10, 25, 35))),
    );
    let agent_b = agent_with(
        "b",
        MockModel::new().with_turn(MockTurn::text("B done").with_usage(Usage::new(20, 35, 55))),
    );
    let shared = Arc::new(Mutex::new(None));
    let seen = shared.clone();
    agent_b.add_hook(move |event: &mut AfterInvocationEvent<'_>| {
        *seen.lock().unwrap() = event.invocation_context().cloned();
    });
    let graph = Graph::builder()
        .node(agent_a)
        .node(agent_b)
        .edge("a", "b")
        .build()
        .unwrap();
    let result = invoke(&graph, "hello").await.unwrap();
    let shared = shared.lock().unwrap().clone().unwrap();
    assert_eq!(shared.usage(), usage(2, Usage::new(30, 60, 90)));
    assert!(result.invocation_context.unwrap().ptr_eq(&shared));
}

#[tokio::test]
async fn adds_its_usage_to_the_request_when_it_runs_inside_a_nested_calls_own_limits() {
    let analyst = agent_with(
        "analyst",
        MockModel::new().with_turn(MockTurn::text("done").with_usage(Usage::new(2, 3, 5))),
    );
    let graph = Graph::builder().node(analyst).build().unwrap();
    let request = InvocationContext::new(None);
    request.record_usage(&Usage::new(100, 100, 200));
    let nested = InvocationContext::nested(limits(5), &request);
    let options = MultiAgentInvokeOptions {
        invocation_context: Some(nested.clone()),
        ..MultiAgentInvokeOptions::default()
    };
    let result = graph.invoke("analyze".into(), options).await.unwrap();
    assert!(result.invocation_context.unwrap().ptr_eq(&nested));
    assert_eq!(nested.usage(), usage(1, Usage::new(2, 3, 5)));
    assert_eq!(request.usage(), usage(1, Usage::new(102, 103, 205)));
}

#[tokio::test]
async fn fails_a_node_whose_agent_stops_on_the_forwarded_request_limit() {
    let graph = Graph::builder()
        .node(agent_with("analyst", MockModel::new().with_turn("never reached")))
        .build()
        .unwrap();
    let spent = InvocationContext::new(limits(1));
    spent.record_turn();
    let options = MultiAgentInvokeOptions {
        invocation_context: Some(spent),
        ..MultiAgentInvokeOptions::default()
    };
    let result = graph.invoke("analyze".into(), options).await.unwrap();
    assert_eq!(
        summary(&result),
        [("analyst".to_owned(), Status::Failed, Some(limit_message("analyst")))]
    );
}

#[tokio::test]
async fn fails_the_node_that_reaches_the_limits_a_root_graph_starts_its_request_with_and_runs_none_after_it() {
    let graph = chain(&["a", "b", "c"]).build().unwrap();
    let options = MultiAgentInvokeOptions {
        limits: limits(1),
        ..MultiAgentInvokeOptions::default()
    };
    let result = graph.invoke("go".into(), options).await.unwrap();
    assert_eq!(result.status, Status::Failed);
    assert_eq!(
        summary(&result),
        [
            ("a".to_owned(), Status::Completed, None),
            ("b".to_owned(), Status::Failed, Some(limit_message("b"))),
        ]
    );
    assert_eq!(
        result.invocation_context.unwrap().usage(),
        usage(1, Usage::new(1, 1, 2))
    );
}

#[tokio::test]
async fn fails_a_node_queued_on_an_independent_branch_on_its_first_turn_check_without_calling_its_model() {
    let graph = Graph::builder()
        .nodes([one_turn_agent("a"), one_turn_agent("b")])
        .max_concurrency(1)
        .build()
        .unwrap();
    let options = MultiAgentInvokeOptions {
        limits: limits(1),
        ..MultiAgentInvokeOptions::default()
    };
    let result = graph.invoke("go".into(), options).await.unwrap();
    assert_eq!(
        summary(&result),
        [
            ("a".to_owned(), Status::Completed, None),
            ("b".to_owned(), Status::Failed, Some(limit_message("b"))),
        ]
    );
    assert_eq!(
        result.invocation_context.unwrap().usage(),
        usage(1, Usage::new(1, 1, 2))
    );
}

#[tokio::test]
async fn stops_a_nested_graph_with_its_own_limits_when_either_is_stricter() {
    for (request_limits, own_limits) in [(5, 1), (1, 5)] {
        let request = InvocationContext::new(limits(request_limits));
        let graph = chain(&["a", "b"]).build().unwrap();
        let options = MultiAgentInvokeOptions {
            invocation_context: Some(request.clone()),
            limits: limits(own_limits),
            ..MultiAgentInvokeOptions::default()
        };
        let result = graph.invoke("go".into(), options).await.unwrap();
        let failed = result
            .results
            .iter()
            .find(|result| result.status == Status::Failed)
            .unwrap();
        assert_eq!(failed.error.as_ref().unwrap().to_string(), limit_message("b"));
        let own = result.invocation_context.unwrap();
        assert_eq!(own.usage(), usage(1, Usage::new(1, 1, 2)));
        assert_eq!(request.usage(), usage(1, Usage::new(1, 1, 2)));
        assert!(!own.ptr_eq(&request));
    }
}

#[tokio::test]
async fn rejects_a_non_positive_limit() {
    let graph = chain(&["a", "b"]).build().unwrap();
    let options = MultiAgentInvokeOptions {
        limits: limits(0),
        ..MultiAgentInvokeOptions::default()
    };
    let error = graph.invoke("go".into(), options).await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "limits.turns must be a positive finite number, got 0"
    );
}

#[tokio::test]
async fn attaches_the_requests_invocation_context_to_every_multi_agent_event() {
    let graph = chain(&["a", "b"]).build().unwrap();
    graph.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
        if event.node_id() == "b" {
            event.set_cancel(true);
        }
    });
    let contexts: Arc<Mutex<Vec<SeenContext>>> = Arc::default();
    macro_rules! record {
        ($event:ty, $name:literal) => {{
            let contexts = contexts.clone();
            graph.add_hook(move |event: &mut $event| {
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
    let options = MultiAgentInvokeOptions {
        limits: limits(5),
        ..MultiAgentInvokeOptions::default()
    };
    let (events, result) = collect(&graph, "go", options).await;
    let context = result.unwrap().invocation_context.unwrap();
    let mut types: Vec<&str> = event_types(&events);
    types.sort_unstable();
    types.dedup();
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
async fn lets_an_edge_handler_read_the_requests_usage_from_the_state() {
    let seen = Arc::new(Mutex::new(None));
    let usage_seen = seen.clone();
    let graph = Graph::builder()
        .nodes([one_turn_agent("a"), one_turn_agent("b")])
        .conditional_edge("a", "b", move |state| {
            *usage_seen.lock().unwrap() = state.invocation_context().map(InvocationContext::usage);
            true
        })
        .build()
        .unwrap();
    invoke(&graph, "go").await.unwrap();
    assert_eq!(*seen.lock().unwrap(), Some(usage(1, Usage::new(1, 1, 2))));
}

#[tokio::test]
async fn binds_a_resumed_run_to_its_own_request() {
    let graph = Graph::builder()
        .nodes([
            agent_with("a", MockModel::from_turns(["a done", "a done"])),
            one_turn_agent("b"),
        ])
        .edge("a", "b")
        .build()
        .unwrap();
    graph.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
        if event.node_id() == "a" {
            let _ = event.interrupt(InterruptParams::new("approval").with_reason("approve?"));
        }
    });
    let interrupted = invoke(&graph, "go").await.unwrap();
    let contexts: Arc<Mutex<Vec<Option<InvocationContext>>>> = Arc::default();
    let seen = contexts.clone();
    graph.add_hook(move |event: &mut NodeResultEvent<'_>| {
        seen.lock().unwrap().push(event.invocation_context().cloned());
    });
    let result = invoke(&graph, answer(&interrupted, json!("yes"))).await.unwrap();
    let context = result.invocation_context.unwrap();
    assert!(!context.ptr_eq(interrupted.invocation_context.as_ref().unwrap()));
    let contexts = contexts.lock().unwrap();
    assert!(!contexts.is_empty());
    assert!(
        contexts
            .iter()
            .all(|seen| seen.as_ref().is_some_and(|seen| seen.ptr_eq(&context)))
    );
}
