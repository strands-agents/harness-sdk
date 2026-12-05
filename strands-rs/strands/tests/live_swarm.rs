//! Live Amazon Bedrock tests of the Swarm pattern, porting
//! `strands-ts/test/integ/multiagent/swarm.test.ts` and the Swarm cases of the integ interrupt and
//! session-manager tests. Ignored by default; they call Bedrock with the default AWS credential
//! chain and skip when no credentials resolve:
//!
//! ```text
//! cargo test -p strands --features bedrock --test live_swarm -- --ignored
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
    BeforeNodeCallEvent, MultiAgent, MultiAgentInvokeOptions, MultiAgentResult, MultiAgentStreamEvent, Status, Swarm,
};
use strands::storage::LocalFileStorage;
use strands::tools::FunctionTool;
use strands::{
    Agent, ContentBlock, InterruptParams, InterruptResponse, InterruptSource, InvokeLimits, JsonValue, SessionManager,
    Usage,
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

fn agent(id: &str, description: &str, system_prompt: &str) -> Agent {
    agent_with_tools(id, description, system_prompt, Vec::new())
}

fn agent_with_tools(id: &str, description: &str, system_prompt: &str, tools: Vec<FunctionTool>) -> Agent {
    let model = BedrockModel::new(BedrockModelConfig {
        model_id: Some(HAIKU.to_owned()),
        max_tokens: Some(1024),
        ..BedrockModelConfig::default()
    });
    Agent::builder()
        .id(id)
        .description(description)
        .model(model)
        .system_prompt(system_prompt)
        .tools(tools)
        .printer(false)
        .build()
        .unwrap()
}

fn researcher_writer() -> [Agent; 2] {
    [
        agent(
            "researcher",
            "Researches a topic then hands off to the writer.",
            "You are a researcher. Look up the answer, then always hand off to the writer agent. Never produce a final response yourself.",
        ),
        agent(
            "writer",
            "Writes a final one-sentence answer.",
            "Write the final answer in one sentence. Do not hand off to another agent.",
        ),
    ]
}

fn options() -> MultiAgentInvokeOptions {
    MultiAgentInvokeOptions::default()
}

fn text_of(result: &MultiAgentResult) -> String {
    result
        .content
        .iter()
        .filter_map(ContentBlock::as_text)
        .collect::<Vec<_>>()
        .join(" ")
}

fn ids(result: &MultiAgentResult) -> Vec<&str> {
    result.results.iter().map(|result| result.node_id.as_str()).collect()
}

async fn stream(swarm: &Swarm, input: &str) -> (Vec<MultiAgentStreamEvent>, MultiAgentResult) {
    let mut stream = swarm.stream(input.into(), options());
    let mut events = Vec::new();
    while let Some(event) = stream.next().await {
        events.push(event.unwrap());
    }
    (events, stream.into_result().unwrap())
}

/// Answers every pending interrupt with `answer` until the run stops interrupting.
async fn resume_until_done(swarm: &Swarm, mut current: MultiAgentResult, answer: &str) -> MultiAgentResult {
    for _ in 0..5 {
        if current.status != Status::Interrupted {
            break;
        }
        let responses: Vec<InterruptResponse> = current
            .interrupts
            .iter()
            .map(|interrupt| InterruptResponse::new(interrupt.id.clone(), answer))
            .collect();
        current = swarm.invoke(responses.into(), options()).await.unwrap();
    }
    current
}

// --- swarm.test.ts ------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_swarm_completes_single_agent_execution_with_lifecycle_events() {
    require_credentials!();
    let swarm = Swarm::builder()
        .node(agent(
            "assistant",
            "Answers questions briefly.",
            "Answer in one word only.",
        ))
        .start("assistant")
        .build()
        .unwrap();
    let (events, result) = stream(&swarm, "What is the capital of France?").await;
    assert_eq!(result.status, Status::Completed);
    assert_eq!(ids(&result), ["assistant"]);
    assert!(result.duration > 0);
    assert!(
        text_of(&result).to_lowercase().contains("paris"),
        "{}",
        text_of(&result)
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
    println!("answer={:?} duration_ms={}", text_of(&result), result.duration);
}

/// The brief's acceptance case: a real handoff between two Bedrock agents, with the handoff
/// event, the final answer from the second agent and usage summed over both.
#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_swarm_hands_off_between_agents_with_handoff_event() {
    require_credentials!();
    let swarm = Swarm::builder()
        .nodes(researcher_writer())
        .start("researcher")
        .max_steps(4)
        .build()
        .unwrap();
    let (events, result) = stream(&swarm, "What is the largest ocean?").await;
    assert_eq!(result.status, Status::Completed);
    assert!(result.results.len() >= 2);
    assert_eq!(result.results[0].node_id, "researcher");
    assert!(result.duration > 0);
    assert!(
        text_of(&result).to_lowercase().contains("pacific"),
        "{}",
        text_of(&result)
    );
    let handoff = events
        .iter()
        .find_map(|event| match event {
            MultiAgentStreamEvent::MultiAgentHandoff(handoff) => Some(handoff),
            _ => None,
        })
        .unwrap();
    assert_eq!(handoff.source, "researcher");
    assert_eq!(handoff.targets, ["writer"]);
    let decision = result.results[0].structured_output.as_ref().unwrap();
    assert_eq!(decision["agentId"], json!("writer"));
    let mut summed = Usage::default();
    for usage in result.results.iter().filter_map(|result| result.usage.as_ref()) {
        assert!(usage.input_tokens > 0 && usage.output_tokens > 0);
        summed.accumulate(usage);
    }
    assert_eq!(result.usage, summed);
    println!(
        "order={:?} handoff={:?} answer={:?} usage={:?} duration_ms={}",
        ids(&result),
        decision,
        text_of(&result),
        result.usage,
        result.duration
    );
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_swarm_stops_on_the_request_limits_it_starts() {
    require_credentials!();
    let swarm = Swarm::builder()
        .nodes(researcher_writer())
        .start("researcher")
        .max_steps(4)
        .build()
        .unwrap();
    let options = MultiAgentInvokeOptions {
        limits: Some(InvokeLimits {
            turns: Some(1),
            ..InvokeLimits::default()
        }),
        ..MultiAgentInvokeOptions::default()
    };
    let result = swarm
        .invoke("What is the largest ocean?".into(), options)
        .await
        .unwrap();
    assert_eq!(result.status, Status::Failed);
    let failed = result.results.last().unwrap();
    assert_eq!(failed.status, Status::Failed);
    assert!(
        failed
            .error
            .as_ref()
            .unwrap()
            .to_string()
            .contains("a limit on this call was reached"),
        "{:?}",
        failed.error
    );
}

// --- interrupt-hook.test.node.ts, interrupt-node.test.node.ts ----------------------------------

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_swarm_hook_gates_the_start_node_resume_approves() {
    require_credentials!();
    let swarm = Swarm::builder()
        .node(agent(
            "assistant",
            "Answers questions briefly.",
            "Answer in one word only.",
        ))
        .start("assistant")
        .build()
        .unwrap();
    swarm.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
        let _ = event.interrupt(InterruptParams::new("approval").with_reason("approve?"));
    });
    let result = swarm
        .invoke("What is the capital of France?".into(), options())
        .await
        .unwrap();
    assert_eq!(result.status, Status::Interrupted);
    assert_eq!(result.interrupts[0].source, InterruptSource::MultiagentHook);
    let result = resume_until_done(&swarm, result, "APPROVE").await;
    assert_eq!(result.status, Status::Completed);
    assert!(text_of(&result).to_lowercase().contains("paris"));
}

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_swarm_tool_inside_the_start_agent_interrupts_resumes() {
    require_credentials!();
    let tool = FunctionTool::builder("weather_tool", "Returns the current weather.").callback(
        |_: JsonValue, context| async move {
            Ok(context.interrupt(InterruptParams::new("weather_interrupt").with_reason("need weather"))?)
        },
    );
    let swarm = Swarm::builder()
        .node(agent_with_tools(
            "weather",
            "Fetches weather data.",
            "Use the weather tool, then produce a final response with no handoff.",
            vec![tool],
        ))
        .start("weather")
        .build()
        .unwrap();
    let result = swarm.invoke("What is the weather?".into(), options()).await.unwrap();
    assert_eq!(result.status, Status::Interrupted);
    assert_eq!(result.interrupts[0].source, InterruptSource::Tool);
    let result = resume_until_done(&swarm, result, "cloudy").await;
    assert_eq!(result.status, Status::Completed);
    println!("answer={:?}", text_of(&result));
}

// --- session-manager.test.node.ts ---------------------------------------------------------------

#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_swarm_resumes_from_the_pending_handoff_target_after_max_steps_stops_the_swarm() {
    require_credentials!();
    let dir = tempfile::tempdir().unwrap();
    let session = || {
        SessionManager::builder()
            .session_id("resume-swarm-session")
            .storage(LocalFileStorage::new(dir.path()))
            .build()
            .unwrap()
    };
    let question = "What is the tallest mountain?";
    let first = Swarm::builder()
        .id("resume-swarm")
        .nodes(researcher_writer())
        .start("researcher")
        .max_steps(1)
        .plugin(session())
        .build()
        .unwrap();
    let error = first.invoke(question.into(), options()).await.unwrap_err();
    assert_eq!(error.to_string(), "max_steps=<1> | swarm reached step limit");

    let second = Swarm::builder()
        .id("resume-swarm")
        .nodes(researcher_writer())
        .start("researcher")
        .plugin(session())
        .build()
        .unwrap();
    let result = second.invoke(question.into(), options()).await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(ids(&result), ["researcher", "writer"]);
    assert!(
        text_of(&result).to_lowercase().contains("everest"),
        "{}",
        text_of(&result)
    );
}

// --- prototype `integration_multiagent_bedrock.rs` ------------------------------------------------

/// Ports the prototype's `bedrock_graph_containing_swarm`: a Graph whose first node is a Swarm
/// that really hands off from the researcher to the writer, then a critic node that reads the
/// swarm's answer.
#[tokio::test]
#[ignore = "calls Amazon Bedrock"]
async fn live_swarm_runs_inside_a_graph() {
    use strands::multiagent::{Graph, NodeStreamUpdateInner};

    require_credentials!();
    let research_team = Swarm::builder()
        .id("research_team")
        .nodes(researcher_writer())
        .start("researcher")
        .max_steps(4)
        .build()
        .unwrap();
    let critic = agent(
        "critic",
        "Critiques a paragraph.",
        "You are a critic. Given a paragraph, reply with one line that starts with 'CRITIQUE:'.",
    );
    let graph = Graph::builder()
        .id("outer_graph")
        .node(research_team)
        .node(critic)
        .edge("research_team", "critic")
        .build()
        .unwrap();

    let mut stream = graph.stream(
        "Why is async/await well suited to networked services?".into(),
        options(),
    );
    let mut inner_handoffs = Vec::new();
    while let Some(event) = stream.next().await {
        if let MultiAgentStreamEvent::NodeStreamUpdate(update) = event.unwrap()
            && update.node_id == "research_team"
            && let NodeStreamUpdateInner::MultiAgent(inner) = &update.inner
            && let MultiAgentStreamEvent::MultiAgentHandoff(handoff) = inner.as_ref()
        {
            inner_handoffs.push((handoff.source.clone(), handoff.targets.clone()));
        }
    }
    let result = stream.into_result().unwrap();

    assert_eq!(result.status, Status::Completed);
    assert_eq!(ids(&result), ["research_team", "critic"]);
    assert_eq!(inner_handoffs, [("researcher".to_owned(), vec!["writer".to_owned()])]);
    let team_text: String = result.results[0]
        .content
        .iter()
        .filter_map(ContentBlock::as_text)
        .collect();
    assert!(team_text.len() > 30, "swarm answer too short: {team_text:?}");
    let critique = text_of(&result);
    assert!(critique.to_uppercase().contains("CRITIQUE"), "{critique}");
    println!("handoffs={inner_handoffs:?} swarm_answer={team_text:?} critique={critique:?}");
}
