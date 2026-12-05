#![allow(dead_code)]

fn agent(id: &str) -> strands::Result<strands::Agent> {
    strands::Agent::builder().id(id).system_prompt("...").build()
}

mod create_graph {
    // --8<-- [start:create_graph]
    use strands::Agent;
    use strands::multiagent::{Graph, MultiAgent, MultiAgentInvokeOptions};

    async fn run() -> strands::Result<()> {
        // Create specialized agents; each agent's id is its node id
        let researcher = Agent::builder()
            .id("research")
            .system_prompt("You are a research specialist...")
            .build()?;
        let analyst = Agent::builder()
            .id("analysis")
            .system_prompt("You are a data analysis specialist...")
            .build()?;
        let fact_checker = Agent::builder()
            .id("fact_check")
            .system_prompt("You are a fact checking specialist...")
            .build()?;
        let report_writer = Agent::builder()
            .id("report")
            .system_prompt("You are a report writing specialist...")
            .build()?;

        // Build the graph with nodes and edges
        let graph = Graph::builder()
            .nodes([researcher, analyst, fact_checker, report_writer])
            .edges([
                ("research", "analysis"),
                ("research", "fact_check"),
                ("analysis", "report"),
                ("fact_check", "report"),
            ])
            // Optional: specify entry points (auto-detected from nodes with no incoming edges)
            .sources(["research"])
            // Optional: configure execution limits for safety
            .max_steps(20)
            .build()?;

        // Execute the graph on a task
        let result = graph
            .invoke(
                "Research the impact of AI on healthcare and create a comprehensive report".into(),
                MultiAgentInvokeOptions::default(),
            )
            .await?;

        // Access the results
        println!("Status: {}", result.status);
        let order: Vec<&str> = result.results.iter().map(|r| r.node_id.as_str()).collect();
        println!("Execution order: {}", order.join(" -> "));
        Ok(())
    }
    // --8<-- [end:create_graph]
}

fn conditional_edge() -> strands::Result<strands::multiagent::Graph> {
    let researcher = agent("research")?;
    let analyst = agent("analysis")?;

    // --8<-- [start:conditional_edge]
    use strands::ContentBlock;
    use strands::multiagent::{Graph, MultiAgentState};

    let only_if_research_successful = |state: &MultiAgentState| {
        state.node("research").is_some_and(|node| {
            node.content()
                .iter()
                .filter_map(ContentBlock::as_text)
                .any(|text| text.to_lowercase().contains("successful"))
        })
    };

    // Add conditional edge
    let graph = Graph::builder()
        .nodes([researcher, analyst])
        .conditional_edge("research", "analysis", only_if_research_successful)
        .build()?;
    // --8<-- [end:conditional_edge]
    Ok(graph)
}

mod nested {
    // --8<-- [start:nested]
    use strands::Agent;
    use strands::multiagent::{Graph, MultiAgent, MultiAgentInvokeOptions};

    async fn run() -> strands::Result<()> {
        let medical_researcher = Agent::builder()
            .id("medical_researcher")
            .system_prompt("You are a medical research specialist...")
            .build()?;
        let technology_researcher = Agent::builder()
            .id("technology_researcher")
            .system_prompt("You are a technology research specialist...")
            .build()?;
        let economic_researcher = Agent::builder()
            .id("economic_researcher")
            .system_prompt("You are an economic research specialist...")
            .build()?;

        // Create a graph of research agents that run in parallel
        let research_team = Graph::builder()
            .id("research_team")
            .nodes([medical_researcher, technology_researcher, economic_researcher])
            .build()?;

        // Create a single agent node
        let analyst = Agent::builder()
            .id("analysis")
            .system_prompt("Analyze the provided research.")
            .build()?;

        // Create a graph with the nested graph as a node
        let graph = Graph::builder()
            .node(research_team)
            .node(analyst)
            .edge("research_team", "analysis")
            .build()?;

        let result = graph
            .invoke(
                "Research the impact of AI on healthcare and create a comprehensive report".into(),
                MultiAgentInvokeOptions::default(),
            )
            .await?;
        println!("{result:?}");
        Ok(())
    }
    // --8<-- [end:nested]
}

mod custom_node {
    // --8<-- [start:custom_node]
    use async_trait::async_trait;
    use strands::multiagent::{Graph, MultiAgentInput, Node, NodeEvents, NodeInputOptions, NodeResultUpdate};
    use strands::{Agent, ContentBlock, Error};

    struct ValidatorNode;

    #[async_trait]
    impl Node for ValidatorNode {
        fn id(&self) -> &str {
            "validator"
        }

        fn description(&self) -> Option<&str> {
            Some("Validates input data")
        }

        async fn handle(
            &self,
            input: MultiAgentInput,
            _options: NodeInputOptions,
            _events: &NodeEvents,
        ) -> strands::Result<NodeResultUpdate> {
            let input = match input {
                MultiAgentInput::Text(text) => text,
                _ => String::new(),
            };

            if input.trim().is_empty() {
                return Err(Error::other("Empty input"));
            }

            let preview: String = input.chars().take(50).collect();
            Ok(NodeResultUpdate::content(vec![ContentBlock::text(format!(
                "Validated: {preview}..."
            ))]))
        }
    }

    // Pass the custom node directly to the graph
    fn pipeline_graph() -> strands::Result<Graph> {
        let processor = Agent::builder()
            .id("processor")
            .system_prompt("Process the validated data.")
            .build()?;

        Graph::builder()
            .node(ValidatorNode)
            .node(processor)
            .edge("validator", "processor")
            .build()
    }
    // --8<-- [end:custom_node]
}

mod multimodal {
    // --8<-- [start:multimodal]
    use strands::multiagent::{Graph, MultiAgent, MultiAgentInvokeOptions};
    use strands::{Agent, ContentBlock, ImageBlock, ImageFormat, ImageSource};

    async fn run() -> strands::Result<()> {
        // Create agents for image processing workflow
        let image_analyzer = Agent::builder()
            .id("image_analyzer")
            .system_prompt("You are an image analysis expert...")
            .build()?;
        let summarizer = Agent::builder()
            .id("summarizer")
            .system_prompt("You are a summarization expert...")
            .build()?;

        // Build the graph
        let graph = Graph::builder()
            .nodes([image_analyzer, summarizer])
            .edge("image_analyzer", "summarizer")
            .sources(["image_analyzer"])
            .build()?;

        // Create content blocks with text and image
        let image_bytes = std::fs::read("path/to/image.png")?;
        let content_blocks = vec![
            ContentBlock::text("Analyze this image and describe what you see:"),
            ImageBlock::new(ImageFormat::Png, ImageSource::Bytes(image_bytes)).into(),
        ];

        // Execute the graph with multi-modal input
        let result = graph
            .invoke(content_blocks.into(), MultiAgentInvokeOptions::default())
            .await?;
        println!("Status: {}", result.status);
        Ok(())
    }
    // --8<-- [end:multimodal]
}

async fn streaming() -> strands::Result<()> {
    let researcher = strands::Agent::builder()
        .id("research")
        .system_prompt("You are a research specialist...")
        .build()?;
    let analyst = strands::Agent::builder()
        .id("analysis")
        .system_prompt("You are an analysis specialist...")
        .build()?;

    // --8<-- [start:streaming]
    use futures::StreamExt;
    use strands::multiagent::{Graph, MultiAgent, MultiAgentInvokeOptions, MultiAgentStreamEvent};

    let graph = Graph::builder()
        .nodes([researcher, analyst])
        .edge("research", "analysis")
        .sources(["research"])
        .build()?;

    let mut stream = graph.stream(
        "Research and analyze market trends".into(),
        MultiAgentInvokeOptions::default(),
    );
    while let Some(event) = stream.next().await {
        match event? {
            // Track node execution
            MultiAgentStreamEvent::BeforeNodeCall(event) => {
                println!("\nNode {} starting", event.node_id);
            }
            // Monitor node completion
            MultiAgentStreamEvent::NodeResult(event) => {
                println!("\nNode {} completed in {}ms", event.node_id, event.result.duration);
            }
            // Track handoffs between nodes
            MultiAgentStreamEvent::MultiAgentHandoff(event) => {
                println!("\nHandoff: {} -> {}", event.source, event.targets.join(", "));
            }
            // Get final result
            MultiAgentStreamEvent::MultiAgentResult(event) => {
                println!("\nGraph completed: {}", event.result.status);
            }
            _ => {}
        }
    }
    // --8<-- [end:streaming]
    Ok(())
}

async fn results() -> strands::Result<()> {
    let researcher = strands::Agent::builder()
        .id("research")
        .system_prompt("You are a research specialist...")
        .build()?;
    let analyst = strands::Agent::builder()
        .id("analysis")
        .system_prompt("You are an analysis specialist...")
        .build()?;

    // --8<-- [start:results]
    use strands::ContentBlock;
    use strands::multiagent::{Graph, MultiAgent, MultiAgentInvokeOptions};

    let graph = Graph::builder()
        .nodes([researcher, analyst])
        .edge("research", "analysis")
        .build()?;

    let result = graph
        .invoke("Research and analyze...".into(), MultiAgentInvokeOptions::default())
        .await?;

    // Check execution status
    println!("Status: {}", result.status);

    // See which nodes were executed
    for node_result in &result.results {
        println!("Node: {}, Status: {}", node_result.node_id, node_result.status);
    }

    // Get performance metrics
    println!("Duration: {} ms", result.duration);
    println!("Token usage: {:?}", result.usage);

    // Get the final output
    let output = result.content.iter().find_map(ContentBlock::as_text);
    println!("Output: {}", output.unwrap_or_default());
    // --8<-- [end:results]
    Ok(())
}

fn topology_sequential() -> strands::Result<strands::multiagent::Graph> {
    let researcher = agent("research")?;
    let analyst = agent("analysis")?;
    let reviewer = agent("review")?;
    let report_writer = agent("report")?;

    // --8<-- [start:topology_sequential]
    use strands::multiagent::Graph;

    let graph = Graph::builder()
        .nodes([researcher, analyst, reviewer, report_writer])
        .edges([("research", "analysis"), ("analysis", "review"), ("review", "report")])
        .build()?;
    // --8<-- [end:topology_sequential]
    Ok(graph)
}

fn topology_parallel() -> strands::Result<strands::multiagent::Graph> {
    let coordinator = agent("coordinator")?;
    let worker1 = agent("worker1")?;
    let worker2 = agent("worker2")?;
    let worker3 = agent("worker3")?;
    let aggregator = agent("aggregator")?;

    // --8<-- [start:topology_parallel]
    use strands::multiagent::Graph;

    let graph = Graph::builder()
        .nodes([coordinator, worker1, worker2, worker3, aggregator])
        .edges([
            ("coordinator", "worker1"),
            ("coordinator", "worker2"),
            ("coordinator", "worker3"),
            ("worker1", "aggregator"),
            ("worker2", "aggregator"),
            ("worker3", "aggregator"),
        ])
        .build()?;
    // --8<-- [end:topology_parallel]
    Ok(graph)
}

fn topology_branching() -> strands::Result<strands::multiagent::Graph> {
    let classifier = agent("classifier")?;
    let tech_specialist = agent("tech_specialist")?;
    let business_specialist = agent("business_specialist")?;
    let tech_report = agent("tech_report")?;
    let business_report = agent("business_report")?;

    // --8<-- [start:topology_branching]
    use strands::ContentBlock;
    use strands::multiagent::{Graph, MultiAgentState};

    // True when the node's latest output mentions `word`
    fn output_mentions(state: &MultiAgentState, node_id: &str, word: &str) -> bool {
        state.node(node_id).is_some_and(|node| {
            node.content()
                .iter()
                .filter_map(ContentBlock::as_text)
                .any(|text| text.to_lowercase().contains(word))
        })
    }

    let graph = Graph::builder()
        .nodes([
            classifier,
            tech_specialist,
            business_specialist,
            tech_report,
            business_report,
        ])
        .conditional_edge("classifier", "tech_specialist", |state| {
            output_mentions(state, "classifier", "technical")
        })
        .conditional_edge("classifier", "business_specialist", |state| {
            output_mentions(state, "classifier", "business")
        })
        .edge("tech_specialist", "tech_report")
        .edge("business_specialist", "business_report")
        .build()?;
    // --8<-- [end:topology_branching]
    Ok(graph)
}

fn topology_feedback() -> strands::Result<strands::multiagent::Graph> {
    let draft_writer = agent("draft_writer")?;
    let reviewer = agent("reviewer")?;
    let publisher = agent("publisher")?;

    // --8<-- [start:topology_feedback]
    use strands::ContentBlock;
    use strands::multiagent::{Graph, MultiAgentState};

    // True when the node's latest output mentions `word`
    fn output_mentions(state: &MultiAgentState, node_id: &str, word: &str) -> bool {
        state.node(node_id).is_some_and(|node| {
            node.content()
                .iter()
                .filter_map(ContentBlock::as_text)
                .any(|text| text.to_lowercase().contains(word))
        })
    }

    let graph = Graph::builder()
        .nodes([draft_writer, reviewer, publisher])
        .edge("draft_writer", "reviewer")
        .conditional_edge("reviewer", "draft_writer", |state| {
            output_mentions(state, "reviewer", "revision needed")
        })
        .conditional_edge("reviewer", "publisher", |state| {
            output_mentions(state, "reviewer", "approved")
        })
        // The loop gives draft_writer an incoming edge, so set the source explicitly
        .sources(["draft_writer"])
        // Set execution limits to prevent infinite loops
        .max_steps(10)
        .build()?;
    // --8<-- [end:topology_feedback]
    Ok(graph)
}
