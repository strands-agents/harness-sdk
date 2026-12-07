//! Ports `strands-ts/src/multiagent/__tests__/graph.test.ts`.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::StreamExt;
use serde_json::json;

use super::*;
use crate::agent::{Agent, AgentPrinter};
use crate::multiagent::test_support::{agent_with, collect, event_types, make_agent, node_ids};
use crate::multiagent::{AgentNode, AgentNodeOptions, NodeResultUpdate};
use crate::storage::InMemoryStorage;
use crate::testing::{MockModel, MockTurn};
use crate::types::{ReasoningBlock, ToolUseBlock};

fn graph(builder: GraphBuilder) -> Graph {
    builder.build().unwrap()
}

fn options() -> MultiAgentInvokeOptions {
    MultiAgentInvokeOptions::default()
}

async fn invoke(graph: &Graph, input: &str) -> Result<MultiAgentResult> {
    graph.invoke(input.into(), options()).await
}

fn texts(result: &MultiAgentResult) -> Vec<String> {
    result
        .content
        .iter()
        .filter_map(|block| block.as_text().map(str::to_owned))
        .collect()
}

/// The text blocks of the last user message `model` received.
fn last_input(model: &MockModel) -> Vec<String> {
    let requests = model.requests();
    let request = requests.last().expect("the model was called");
    let message = request.messages.last().expect("a message");
    message
        .content
        .iter()
        .map(|block| block.as_text().unwrap_or("<non-text>").to_owned())
        .collect()
}

fn build_error(builder: GraphBuilder) -> String {
    builder.build().unwrap_err().to_string()
}

// --- constructor --------------------------------------------------------------------------------

#[test]
fn defaults_id_to_graph() {
    let graph = graph(Graph::builder().node(make_agent("a", "reply")));
    assert_eq!(graph.id(), "graph");
}

#[test]
fn accepts_a_custom_id() {
    let graph = graph(Graph::builder().id("my-graph").node(make_agent("a", "reply")));
    assert_eq!(graph.id(), "my-graph");
}

#[test]
fn accepts_agent_node_options() {
    let node = AgentNode::with_options(make_agent("a", "reply"), AgentNodeOptions::default()).unwrap();
    let graph = graph(Graph::builder().node(node));
    assert_eq!(graph.node("a").unwrap().node_type(), "agentNode");
}

#[test]
fn accepts_multi_agent_node_options() {
    let inner = graph(Graph::builder().id("inner").node(make_agent("x", "reply")));
    let graph = graph(Graph::builder().node(MultiAgentNode::new(inner).with_description("nested")));
    let node = graph.node("inner").unwrap();
    assert_eq!(node.node_type(), "multiAgentNode");
    assert_eq!(node.description(), Some("nested"));
}

#[test]
fn accepts_pre_built_node_instances() {
    let node = Arc::new(AgentNode::new(make_agent("a", "reply")));
    let graph = graph(Graph::builder().node(node.clone()));
    let stored = graph.node("a").unwrap();
    assert!(std::ptr::addr_eq(Arc::as_ptr(stored), Arc::as_ptr(&node)));
}

#[test]
fn accepts_edge_options() {
    let graph = graph(
        Graph::builder()
            .nodes([make_agent("a", "reply"), make_agent("b", "reply")])
            .edges([Edge::new("a", "b")]),
    );
    assert_eq!(graph.edges().len(), 1);
    assert_eq!((graph.edges()[0].source(), graph.edges()[0].target()), ("a", "b"));
}

#[test]
fn throws_on_duplicate_node_ids() {
    let error = build_error(Graph::builder().nodes([make_agent("a", "reply"), make_agent("a", "reply")]));
    assert_eq!(error, "node_id=<a> | duplicate node id");
}

#[test]
fn throws_on_edge_referencing_unknown_source_node() {
    let error = build_error(Graph::builder().node(make_agent("a", "reply")).edge("missing", "a"));
    assert_eq!(error, "source=<missing> | edge references unknown source node");
}

#[test]
fn throws_on_edge_referencing_unknown_target_node() {
    let error = build_error(Graph::builder().node(make_agent("a", "reply")).edge("a", "missing"));
    assert_eq!(error, "target=<missing> | edge references unknown target node");
}

#[test]
fn throws_when_graph_has_no_source_nodes() {
    let error = build_error(
        Graph::builder()
            .nodes([make_agent("a", "reply"), make_agent("b", "reply")])
            .edges([("a", "b"), ("b", "a")]),
    );
    assert_eq!(error, "graph has no source nodes");
}

#[test]
fn throws_on_unreachable_nodes() {
    let error = build_error(
        Graph::builder()
            .nodes(["a", "b", "island1", "island2"].map(|id| make_agent(id, "reply")))
            .edges([("a", "b"), ("island1", "island2"), ("island2", "island1")]),
    );
    assert_eq!(error, "node_id=<island1> | unreachable from any source node");
}

#[test]
fn throws_when_explicit_source_references_unknown_node() {
    let error = build_error(Graph::builder().node(make_agent("a", "reply")).sources(["missing"]));
    assert_eq!(error, "source=<missing> | source references unknown node");
}

#[test]
fn throws_when_max_steps_lt_1() {
    let error = build_error(Graph::builder().node(make_agent("a", "reply")).max_steps(0));
    assert_eq!(error, "max_steps=<0> | must be at least 1");
}

#[test]
fn throws_when_max_concurrency_lt_1() {
    let error = build_error(Graph::builder().node(make_agent("a", "reply")).max_concurrency(0));
    assert_eq!(error, "max_concurrency=<0> | must be at least 1");
}

#[test]
fn defaults_max_concurrency_max_steps_timeout_and_node_timeout_to_infinity() {
    let graph = graph(Graph::builder().node(make_agent("a", "reply")));
    assert_eq!(*graph.config(), GraphConfig::default());
    assert_eq!(graph.config().max_concurrency, None);
    assert_eq!(graph.config().max_steps, None);
    assert_eq!(graph.config().timeout, None);
    assert_eq!(graph.config().node_timeout, None);
}

#[test]
fn throws_when_timeout_lt_1() {
    let error = build_error(Graph::builder().node(make_agent("a", "reply")).timeout(Duration::ZERO));
    assert_eq!(error, "timeout=<0> | must be at least 1");
}

#[test]
fn throws_when_node_timeout_lt_1() {
    let error = build_error(
        Graph::builder()
            .node(make_agent("a", "reply"))
            .node_timeout(Duration::ZERO),
    );
    assert_eq!(error, "node_timeout=<0> | must be at least 1");
}

// --- invoke -------------------------------------------------------------------------------------

fn abc() -> [Agent; 3] {
    [
        make_agent("a", "a-reply"),
        make_agent("b", "b-reply"),
        make_agent("c", "c-reply"),
    ]
}

#[tokio::test]
async fn executes_linear_graph_a_to_b_to_c_in_order() {
    let graph = graph(Graph::builder().nodes(abc()).edges([("a", "b"), ("b", "c")]));
    let result = invoke(&graph, "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(texts(&result), ["c-reply"]);
    assert_eq!(node_ids(&result), ["a", "b", "c"]);
}

#[tokio::test]
async fn executes_parallel_graph_a_to_b_a_to_c_with_b_and_c_after_a() {
    let graph = graph(Graph::builder().nodes(abc()).edges([("a", "b"), ("a", "c")]));
    let result = invoke(&graph, "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    let mut content = texts(&result);
    content.sort();
    assert_eq!(content, ["b-reply", "c-reply"]);
    assert_eq!(node_ids(&result)[0], "a");
    let mut ids = node_ids(&result);
    ids.sort_unstable();
    assert_eq!(ids, ["a", "b", "c"]);
}

#[tokio::test]
async fn waits_for_all_dependencies_before_executing_join_node_a_to_c_b_to_c() {
    let graph = graph(
        Graph::builder()
            .nodes(abc())
            .edges([("a", "c"), ("b", "c")])
            .max_concurrency(1),
    );
    let result = invoke(&graph, "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(texts(&result), ["c-reply"]);
    assert_eq!(node_ids(&result), ["a", "b", "c"]);
}

#[tokio::test]
async fn executes_nested_graph_through_multi_agent_node() {
    let inner = graph(Graph::builder().id("inner").node(make_agent("x", "inner-reply")));
    let graph = graph(
        Graph::builder()
            .node(make_agent("a", "a-reply"))
            .node(inner)
            .edge("a", "inner"),
    );
    let result = invoke(&graph, "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(texts(&result), ["inner-reply"]);
    assert_eq!(node_ids(&result), ["a", "inner"]);
}

#[tokio::test]
async fn uses_explicit_sources_instead_of_auto_detection() {
    let graph = graph(
        Graph::builder()
            .nodes([make_agent("a", "reply"), make_agent("b", "reply")])
            .edge("a", "b")
            .conditional_edge("b", "a", |_| false)
            .sources(["a"]),
    );
    let result = invoke(&graph, "go").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(node_ids(&result), ["a", "b"]);
}

#[tokio::test]
async fn evaluates_conditional_edges() {
    let graph = graph(
        Graph::builder()
            .nodes(abc())
            .conditional_edge("a", "b", |_| true)
            .conditional_edge("a", "c", |_| false),
    );
    let result = invoke(&graph, "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(node_ids(&result), ["a", "b"]);
}

#[tokio::test]
async fn evaluates_conditional_edges_on_join_node_a_to_c_false_b_to_c() {
    let graph = graph(
        Graph::builder()
            .nodes(abc())
            .conditional_edge("a", "c", |_| false)
            .edge("b", "c"),
    );
    let result = invoke(&graph, "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    let mut ids = node_ids(&result);
    ids.sort_unstable();
    assert_eq!(ids, ["a", "b"]);
}

#[tokio::test]
async fn evaluates_conditional_edges_on_join_node_a_to_c_true_b_to_c_true() {
    let graph = graph(
        Graph::builder()
            .nodes(abc())
            .conditional_edge("a", "c", |_| true)
            .conditional_edge("b", "c", |_| true),
    );
    let result = invoke(&graph, "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    let mut ids = node_ids(&result);
    ids.sort_unstable();
    assert_eq!(ids, ["a", "b", "c"]);
}

#[tokio::test]
async fn passes_task_plus_dependency_content_to_downstream_nodes() {
    let model_b = MockModel::new().with_turn("reply");
    let graph = graph(
        Graph::builder()
            .node(make_agent("a", "from-a"))
            .node(agent_with("b", model_b.clone()))
            .edge("a", "b"),
    );
    invoke(&graph, "task-input").await.unwrap();
    assert_eq!(last_input(&model_b), ["task-input", "[node: a]", "from-a"]);
}

#[tokio::test]
async fn does_not_pass_dependency_reasoning_blocks_to_downstream_nodes() {
    let model_a = MockModel::new().with_turn(MockTurn::content([
        ContentBlock::Reasoning(ReasoningBlock::new().with_text("private reasoning")),
        ContentBlock::text("from-a"),
    ]));
    let model_b = MockModel::new().with_turn("reply");
    let graph = graph(
        Graph::builder()
            .node(agent_with("a", model_a))
            .node(agent_with("b", model_b.clone()))
            .edge("a", "b"),
    );
    invoke(&graph, "task-input").await.unwrap();
    assert_eq!(last_input(&model_b), ["task-input", "[node: a]", "from-a"]);
}

#[derive(serde::Deserialize, schemars::JsonSchema)]
#[allow(dead_code, reason = "only the schema is used")]
struct Category {
    category: String,
}

fn classifier(id: &str, turns: Vec<MockTurn>) -> Agent {
    Agent::builder()
        .id(id)
        .model(MockModel::from_turns(turns))
        .structured_output_schema::<Category>()
        .printer(false)
        .build()
        .unwrap()
}

fn structured_call(tool_use_id: &str, category: &str) -> ContentBlock {
    ContentBlock::ToolUse(ToolUseBlock::new(
        STRUCTURED_OUTPUT_TOOL_NAME,
        tool_use_id,
        json!({"category": category}),
    ))
}

#[tokio::test]
async fn forwards_a_dependency_structured_output_as_a_json_text_block_not_a_tool_use_block() {
    let specialist = MockModel::new().with_turn("reply");
    let graph = graph(
        Graph::builder()
            .node(classifier(
                "classifier",
                vec![MockTurn::content([structured_call("t1", "billing")])],
            ))
            .node(agent_with("billing", specialist.clone()))
            .edge("classifier", "billing"),
    );
    invoke(&graph, "I was double charged").await.unwrap();
    assert_eq!(
        last_input(&specialist),
        [
            "I was double charged",
            "[node: classifier]",
            r#"{"category":"billing"}"#
        ]
    );
}

#[tokio::test]
async fn strips_a_parallel_regular_tool_use_emitted_alongside_the_structured_output_tool() {
    let specialist = MockModel::new().with_turn("reply");
    let turn = MockTurn::content([
        ContentBlock::ToolUse(ToolUseBlock::new("search", "s1", json!({}))),
        structured_call("t1", "billing"),
    ]);
    let classifier = Agent::builder()
        .id("classifier")
        .model(MockModel::from_turns([turn]))
        .tools([crate::test_support::MockTool::new("search")])
        .structured_output_schema::<Category>()
        .printer(false)
        .build()
        .unwrap();
    let graph = graph(
        Graph::builder()
            .node(classifier)
            .node(agent_with("billing", specialist.clone()))
            .edge("classifier", "billing"),
    );
    invoke(&graph, "I was double charged").await.unwrap();
    assert_eq!(
        last_input(&specialist),
        [
            "I was double charged",
            "[node: classifier]",
            r#"{"category":"billing"}"#
        ]
    );
}

#[tokio::test]
async fn does_not_duplicate_the_structured_output_when_the_forced_retry_returned_it_as_text() {
    let specialist = MockModel::new().with_turn("reply");
    let graph = graph(
        Graph::builder()
            .node(classifier(
                "classifier",
                vec![
                    MockTurn::text("thinking out loud"),
                    MockTurn::text(r#"{"category":"billing"}"#),
                ],
            ))
            .node(agent_with("billing", specialist.clone()))
            .edge("classifier", "billing"),
    );
    invoke(&graph, "I was double charged").await.unwrap();
    assert_eq!(
        last_input(&specialist),
        [
            "I was double charged",
            "[node: classifier]",
            r#"{"category":"billing"}"#
        ]
    );
}

#[tokio::test]
async fn emits_the_structured_output_only_once_when_the_turn_contains_multiple_structured_output_calls() {
    let specialist = MockModel::new().with_turn("reply");
    let turn = MockTurn::content([structured_call("t1", "billing"), structured_call("t2", "other")]);
    let graph = graph(
        Graph::builder()
            .node(classifier("classifier", vec![turn]))
            .node(agent_with("billing", specialist.clone()))
            .edge("classifier", "billing"),
    );
    invoke(&graph, "I was double charged").await.unwrap();
    assert_eq!(
        last_input(&specialist),
        [
            "I was double charged",
            "[node: classifier]",
            r#"{"category":"billing"}"#
        ]
    );
}

#[tokio::test]
async fn forwards_a_nested_multi_agent_node_terminus_structured_output_through_the_outer_graph() {
    let inner = graph(Graph::builder().id("inner").node(classifier(
        "classifier",
        vec![MockTurn::content([structured_call("t1", "billing")])],
    )));
    let specialist = MockModel::new().with_turn("reply");
    let graph = graph(
        Graph::builder()
            .node(inner)
            .node(agent_with("billing", specialist.clone()))
            .edge("inner", "billing"),
    );
    invoke(&graph, "I was double charged").await.unwrap();
    assert_eq!(
        last_input(&specialist),
        ["I was double charged", "[node: inner]", r#"{"category":"billing"}"#]
    );
}

#[tokio::test]
async fn forwards_every_terminus_structured_output_from_a_nested_graph_with_multiple_termini() {
    let inner = graph(
        Graph::builder()
            .id("inner")
            .node(classifier(
                "c1",
                vec![MockTurn::content([structured_call("t1", "billing")])],
            ))
            .node(classifier(
                "c2",
                vec![MockTurn::content([structured_call("t2", "urgent")])],
            )),
    );
    let specialist = MockModel::new().with_turn("reply");
    let graph = graph(
        Graph::builder()
            .node(inner)
            .node(agent_with("billing", specialist.clone()))
            .edge("inner", "billing"),
    );
    invoke(&graph, "I was double charged").await.unwrap();
    assert_eq!(
        last_input(&specialist),
        [
            "I was double charged",
            "[node: inner]",
            r#"{"category":"billing"}"#,
            r#"{"category":"urgent"}"#
        ]
    );
}

#[tokio::test]
async fn converts_content_block_data_input_to_content_blocks_for_downstream_nodes() {
    let model_b = MockModel::new().with_turn("reply");
    let graph = graph(
        Graph::builder()
            .node(make_agent("a", "from-a"))
            .node(agent_with("b", model_b.clone()))
            .edge("a", "b"),
    );
    let input = vec![ContentBlock::from_data(json!({"text": "data-input"})).unwrap()];
    graph.invoke(input.into(), options()).await.unwrap();
    assert_eq!(last_input(&model_b), ["data-input", "[node: a]", "from-a"]);
}

#[tokio::test]
async fn returns_failed_result_when_agent_throws() {
    let model = MockModel::new().with_turn(MockTurn::error(|| Error::other("agent exploded")));
    let graph = graph(
        Graph::builder()
            .node(agent_with("a", model))
            .node(make_agent("b", "b-reply"))
            .edge("a", "b"),
    );
    let result = invoke(&graph, "go").await.unwrap();
    assert_eq!(result.status, Status::Failed);
    assert_eq!(node_ids(&result), ["a"]);
    assert_eq!(result.results[0].status, Status::Failed);
    assert_eq!(result.results[0].error.as_ref().unwrap().to_string(), "agent exploded");
}

#[tokio::test]
async fn throws_when_max_steps_is_exceeded() {
    let graph = graph(
        Graph::builder()
            .nodes(abc())
            .edges([("a", "b"), ("b", "c")])
            .max_steps(2),
    );
    let error = invoke(&graph, "go").await.unwrap_err();
    assert_eq!(error.to_string(), "steps=<2> | max steps reached");
}

fn slow_agent(id: &str, delay: Duration) -> Agent {
    agent_with(id, MockModel::new().with_turn(MockTurn::text("done").with_delay(delay)))
}

#[tokio::test(start_paused = true)]
async fn throws_when_a_node_exceeds_node_timeout() {
    let graph = graph(
        Graph::builder()
            .node(slow_agent("slow", Duration::from_millis(100)))
            .node_timeout(Duration::from_millis(20)),
    );
    let error = invoke(&graph, "go").await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "node_timeout=<20>, node_id=<slow>, graph_id=<graph> | node exceeded wall-clock budget"
    );
}

#[tokio::test(start_paused = true)]
async fn applies_per_node_timeout_over_node_timeout() {
    let node = AgentNode::with_options(
        slow_agent("slow", Duration::from_millis(100)),
        AgentNodeOptions {
            timeout: NodeTimeout::After(Duration::from_millis(15)),
            ..AgentNodeOptions::default()
        },
    )
    .unwrap();
    let graph = graph(Graph::builder().node(node).node_timeout(Duration::from_secs(10)));
    let error = invoke(&graph, "go").await.unwrap_err();
    assert!(
        error.to_string().starts_with("node_timeout=<15>, node_id=<slow>"),
        "{error}"
    );
}

#[tokio::test(start_paused = true)]
async fn does_not_throw_when_node_timeout_is_infinity() {
    let graph = graph(Graph::builder().node(slow_agent("a", Duration::from_millis(20))));
    let result = invoke(&graph, "go").await.unwrap();
    assert_eq!(result.results.len(), 1);
    assert_eq!(result.results[0].status, Status::Completed);
}

#[tokio::test(start_paused = true)]
async fn per_node_timeout_of_infinity_disables_a_finite_node_timeout() {
    let node = AgentNode::with_options(
        slow_agent("slow", Duration::from_millis(30)),
        AgentNodeOptions {
            timeout: NodeTimeout::Unlimited,
            ..AgentNodeOptions::default()
        },
    )
    .unwrap();
    let graph = graph(Graph::builder().node(node).node_timeout(Duration::from_millis(10)));
    let result = invoke(&graph, "go").await.unwrap();
    assert_eq!(result.results.len(), 1);
    assert_eq!(result.results[0].status, Status::Completed);
}

#[tokio::test(start_paused = true)]
async fn throws_when_timeout_is_exceeded() {
    let graph = graph(
        Graph::builder()
            .node(slow_agent("a", Duration::from_millis(30)))
            .node(slow_agent("b", Duration::from_millis(30)))
            .edge("a", "b")
            .timeout(Duration::from_millis(20)),
    );
    let error = invoke(&graph, "go").await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "timeout=<20>, graph_id=<graph> | graph exceeded wall-clock budget"
    );
}

#[tokio::test]
async fn calls_initialize_only_once_across_invocations() {
    let count = Arc::new(AtomicUsize::new(0));
    let graph = graph(Graph::builder().node(agent_with("a", MockModel::from_turns(["one", "two"]))));
    let counter = count.clone();
    graph.add_hook(move |_: &mut MultiAgentInitializedEvent<'_>| {
        counter.fetch_add(1, Ordering::SeqCst);
    });
    invoke(&graph, "first").await.unwrap();
    invoke(&graph, "second").await.unwrap();
    assert_eq!(count.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn respects_max_concurrency_limit() {
    let graph = graph(
        Graph::builder()
            .nodes(abc())
            .edges([("a", "b"), ("a", "c")])
            .max_concurrency(1),
    );
    let concurrent = Arc::new(AtomicUsize::new(0));
    let max_concurrent = Arc::new(AtomicUsize::new(0));
    let (current, max) = (concurrent.clone(), max_concurrent.clone());
    graph.add_hook(move |_: &mut BeforeNodeCallEvent<'_>| {
        let now = current.fetch_add(1, Ordering::SeqCst) + 1;
        max.fetch_max(now, Ordering::SeqCst);
    });
    let current = concurrent.clone();
    graph.add_hook(move |_: &mut AfterNodeCallEvent<'_>| {
        current.fetch_sub(1, Ordering::SeqCst);
    });
    let result = invoke(&graph, "go").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(max_concurrent.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn preserves_agent_messages_and_state_after_execution() {
    let node = Arc::new(AgentNode::new(make_agent("a", "reply")));
    let (messages_before, state_before) = {
        let agent = node.agent().await;
        (agent.messages().to_vec(), agent.app_state().get_all())
    };
    let graph = graph(Graph::builder().node(node.clone()));
    invoke(&graph, "hello").await.unwrap();
    let agent = node.agent().await;
    assert_eq!(agent.messages(), messages_before);
    assert_eq!(agent.app_state().get_all(), state_before);
}

/// Counts how often it runs and answers with its id.
struct Counting {
    id: String,
    runs: Arc<AtomicUsize>,
}

#[async_trait::async_trait]
impl Node for Counting {
    fn id(&self) -> &str {
        &self.id
    }

    async fn handle(&self, _: MultiAgentInput, _: NodeInputOptions, _: &NodeEvents) -> Result<NodeResultUpdate> {
        self.runs.fetch_add(1, Ordering::SeqCst);
        Ok(NodeResultUpdate::content(vec![ContentBlock::text(self.id.clone())]))
    }
}

#[tokio::test]
async fn executes_join_node_exactly_once_when_all_parents_complete_concurrently() {
    let runs = Arc::new(AtomicUsize::new(0));
    let graph = graph(
        Graph::builder()
            .nodes([make_agent("a", "a-reply"), make_agent("b", "b-reply")])
            .node(Counting {
                id: "c".to_owned(),
                runs: runs.clone(),
            })
            .edges([("a", "c"), ("b", "c")]),
    );
    let result = invoke(&graph, "go").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(runs.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn re_executes_node_in_a_cycle_when_conditional_edge_allows_re_entry() {
    let visits = Arc::new(AtomicUsize::new(0));
    let counter = visits.clone();
    let graph = graph(
        Graph::builder()
            .node(agent_with("a", MockModel::from_turns(["a-reply", "a-reply"])))
            .conditional_edge("a", "a", move |_| counter.fetch_add(1, Ordering::SeqCst) + 1 < 2)
            .sources(["a"]),
    );
    let result = invoke(&graph, "go").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(node_ids(&result), ["a", "a"]);
    assert_eq!(visits.load(Ordering::SeqCst), 2);
}

// --- stream -------------------------------------------------------------------------------------

#[tokio::test]
async fn yields_lifecycle_events_in_correct_order_for_single_node() {
    let graph = graph(Graph::builder().node(make_agent("a", "a-reply")));
    let (events, result) = collect(&graph, "go", options()).await;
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
async fn yields_handoff_events_on_transitions_between_nodes() {
    let graph = graph(
        Graph::builder()
            .nodes([make_agent("a", "a-reply"), make_agent("b", "b-reply")])
            .edge("a", "b"),
    );
    let (events, _) = collect(&graph, "go", options()).await;
    let handoffs: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            MultiAgentStreamEvent::MultiAgentHandoff(handoff) => Some(handoff),
            _ => None,
        })
        .collect();
    assert_eq!(handoffs.len(), 1);
    assert_eq!(
        serde_json::to_value(handoffs[0]).unwrap(),
        json!({"type": "multiAgentHandoffEvent", "source": "a", "targets": ["b"]})
    );
}

fn cancel_message(events: &[MultiAgentStreamEvent]) -> Option<(String, String)> {
    events.iter().find_map(|event| match event {
        MultiAgentStreamEvent::NodeCancel(cancel) => Some((cancel.node_id.clone(), cancel.message.clone())),
        _ => None,
    })
}

#[tokio::test]
async fn returns_cancelled_result_when_cancel_is_true() {
    let graph = graph(Graph::builder().node(make_agent("a", "reply")));
    graph.add_hook(|event: &mut BeforeNodeCallEvent<'_>| event.set_cancel(true));
    let (events, result) = collect(&graph, "go", options()).await;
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
    let graph = graph(Graph::builder().node(make_agent("a", "reply")));
    graph.add_hook(|event: &mut BeforeNodeCallEvent<'_>| event.set_cancel("node not ready"));
    let (events, result) = collect(&graph, "go", options()).await;
    assert_eq!(result.unwrap().status, Status::Cancelled);
    assert_eq!(
        cancel_message(&events),
        Some(("a".to_owned(), "node not ready".to_owned()))
    );
}

/// Records whether it was asked to buffer its output.
struct RecordsBuffering {
    id: &'static str,
    seen: Arc<Mutex<Vec<bool>>>,
}

#[async_trait::async_trait]
impl Node for RecordsBuffering {
    fn id(&self) -> &str {
        self.id
    }

    async fn handle(&self, _: MultiAgentInput, options: NodeInputOptions, _: &NodeEvents) -> Result<NodeResultUpdate> {
        self.seen.lock().unwrap().push(options.buffer_output);
        Ok(NodeResultUpdate::default())
    }
}

#[tokio::test]
async fn does_not_buffer_agent_printer_output_for_sequential_graphs() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let graph = graph(
        Graph::builder()
            .node(RecordsBuffering {
                id: "a",
                seen: seen.clone(),
            })
            .node(RecordsBuffering {
                id: "b",
                seen: seen.clone(),
            })
            .edge("a", "b"),
    );
    invoke(&graph, "go").await.unwrap();
    assert_eq!(*seen.lock().unwrap(), [false, false]);
}

#[tokio::test]
async fn buffers_agent_printer_output_when_topology_allows_parallel_execution() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let graph = graph(
        Graph::builder()
            .node(RecordsBuffering {
                id: "a",
                seen: seen.clone(),
            })
            .node(RecordsBuffering {
                id: "b",
                seen: seen.clone(),
            }),
    );
    invoke(&graph, "go").await.unwrap();
    assert_eq!(*seen.lock().unwrap(), [true, true]);
}

fn printing_agent(id: &str, parts: &[&str], writes: &Arc<Mutex<Vec<String>>>) -> Agent {
    let blocks: Vec<ContentBlock> = parts.iter().map(|part| ContentBlock::text(*part)).collect();
    let mut agent = agent_with(id, MockModel::new().with_turn(MockTurn::content(blocks)));
    let writes = writes.clone();
    let prefix = format!("{id}:");
    agent.printer = Some(AgentPrinter::new(Box::new(move |text| {
        writes.lock().unwrap().push(format!("{prefix}{text}"));
    })));
    agent
}

#[tokio::test]
async fn does_not_interleave_output_from_parallel_nodes_on_a_shared_writer() {
    let writes = Arc::new(Mutex::new(Vec::new()));
    let graph = graph(
        Graph::builder()
            .node(make_agent("a", "a-reply"))
            .node(printing_agent("b", &["b-1 ", "b-2 ", "b-3"], &writes))
            .node(printing_agent("c", &["c-1 ", "c-2 ", "c-3"], &writes))
            .edges([("a", "b"), ("a", "c")]),
    );
    invoke(&graph, "go").await.unwrap();
    let writes = writes.lock().unwrap();
    for prefix in ["b:", "c:"] {
        let indices: Vec<usize> = writes
            .iter()
            .enumerate()
            .filter(|(_, write)| write.starts_with(prefix))
            .map(|(index, _)| index)
            .collect();
        assert!(!indices.is_empty());
        assert!(indices.windows(2).all(|pair| pair[1] == pair[0] + 1), "{writes:?}");
    }
}

#[tokio::test]
async fn cleans_up_running_nodes_when_consumer_breaks_mid_stream() {
    let graph = graph(
        Graph::builder()
            .node(agent_with("a", MockModel::from_turns(["a-reply", "a-reply"])))
            .node(agent_with("b", MockModel::from_turns(["b-reply", "b-reply"])))
            .edge("a", "b"),
    );
    {
        let mut stream = graph.stream("go".into(), options());
        assert!(stream.next().await.is_some());
    }
    let result = invoke(&graph, "again").await.unwrap();
    assert_eq!(result.status, Status::Completed);
}

// --- resume with session manager ----------------------------------------------------------------

fn session_manager(storage: &Arc<InMemoryStorage>) -> SessionManager {
    SessionManager::builder()
        .session_id("test-session")
        .storage(storage.clone())
        .build()
        .unwrap()
}

#[test]
fn throws_when_session_manager_appears_in_both_constructor_arg_and_plugins() {
    let storage = Arc::new(InMemoryStorage::new());
    let manager = session_manager(&storage);
    let error = build_error(
        Graph::builder()
            .node(make_agent("a", "reply"))
            .session_manager(manager.clone())
            .plugin(manager),
    );
    assert_eq!(
        error,
        "sessionManager was provided as both a constructor argument and in the plugins array"
    );
}

#[tokio::test]
async fn resumes_from_the_next_ready_node_after_a_linear_graph_stops() {
    let storage = Arc::new(InMemoryStorage::new());
    let first = graph(
        Graph::builder()
            .id("my-graph")
            .nodes(abc())
            .edges([("a", "b"), ("b", "c")])
            .max_steps(1)
            .session_manager(session_manager(&storage)),
    );
    let error = invoke(&first, "start").await.unwrap_err();
    assert_eq!(error.to_string(), "steps=<1> | max steps reached");

    let second = graph(
        Graph::builder()
            .id("my-graph")
            .nodes(abc())
            .edges([("a", "b"), ("b", "c")])
            .session_manager(session_manager(&storage)),
    );
    let result = invoke(&second, "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    let completed: Vec<&str> = result
        .results
        .iter()
        .filter(|result| result.status == Status::Completed)
        .map(|result| result.node_id.as_str())
        .collect();
    assert_eq!(completed, ["a", "b", "c"]);
}

#[tokio::test]
async fn resumes_parallel_branches_independently() {
    let storage = Arc::new(InMemoryStorage::new());
    let first = graph(
        Graph::builder()
            .id("my-graph")
            .nodes(abc())
            .edges([("a", "b"), ("a", "c")])
            .plugin(session_manager(&storage))
            .max_concurrency(1),
    );
    first.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
        if event.node_id() == "c" {
            event.set_cancel("simulated stop");
        }
    });
    invoke(&first, "start").await.unwrap();

    let second = graph(
        Graph::builder()
            .id("my-graph")
            .nodes(abc())
            .edges([("a", "b"), ("a", "c")])
            .plugin(session_manager(&storage)),
    );
    let result = invoke(&second, "start").await.unwrap();
    let completed: Vec<&str> = result
        .results
        .iter()
        .filter(|result| result.status == Status::Completed)
        .map(|result| result.node_id.as_str())
        .collect();
    for id in ["a", "b", "c"] {
        assert!(completed.contains(&id), "{completed:?}");
    }
    assert_eq!(completed.iter().filter(|id| **id == "a").count(), 1);
    assert_eq!(completed.iter().filter(|id| **id == "b").count(), 1);
}

#[tokio::test]
async fn starts_fresh_when_all_nodes_completed_in_the_previous_run() {
    let storage = Arc::new(InMemoryStorage::new());
    let build = || {
        graph(
            Graph::builder()
                .id("my-graph")
                .nodes([make_agent("a", "a-reply"), make_agent("b", "b-reply")])
                .edge("a", "b")
                .plugin(session_manager(&storage)),
        )
    };
    assert_eq!(invoke(&build(), "start").await.unwrap().status, Status::Completed);
    let result = invoke(&build(), "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    let a_count = result
        .results
        .iter()
        .filter(|result| result.node_id == "a" && result.status == Status::Completed)
        .count();
    assert_eq!(a_count, 2);
}

#[tokio::test]
async fn respects_conditional_edges_on_resume() {
    let storage = Arc::new(InMemoryStorage::new());
    let build = || {
        graph(
            Graph::builder()
                .id("my-graph")
                .nodes(abc())
                .conditional_edge("a", "b", |_| true)
                .conditional_edge("a", "c", |_| false)
                .plugin(session_manager(&storage)),
        )
    };
    let first = invoke(&build(), "start").await.unwrap();
    assert_eq!(node_ids(&first), ["a", "b"]);
    let second = invoke(&build(), "start").await.unwrap();
    assert!(
        !second
            .results
            .iter()
            .any(|result| result.node_id == "c" && result.status == Status::Completed)
    );
}

// --- prototype scenarios (strands-agents-rust `tests/multiagent_graph_unit.rs`) ----------------

/// Sleeps, then answers `<id>-done`, recording how many nodes of its kind run at once.
struct SleepyNode {
    id: &'static str,
    running: Arc<AtomicUsize>,
    peak: Arc<AtomicUsize>,
}

#[async_trait::async_trait]
impl crate::multiagent::Node for SleepyNode {
    fn id(&self) -> &str {
        self.id
    }

    async fn handle(
        &self,
        _input: MultiAgentInput,
        _options: crate::multiagent::NodeInputOptions,
        _events: &crate::multiagent::NodeEvents,
    ) -> Result<NodeResultUpdate> {
        let now = self.running.fetch_add(1, Ordering::SeqCst) + 1;
        self.peak.fetch_max(now, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(50)).await;
        self.running.fetch_sub(1, Ordering::SeqCst);
        Ok(NodeResultUpdate::content(vec![ContentBlock::text(format!(
            "{}-done",
            self.id
        ))]))
    }
}

#[tokio::test(start_paused = true)]
async fn runs_the_branches_of_a_fork_join_concurrently_and_joins_both_outputs() {
    let (running, peak) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let sleepy = |id| SleepyNode {
        id,
        running: running.clone(),
        peak: peak.clone(),
    };
    let model = MockModel::new().with_turn("d-reply");
    let graph = graph(
        Graph::builder()
            .node(make_agent("a", "a-reply"))
            .node(sleepy("b"))
            .node(sleepy("c"))
            .node(agent_with("d", model.clone()))
            .edges([("a", "b"), ("a", "c"), ("b", "d"), ("c", "d")]),
    );
    let result = invoke(&graph, "go").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(peak.load(Ordering::SeqCst), 2, "b and c did not overlap");
    let input = last_input(&model);
    assert!(input.iter().any(|text| text.contains("b-done")), "{input:?}");
    assert!(input.iter().any(|text| text.contains("c-done")), "{input:?}");
}

#[tokio::test]
async fn fires_invocation_hooks_once_and_node_hooks_once_per_node() {
    let graph = graph(
        Graph::builder()
            .nodes([make_agent("a", "a-reply"), make_agent("b", "b-reply")])
            .edge("a", "b"),
    );
    let counts: Arc<Mutex<Vec<&'static str>>> = Arc::default();
    let seen = counts.clone();
    graph.add_hook(move |_: &mut BeforeMultiAgentInvocationEvent<'_>| seen.lock().unwrap().push("beforeInvocation"));
    let seen = counts.clone();
    graph.add_hook(move |_: &mut AfterMultiAgentInvocationEvent<'_>| seen.lock().unwrap().push("afterInvocation"));
    let seen = counts.clone();
    graph.add_hook(move |_: &mut BeforeNodeCallEvent<'_>| seen.lock().unwrap().push("beforeNode"));
    let seen = counts.clone();
    graph.add_hook(move |_: &mut AfterNodeCallEvent<'_>| seen.lock().unwrap().push("afterNode"));
    assert_eq!(invoke(&graph, "go").await.unwrap().status, Status::Completed);
    assert_eq!(
        *counts.lock().unwrap(),
        [
            "beforeInvocation",
            "beforeNode",
            "afterNode",
            "beforeNode",
            "afterNode",
            "afterInvocation"
        ]
    );
}

#[tokio::test]
async fn a_hook_cancels_a_downstream_node_after_its_dependency_completed() {
    let graph = graph(
        Graph::builder()
            .nodes([make_agent("a", "a-reply"), make_agent("b", "b-reply")])
            .edge("a", "b"),
    );
    graph.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
        if event.node_id() == "b" {
            event.set_cancel("hook veto");
        }
    });
    let (events, result) = collect(&graph, "go", options()).await;
    let result = result.unwrap();
    let statuses: Vec<(&str, Status)> = result
        .results
        .iter()
        .map(|result| (result.node_id.as_str(), result.status))
        .collect();
    assert_eq!(statuses, [("a", Status::Completed), ("b", Status::Cancelled)]);
    assert_eq!(result.status, Status::Cancelled);
    assert_eq!(cancel_message(&events), Some(("b".to_owned(), "hook veto".to_owned())));
}

#[tokio::test]
async fn skips_a_false_conditional_branch_while_its_unconditional_sibling_runs() {
    let graph = graph(
        Graph::builder()
            .nodes(abc())
            .conditional_edge("a", "b", |state| {
                state
                    .node("a")
                    .is_some_and(|node| node.content().iter().any(|block| block.as_text() == Some("skipme")))
            })
            .edge("a", "c"),
    );
    let result = invoke(&graph, "go").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    assert_eq!(node_ids(&result), ["a", "c"]);
}

#[tokio::test]
async fn stops_a_cycle_at_max_steps() {
    let graph = graph(
        Graph::builder()
            .node(agent_with("a", MockModel::from_turns(["a1", "a2", "a3"])))
            .node(agent_with("b", MockModel::from_turns(["b1", "b2", "b3"])))
            .edge("a", "b")
            .conditional_edge("b", "a", |_| true)
            .sources(["a"])
            .max_steps(4),
    );
    let error = invoke(&graph, "go").await.unwrap_err();
    assert_eq!(error.to_string(), "steps=<4> | max steps reached");
}

#[tokio::test]
async fn saves_the_session_snapshot_when_a_streamed_run_completes() {
    let storage = Arc::new(InMemoryStorage::new());
    let manager = session_manager(&storage);
    let graph = graph(
        Graph::builder()
            .id("my-graph")
            .nodes([make_agent("a", "a-reply"), make_agent("b", "b-reply")])
            .edge("a", "b")
            .session_manager(manager.clone()),
    );
    let mut stream = graph.stream("hello".into(), options());
    while let Some(event) = stream.next().await {
        event.unwrap();
    }
    drop(stream);
    let mut state = MultiAgentState::new(["a", "b"]);
    assert!(
        manager
            .restore_multi_agent_snapshot(&graph, Some(&mut state), None)
            .await
            .unwrap()
    );
    for id in ["a", "b"] {
        assert_eq!(state.node(id).unwrap().status, Status::Completed, "{id}");
    }
}

#[tokio::test]
async fn dropping_a_stream_early_keeps_the_last_saved_snapshot_and_a_later_run_resumes_from_it() {
    let storage = Arc::new(InMemoryStorage::new());
    let build = || {
        graph(
            Graph::builder()
                .id("my-graph")
                .nodes([make_agent("a", "a-reply"), make_agent("b", "b-reply")])
                .edge("a", "b")
                .session_manager(session_manager(&storage)),
        )
    };
    let first = build();
    {
        let mut stream = first.stream("start".into(), options());
        while let Some(event) = stream.next().await {
            if let MultiAgentStreamEvent::AfterNodeCall(data) = event.unwrap()
                && data.node_id == "a"
            {
                break;
            }
        }
    }

    let manager = session_manager(&storage);
    let mut state = MultiAgentState::new(["a", "b"]);
    assert!(
        manager
            .restore_multi_agent_snapshot(&first, Some(&mut state), None)
            .await
            .unwrap()
    );
    assert_eq!(state.node("a").unwrap().status, Status::Completed);
    assert_ne!(state.node("b").unwrap().status, Status::Completed);

    // `a`'s model has no second turn, so re-running it would fail the node.
    let result = invoke(&build(), "start").await.unwrap();
    assert_eq!(result.status, Status::Completed);
    let completed: Vec<&str> = result
        .results
        .iter()
        .filter(|result| result.status == Status::Completed)
        .map(|result| result.node_id.as_str())
        .collect();
    assert_eq!(completed, ["a", "b"]);
}

// --- options and hook registration, as on `Agent` ------------------------------------------------

#[test]
fn builds_a_graph_config_through_its_builder() {
    let config = GraphConfig::builder()
        .max_concurrency(2)
        .max_steps(10)
        .timeout(Duration::from_secs(60))
        .node_timeout(Duration::from_secs(5))
        .build();
    assert_eq!(
        config,
        GraphConfig {
            max_concurrency: Some(2),
            max_steps: Some(10),
            timeout: Some(Duration::from_secs(60)),
            node_timeout: Some(Duration::from_secs(5)),
        }
    );
    assert_eq!(GraphConfig::builder().build(), GraphConfig::default());
    let graph = graph(Graph::builder().node(make_agent("a", "reply")).config(config));
    assert_eq!(graph.config(), &config);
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
    let graph = graph(
        Graph::builder()
            .node(agent_with("a", MockModel::from_turns(["a1", "a2"])))
            .node(agent_with("b", MockModel::from_turns(["b1", "b2"])))
            .edge("a", "b"),
    );
    let count = Arc::new(AtomicUsize::new(0));
    let cleanup = graph.add_hook_impl::<BeforeNodeCallEvent<'_>>(CountNodes(count.clone()));
    invoke(&graph, "go").await.unwrap();
    assert_eq!(count.load(Ordering::SeqCst), 2);
    cleanup.remove();
    invoke(&graph, "again").await.unwrap();
    assert_eq!(count.load(Ordering::SeqCst), 2);
}
