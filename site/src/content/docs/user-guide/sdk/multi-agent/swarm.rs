#![allow(dead_code)]

mod swarm_team {
    // --8<-- [start:swarm_team]
    use strands::Agent;
    use strands::multiagent::{MultiAgent, MultiAgentInvokeOptions, Swarm};

    async fn run() -> strands::Result<()> {
        let researcher = Agent::builder()
            .id("researcher")
            .description("Researches topics and gathers information.")
            .system_prompt("You are a research specialist...")
            .build()?;
        let architect = Agent::builder()
            .id("architect")
            .description("Designs system architecture based on research.")
            .system_prompt("You are a system architecture specialist...")
            .build()?;
        let coder = Agent::builder()
            .id("coder")
            .description("Implements code based on architecture designs.")
            .system_prompt("You are a coding specialist...")
            .build()?;
        let reviewer = Agent::builder()
            .id("reviewer")
            .description("Reviews code and provides the final result.")
            .system_prompt("You are a code review specialist...")
            .build()?;

        let swarm = Swarm::builder()
            .nodes([researcher, architect, coder, reviewer])
            .start("researcher")
            .max_steps(10)
            .build()?;

        // Execute the swarm on a task
        let result = swarm
            .invoke(
                "Design and implement a simple REST API for a todo app".into(),
                MultiAgentInvokeOptions::default(),
            )
            .await?;

        // Access the final result
        println!("Status: {}", result.status);
        let history: Vec<&str> = result.results.iter().map(|r| r.node_id.as_str()).collect();
        println!("Node history: {}", history.join(" -> "));
        Ok(())
    }
    // --8<-- [end:swarm_team]
}

mod multimodal {
    // --8<-- [start:multimodal]
    use strands::multiagent::{MultiAgent, MultiAgentInvokeOptions, Swarm};
    use strands::{Agent, ContentBlock, ImageBlock, ImageFormat, ImageSource};

    async fn run() -> strands::Result<()> {
        // Create agents for image processing workflow
        let image_analyzer = Agent::builder()
            .id("image_analyzer")
            .description("Analyzes images and extracts key details.")
            .system_prompt("You are an image analysis expert...")
            .build()?;
        let report_writer = Agent::builder()
            .id("report_writer")
            .description("Writes reports based on analysis.")
            .system_prompt("You are a report writing expert...")
            .build()?;

        // Create the swarm
        let swarm = Swarm::builder().nodes([image_analyzer, report_writer]).build()?;

        // Create content blocks with text and image
        let image_bytes = std::fs::read("path/to/image.png")?;
        let content_blocks = vec![
            ContentBlock::text("Analyze this image and create a report about what you see:"),
            ImageBlock::new(ImageFormat::Png, ImageSource::Bytes(image_bytes)).into(),
        ];

        // Execute the swarm with multi-modal input
        let result = swarm
            .invoke(content_blocks.into(), MultiAgentInvokeOptions::default())
            .await?;
        println!("Status: {}", result.status);
        Ok(())
    }
    // --8<-- [end:multimodal]
}

async fn streaming() -> strands::Result<()> {
    let coordinator = strands::Agent::builder()
        .id("coordinator")
        .description("Coordinates tasks.")
        .system_prompt("You coordinate tasks...")
        .build()?;
    let specialist = strands::Agent::builder()
        .id("specialist")
        .description("Handles specialized work.")
        .system_prompt("You handle specialized work...")
        .build()?;

    // --8<-- [start:streaming]
    use futures::StreamExt;
    use strands::multiagent::{MultiAgent, MultiAgentInvokeOptions, MultiAgentStreamEvent, Swarm};

    let swarm = Swarm::builder().nodes([coordinator, specialist]).max_steps(4).build()?;

    let mut stream = swarm.stream(
        "Design and implement a REST API".into(),
        MultiAgentInvokeOptions::default(),
    );
    while let Some(event) = stream.next().await {
        match event? {
            // Track handoffs between agents
            MultiAgentStreamEvent::MultiAgentHandoff(event) => {
                println!("\nHandoff: {} -> {}", event.source, event.targets.join(", "));
            }
            // Monitor individual node results
            MultiAgentStreamEvent::NodeResult(event) => {
                println!("\nNode {}: {}", event.result.node_id, event.result.status);
            }
            // Get final result
            MultiAgentStreamEvent::MultiAgentResult(event) => {
                println!("\nSwarm completed: {}", event.result.status);
            }
            _ => {}
        }
    }
    // --8<-- [end:streaming]
    Ok(())
}

async fn results() -> strands::Result<()> {
    let researcher = strands::Agent::builder()
        .id("researcher")
        .description("Researches a topic.")
        .system_prompt("You are a research specialist...")
        .build()?;
    let writer = strands::Agent::builder()
        .id("writer")
        .description("Writes a polished answer.")
        .system_prompt("You are a writing specialist...")
        .build()?;

    // --8<-- [start:results]
    use strands::ContentBlock;
    use strands::multiagent::{MultiAgent, MultiAgentInvokeOptions, Swarm};

    let swarm = Swarm::builder().nodes([researcher, writer]).max_steps(4).build()?;

    let result = swarm
        .invoke(
            "Design a system architecture for...".into(),
            MultiAgentInvokeOptions::default(),
        )
        .await?;

    // Check execution status
    println!("Status: {}", result.status);

    // See which agents were involved
    for node_result in &result.results {
        println!("Agent: {}", node_result.node_id);
    }

    // Get performance metrics
    println!("Duration: {} ms", result.duration);

    // Get the final output
    let output = result.content.iter().find_map(ContentBlock::as_text);
    println!("Output: {}", output.unwrap_or_default());
    // --8<-- [end:results]
    Ok(())
}
