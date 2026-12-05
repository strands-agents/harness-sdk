//! Live Amazon Bedrock tests of the Graph pattern, porting the Graph cases of
//! `strands-ts/test/integ/multiagent/{graph.test.ts, interrupt-hook, interrupt-node,
//! interrupt-session, session-manager}`. Ignored by default; they call Bedrock with the default
//! AWS credential chain and skip when no credentials resolve:
//!
//! ```text
//! cargo test -p strands --features bedrock --test live_graph -- --ignored
//! ```

#![cfg(feature = "bedrock")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::print_stdout,
    reason = "live tests report failures by panicking and print skips"
)]

use aws_config::BehaviorVersion;
use aws_credential_types::provider::ProvideCredentials;
use futures::StreamExt;
use serde_json::json;

use strands::models::bedrock::{BedrockModel, BedrockModelConfig};
use strands::multiagent::{
    BeforeMultiAgentInvocationEvent, BeforeNodeCallEvent, Graph, MultiAgent, MultiAgentInput, MultiAgentInvokeOptions,
    MultiAgentResult, MultiAgentState, MultiAgentStreamEvent, NodeStreamUpdateInner, Status,
};
use strands::storage::LocalFileStorage;
use strands::tools::FunctionTool;
use strands::{
    Agent, AgentStreamEvent, ContentBlock, InterruptParams, InterruptResponse, InterruptSource, InvokeLimits,
    JsonValue, SessionManager, Usage,
};

const HAIKU: &str = "us.anthropic.claude-haiku-4-5-20251001-v1:0";

async fn credentials_available() -> bool {
    let config = aws_config::load_defaults(BehaviorVersion::latest()).await;
    let Some(provider) = config.credentials_provider() else {
        println!("skipping: no AWS credentials provider");
        return false;
    };
    if provider.provide_credentials().await.is_err() {
        println!("skipping: AWS credentials did not resolve");
        return false;
    }
    true
}

macro_rules! require_credentials {
    () => {
        if !credentials_available().await {
            return;
        }
    };
}

fn model() -> BedrockModel {
    BedrockModel::new(BedrockModelConfig {
        model_id: Some(HAIKU.to_owned()),
        max_tokens: Some(512),
        ..BedrockModelConfig::default()
    })
}

fn agent(id: &str, system_prompt: &str) -> Agent {
    Agent::builder()
        .id(id)
        .model(model())
        .system_prompt(system_prompt)
        .printer(false)
        .build()
        .unwrap()
}

fn tool_agent(id: &str, system_prompt: &str, tool: FunctionTool) -> Agent {
    Agent::builder()
        .id(id)
        .model(model())
        .system_prompt(system_prompt)
        .tools([tool])
        .printer(false)
        .build()
        .unwrap()
}

/// `weather_tool`, returning `sunny`.
fn weather_tool() -> FunctionTool {
    FunctionTool::builder("weather_tool", "Returns the current weather.")
        .callback(|_: JsonValue, _| async { Ok(json!("sunny")) })
}

/// `weather_tool`, interrupting for the weather and returning the response.
fn interrupting_weather_tool() -> FunctionTool {
    FunctionTool::builder("weather_tool", "Returns the current weather.").callback(|_: JsonValue, context| async move {
        let weather = context.interrupt(InterruptParams::new("weather_interrupt").with_reason("need weather"))?;
        Ok(weather)
    })
}

fn options() -> MultiAgentInvokeOptions {
    MultiAgentInvokeOptions::default()
}

fn text_of(blocks: &[ContentBlock]) -> String {
    blocks
        .iter()
        .filter_map(ContentBlock::as_text)
        .collect::<Vec<_>>()
        .join(" ")
}

fn node_text(result: &MultiAgentResult, node_id: &str) -> String {
    let node = result.results.iter().rfind(|result| result.node_id == node_id).unwrap();
    text_of(&node.content)
}

fn ids(result: &MultiAgentResult) -> Vec<&str> {
    result.results.iter().map(|result| result.node_id.as_str()).collect()
}

fn completed(result: &MultiAgentResult) -> Vec<&str> {
    result
        .results
        .iter()
        .filter(|result| result.status == Status::Completed)
        .map(|result| result.node_id.as_str())
        .collect()
}

/// Answers every pending interrupt with `respond` until the run stops interrupting.
async fn resume_until_done(
    graph: &Graph,
    mut current: MultiAgentResult,
    respond: impl Fn(&str) -> JsonValue,
) -> MultiAgentResult {
    for _ in 0..5 {
        if current.status != Status::Interrupted {
            break;
        }
        let responses: Vec<InterruptResponse> = current
            .interrupts
            .iter()
            .map(|interrupt| InterruptResponse::new(interrupt.id.clone(), respond(&interrupt.name)))
            .collect();
        current = graph.invoke(responses.into(), options()).await.unwrap();
    }
    current
}

/// Runs `graph` on `input`, collecting the stream's events and result.
async fn stream(graph: &Graph, input: &str) -> (Vec<MultiAgentStreamEvent>, MultiAgentResult) {
    let mut stream = graph.stream(input.into(), options());
    let mut events = Vec::new();
    while let Some(event) = stream.next().await {
        events.push(event.unwrap());
    }
    (events, stream.into_result().unwrap())
}

// --- graph.test.ts ------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_graph_completes_single_node_execution_with_lifecycle_events() {
    require_credentials!();
    let graph = Graph::builder()
        .node(agent("assistant", "Answer in one word only."))
        .build()
        .unwrap();
    let (events, result) = stream(&graph, "What is the capital of France?").await;
    assert_eq!(result.status, Status::Completed);
    assert_eq!(ids(&result), ["assistant"]);
    assert!(
        text_of(&result.content).to_lowercase().contains("paris"),
        "{:?}",
        result.content
    );
    let types: Vec<&str> = events.iter().map(MultiAgentStreamEvent::event_type).collect();
    assert_eq!(types[0], "beforeMultiAgentInvocationEvent");
    for expected in [
        "beforeNodeCallEvent",
        "nodeStreamUpdateEvent",
        "nodeResultEvent",
        "afterNodeCallEvent",
        "afterMultiAgentInvocationEvent",
        "multiAgentResultEvent",
    ] {
        assert!(types.contains(&expected), "{expected} missing from {types:?}");
    }
    println!("events={} duration_ms={}", types.len(), result.duration);
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_graph_executes_linear_graph_with_handoff_events() {
    require_credentials!();
    let graph = Graph::builder()
        .node(agent(
            "researcher",
            "Research the topic and provide key facts in 1-2 sentences.",
        ))
        .node(agent("writer", "Rewrite the input as a single polished sentence."))
        .edge("researcher", "writer")
        .build()
        .unwrap();
    let (events, result) = stream(&graph, "What is the largest ocean?").await;
    assert_eq!(result.status, Status::Completed);
    assert_eq!(ids(&result), ["researcher", "writer"]);
    assert!(text_of(&result.content).to_lowercase().contains("pacific"));
    let handoff = events
        .iter()
        .find_map(|event| match event {
            MultiAgentStreamEvent::MultiAgentHandoff(handoff) => Some(handoff),
            _ => None,
        })
        .unwrap();
    assert_eq!(
        (handoff.source.as_str(), handoff.targets.as_slice()),
        ("researcher", &["writer".to_owned()][..])
    );
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_graph_executes_parallel_fan_out_graph() {
    require_credentials!();
    let graph = Graph::builder()
        .node(agent("router", "Repeat the user input exactly."))
        .node(agent("capitals", "Answer with only the capital of France in one word."))
        .node(agent("oceans", "Answer with only the largest ocean in one word."))
        .edges([("router", "capitals"), ("router", "oceans")])
        .build()
        .unwrap();
    let result = graph.invoke("Go".into(), options()).await.unwrap();
    assert_eq!(result.status, Status::Completed);
    let mut order = ids(&result);
    assert_eq!(order[0], "router");
    order.sort_unstable();
    assert_eq!(order, ["capitals", "oceans", "router"]);
    let text = text_of(&result.content).to_lowercase();
    assert!(text.contains("paris") && text.contains("pacific"), "{text}");
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_graph_executes_nested_graph_through_multi_agent_node() {
    require_credentials!();
    let inner = Graph::builder()
        .id("inner-graph")
        .node(agent("answerer", "Answer in one word only."))
        .build()
        .unwrap();
    let graph = Graph::builder()
        .node(inner)
        .node(agent("summarizer", "Repeat the input exactly as given."))
        .edge("inner-graph", "summarizer")
        .build()
        .unwrap();
    let result = graph
        .invoke("What is the capital of Japan?".into(), options())
        .await
        .unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(ids(&result), ["inner-graph", "summarizer"]);
    assert!(text_of(&result.content).to_lowercase().contains("tokyo"));
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_graph_executes_cycle_with_conditional_edge_that_breaks_after_one_iteration() {
    require_credentials!();
    let visits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = visits.clone();
    let graph = Graph::builder()
        .node(agent("counter", "Reply with the single word \"counted\"."))
        .conditional_edge("counter", "counter", move |_| {
            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1 < 2
        })
        .sources(["counter"])
        .build()
        .unwrap();
    let result = graph.invoke("Go".into(), options()).await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(ids(&result), ["counter", "counter"]);
    assert_eq!(visits.load(std::sync::atomic::Ordering::SeqCst), 2);
}

/// The brief's acceptance case: two parallel Bedrock branches join a third node, a conditional
/// edge opens to an editor and another stays closed, and usage adds up across nodes.
#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_graph_parallel_branches_join_and_a_conditional_edge_routes() {
    require_credentials!();
    let writer_completed = |state: &MultiAgentState| {
        state
            .node("writer")
            .is_some_and(|node| node.status == Status::Completed)
    };
    let graph = Graph::builder()
        .id("research-graph")
        .node(agent(
            "facts",
            "List two short facts about the topic in at most 30 words.",
        ))
        .node(agent(
            "history",
            "Give one sentence of history about the topic in at most 30 words.",
        ))
        .node(agent(
            "writer",
            "Combine the notes you are given into one paragraph of at most 60 words.",
        ))
        .node(agent("editor", "Shorten the paragraph you are given to one sentence."))
        .node(agent("translator", "Translate the text you are given into French."))
        .edge("facts", "writer")
        .edge("history", "writer")
        .conditional_edge("writer", "editor", writer_completed)
        .conditional_edge("writer", "translator", |_| false)
        .max_steps(10)
        .build()
        .unwrap();
    let limits = InvokeLimits {
        turns: Some(10),
        ..InvokeLimits::default()
    };
    let options = MultiAgentInvokeOptions {
        limits: Some(limits),
        ..MultiAgentInvokeOptions::default()
    };
    let mut stream = graph.stream("The Rust programming language".into(), options);
    let mut handoffs = Vec::new();
    let mut text_deltas = 0;
    while let Some(event) = stream.next().await {
        match event.unwrap() {
            MultiAgentStreamEvent::MultiAgentHandoff(handoff) => handoffs.push((handoff.source, handoff.targets)),
            MultiAgentStreamEvent::NodeStreamUpdate(update) => {
                if let NodeStreamUpdateInner::Agent(inner) = &update.inner
                    && let AgentStreamEvent::ModelStreamUpdate(model_update) = inner.as_ref()
                    && model_update.text_delta().is_some()
                {
                    text_deltas += 1;
                }
            }
            _ => {}
        }
    }
    let result = stream.into_result().unwrap();

    assert_eq!(result.status, Status::Completed);
    let order = ids(&result);
    assert_eq!(order.len(), 4, "{order:?}");
    let mut branches = order[..2].to_vec();
    branches.sort_unstable();
    assert_eq!(branches, ["facts", "history"]);
    assert_eq!(order[2..], ["writer", "editor"]);
    assert!(!order.contains(&"translator"));
    assert!(result.results.iter().all(|result| result.status == Status::Completed));
    for id in ["facts", "history", "writer", "editor"] {
        assert!(!node_text(&result, id).trim().is_empty(), "{id} answered nothing");
    }
    assert_eq!(text_of(&result.content), node_text(&result, "editor"));
    assert!(text_deltas > 0);
    assert_eq!(handoffs.len(), 2, "{handoffs:?}");
    assert_eq!(handoffs[0].1, ["writer"]);
    assert_eq!(handoffs[1], ("writer".to_owned(), vec!["editor".to_owned()]));

    let mut summed = Usage::default();
    for usage in result.results.iter().filter_map(|result| result.usage.as_ref()) {
        assert!(usage.input_tokens > 0 && usage.output_tokens > 0);
        summed.accumulate(usage);
    }
    assert_eq!(result.usage, summed);
    let request = result.invocation_context.as_ref().unwrap().usage();
    assert_eq!(request.turns_taken, 4);
    assert_eq!(request.usage.total_tokens, result.usage.total_tokens);
    println!(
        "order={order:?} handoffs={handoffs:?} usage={:?} duration_ms={}",
        result.usage, result.duration
    );
}

// --- interrupt-hook.test.node.ts, interrupt-node.test.node.ts ----------------------------------

fn approval_gate(graph: &Graph) {
    graph.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
        if event.node_id() != "execute" {
            return;
        }
        let response = event.interrupt(InterruptParams::new("execute_approval").with_reason("approve?"));
        if response.is_ok_and(|answer| answer != json!("APPROVE")) {
            event.set_cancel("rejected");
        }
    });
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_graph_hook_gates_a_node_before_it_runs_resume_approves() {
    require_credentials!();
    let graph = Graph::builder()
        .node(tool_agent(
            "execute",
            "Use the tool and briefly answer.",
            weather_tool(),
        ))
        .build()
        .unwrap();
    approval_gate(&graph);
    let result = graph.invoke("What is the weather?".into(), options()).await.unwrap();
    assert_eq!(result.status, Status::Interrupted);
    assert_eq!(result.interrupts[0].source, InterruptSource::MultiagentHook);
    assert_eq!(result.interrupts[0].name, "execute_approval");
    let result = resume_until_done(&graph, result, |_| json!("APPROVE")).await;
    assert_eq!(result.status, Status::Completed);
    println!("answer={:?}", text_of(&result.content));
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_graph_hook_rejection_cancels_the_node() {
    require_credentials!();
    let graph = Graph::builder()
        .node(tool_agent(
            "execute",
            "Use the tool and briefly answer.",
            weather_tool(),
        ))
        .build()
        .unwrap();
    approval_gate(&graph);
    let result = graph.invoke("anything".into(), options()).await.unwrap();
    assert_eq!(result.status, Status::Interrupted);
    let result = resume_until_done(&graph, result, |_| json!("REJECT")).await;
    let execute = result
        .results
        .iter()
        .find(|result| result.node_id == "execute")
        .unwrap();
    assert_eq!(execute.status, Status::Cancelled);
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_graph_tool_inside_a_node_interrupts_resumes() {
    require_credentials!();
    let graph = Graph::builder()
        .node(tool_agent(
            "weather",
            "Use the weather tool to answer the user.",
            interrupting_weather_tool(),
        ))
        .build()
        .unwrap();
    let result = graph.invoke("What is the weather?".into(), options()).await.unwrap();
    assert_eq!(result.status, Status::Interrupted);
    assert_eq!(result.interrupts[0].name, "weather_interrupt");
    assert_eq!(result.interrupts[0].source, InterruptSource::Tool);
    let result = resume_until_done(&graph, result, |_| json!("cloudy")).await;
    assert_eq!(result.status, Status::Completed);
    assert!(text_of(&result.content).to_lowercase().contains("cloudy"));
}

// --- interrupt-session.test.node.ts, session-manager.test.node.ts ------------------------------

fn session_manager(session_id: &str, dir: &std::path::Path) -> SessionManager {
    SessionManager::builder()
        .session_id(session_id)
        .storage(LocalFileStorage::new(dir))
        .build()
        .unwrap()
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_graph_tool_interrupt_persists_and_resumes_with_fresh_orchestrator() {
    require_credentials!();
    let dir = tempfile::tempdir().unwrap();
    let build = || {
        Graph::builder()
            .node(tool_agent(
                "weather",
                "Use the weather tool then answer.",
                interrupting_weather_tool(),
            ))
            .session_manager(session_manager("graph-tool", dir.path()))
            .build()
            .unwrap()
    };
    let input = MultiAgentInput::from(vec![ContentBlock::text("What is the weather?")]);
    let first = build().invoke(input, options()).await.unwrap();
    assert_eq!(first.status, Status::Interrupted);
    assert_eq!(first.interrupts[0].source, InterruptSource::Tool);
    let response = vec![InterruptResponse::new(first.interrupts[0].id.clone(), "cloudy")];
    let result = build().invoke(response.into(), options()).await.unwrap();
    assert_eq!(result.status, Status::Completed);
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_graph_resumes_with_parallel_branches_and_sub_graph_across_session_boundary() {
    require_credentials!();
    let dir = tempfile::tempdir().unwrap();
    let build = || {
        let sub_graph = Graph::builder()
            .id("sub-graph")
            .node(agent("drafter", "You are a drafter. Write a one-sentence draft about the topic."))
            .node(agent(
                "reviewer",
                "You are a reviewer. Improve the draft in one sentence. Mention \"Everest\" if the topic is about mountains.",
            ))
            .edge("drafter", "reviewer")
            .build()
            .unwrap();
        Graph::builder()
            .id("resume-subgraph")
            .node(agent("researcher", "You are a researcher. State the topic of the question in one sentence."))
            .node(agent("analyst", "You are an analyst. Add one key fact about the topic from the researcher."))
            .node(sub_graph)
            .node(agent(
                "reporter",
                "You are a reporter. Combine all inputs into a final two-sentence summary. Mention \"Everest\" if the topic is about mountains.",
            ))
            .edges([
                ("researcher", "analyst"),
                ("researcher", "sub-graph"),
                ("analyst", "reporter"),
                ("sub-graph", "reporter"),
            ])
            .session_manager(session_manager("resume-subgraph-session", dir.path()))
            .build()
            .unwrap()
    };
    let question = "What is the tallest mountain in the world?";

    let first = build();
    first.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
        if event.node_id() == "sub-graph" {
            event.set_cancel("simulated crash");
        }
    });
    let run1 = first.invoke(question.into(), options()).await.unwrap();
    let done = completed(&run1);
    assert!(done.contains(&"researcher") && done.contains(&"analyst"), "{done:?}");
    assert!(!done.contains(&"sub-graph") && !done.contains(&"reporter"), "{done:?}");
    assert!(first.session_manager().is_some());

    let run2 = build().invoke(question.into(), options()).await.unwrap();
    let done = completed(&run2);
    assert!(done.contains(&"sub-graph") && done.contains(&"reporter"), "{done:?}");
    assert_eq!(done.iter().filter(|id| **id == "researcher").count(), 1);
    assert_eq!(done.iter().filter(|id| **id == "analyst").count(), 1);
    for result in run2.results.iter().filter(|result| result.status == Status::Completed) {
        assert!(!result.content.is_empty(), "{} has no content", result.node_id);
    }
    let reporter = node_text(&run2, "reporter").to_lowercase();
    assert!(
        ["everest", "mountain", "tallest"]
            .iter()
            .any(|word| reporter.contains(word)),
        "{reporter}"
    );
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_graph_resumes_with_conditional_edge_handlers_evaluated_correctly() {
    require_credentials!();
    let dir = tempfile::tempdir().unwrap();
    let build = || {
        Graph::builder()
            .id("resume-conditional")
            .node(agent("researcher", "You are a researcher. State one fact about the topic."))
            .node(agent("analyst", "You are an analyst. Add one supporting detail about the topic."))
            .node(agent(
                "writer",
                "You are a writer. Write a polished one-sentence answer. Mention \"Everest\" if the topic is about mountains.",
            ))
            .conditional_edge("researcher", "writer", |state| {
                state.app.get_value("approved") == Some(json!(true))
            })
            .edge("analyst", "writer")
            .session_manager(session_manager("resume-conditional-session", dir.path()))
            .build()
            .unwrap()
    };
    let question = "What is the tallest mountain?";

    let run1 = build().invoke(question.into(), options()).await.unwrap();
    let done = completed(&run1);
    assert!(done.contains(&"researcher") && done.contains(&"analyst"), "{done:?}");
    assert!(!done.contains(&"writer"));

    let second = build();
    second.initialize().await.unwrap();
    second.add_hook(
        |event: &mut BeforeMultiAgentInvocationEvent<'_>| -> strands::Result<()> {
            event.state_mut().app.set("approved", true)
        },
    );
    let run2 = second.invoke(question.into(), options()).await.unwrap();
    let done = completed(&run2);
    assert!(done.contains(&"writer"), "{done:?}");
    assert_eq!(done.iter().filter(|id| **id == "researcher").count(), 1);
    assert_eq!(done.iter().filter(|id| **id == "analyst").count(), 1);
}
