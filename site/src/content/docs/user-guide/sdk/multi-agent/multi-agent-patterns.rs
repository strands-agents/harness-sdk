#![allow(dead_code)]

async fn agents_as_tools_hub() -> strands::Result<()> {
    // --8<-- [start:agents_as_tools_hub]
    let weather = strands::Agent::builder()
        .name("weather_agent")
        .description("Answers questions about the weather.")
        .system_prompt("You are a weather specialist.")
        .printer(false)
        .build()?;

    let mut orchestrator = strands::Agent::builder()
        .system_prompt(
            "Route weather questions to weather_agent; \
             answer the rest yourself.",
        )
        .tools([weather])
        .build()?;

    orchestrator
        .invoke("What should I pack for Seattle this weekend?")
        .await?;
    orchestrator.shutdown().await
    // --8<-- [end:agents_as_tools_hub]
}

mod supervisor {
    // --8<-- [start:supervisor]
    use std::io::{self, Write};
    use std::time::Duration;

    use serde_json::json;
    use strands::multiagent::{
        BeforeNodeCallEvent, Graph, MultiAgent, MultiAgentInvokeOptions, NodeCancelEvent, Status,
    };
    use strands::{Agent, InterruptParams, InterruptResponse};

    async fn run() -> strands::Result<()> {
        let specialist = |id: &str, prompt: &str| Agent::builder().id(id).system_prompt(prompt).printer(false).build();
        let researcher = specialist("research", "You gather sources.")?;
        let analyst = specialist("analysis", "You analyze the research.")?;
        let reviewer = specialist("review", "You approve or reject the analysis.")?;

        let graph = Graph::builder()
            .nodes([researcher, analyst, reviewer])
            .edges([("research", "analysis"), ("analysis", "review")])
            // 1. Per-node and overall deadlines; exceeding either makes invoke() fail.
            .node_timeout(Duration::from_secs(60)) // each node must finish within 60s
            .timeout(Duration::from_secs(300)) // the whole graph within 5 minutes
            .build()?;

        let gated_node = "review";

        // 2. The cancellation reason is recorded on NodeCancelEvent.
        graph.add_hook(|event: &mut NodeCancelEvent<'_>| {
            println!("[cancelled] {}: {}", event.node_id(), event.message());
        });

        graph.add_hook(move |event: &mut BeforeNodeCallEvent<'_>| {
            // 4. Record every handoff: the hook fires before each node runs.
            println!("[handoff] -> {}", event.node_id());

            // 3. Approval gate: pause before the one high-impact node.
            if event.node_id() != gated_node {
                return;
            }

            let node = event.node_id().to_owned();
            let params = InterruptParams::new("myapp-approval").with_reason(json!({ "node": node }));
            // Err means the interrupt is pending: the run pauses until a human answers.
            if let Ok(approval) = event.interrupt(params) {
                let approved = approval
                    .as_str()
                    .is_some_and(|answer| answer.trim().eq_ignore_ascii_case("y"));
                if !approved {
                    // 2. Cancel the node before it runs, with a recorded reason.
                    event.set_cancel(format!("Human denied the {node} step"));
                }
            }
        });

        // Interrupt/resume loop: the graph pauses at the approval gate and resumes
        // only after the human answers.
        let mut result = graph
            .invoke(
                "Research, analyze, and review the Q4 incident".into(),
                MultiAgentInvokeOptions::default(),
            )
            .await?;
        while result.status == Status::Interrupted {
            let mut responses = Vec::new();
            for interrupt in &result.interrupts {
                if interrupt.name != "myapp-approval" {
                    continue;
                }
                let node = interrupt
                    .reason
                    .as_ref()
                    .and_then(|reason| reason["node"].as_str())
                    .unwrap_or_default();
                print!("Approve the {node} step? (y/N): ");
                io::stdout().flush()?;
                let mut answer = String::new();
                io::stdin().read_line(&mut answer)?;
                responses.push(InterruptResponse::new(interrupt.id.clone(), answer.trim()));
            }
            result = graph
                .invoke(responses.into(), MultiAgentInvokeOptions::default())
                .await?;
        }

        // Completed when approved; Cancelled when the human denied the review step.
        println!("Status: {}", result.status);
        Ok(())
    }
    // --8<-- [end:supervisor]
}

mod invocation_state_graph {
    // --8<-- [start:invocation_state_graph]
    use strands::multiagent::{Graph, MultiAgent, MultiAgentInvokeOptions};
    use strands::{Agent, InvocationState};

    #[derive(Clone)]
    struct RequestContext {
        user_id: String,
        session_id: String,
        debug_mode: bool,
    }

    async fn run() -> strands::Result<()> {
        let researcher = Agent::builder()
            .id("researcher")
            .system_prompt("You are a research specialist.")
            .build()?;
        let writer = Agent::builder()
            .id("writer")
            .system_prompt("You are a writing specialist.")
            .build()?;

        let graph = Graph::builder()
            .nodes([researcher, writer])
            .edge("researcher", "writer")
            .build()?;

        // Pass invocation state to the orchestrator
        let state = InvocationState::new();
        state.insert(RequestContext {
            user_id: "user123".into(),
            session_id: "sess456".into(),
            debug_mode: true,
        });
        graph
            .invoke(
                "Analyze customer data".into(),
                MultiAgentInvokeOptions {
                    invocation_state: Some(state),
                    ..MultiAgentInvokeOptions::default()
                },
            )
            .await?;
        Ok(())
    }
    // --8<-- [end:invocation_state_graph]
}

mod invocation_state_tool {
    // --8<-- [start:invocation_state_tool]
    use strands::{ToolContext, tool};

    #[derive(Clone)]
    struct RequestContext {
        user_id: String,
        debug_mode: bool,
    }

    #[tool(description = "Query data with user context")]
    async fn query_data(query: String, #[tool(context)] context: &ToolContext) -> String {
        let request = context.invocation_state().get::<RequestContext>();
        let user_id = request.as_ref().map_or("unknown", |request| &request.user_id);
        let debug_mode = request.as_ref().is_some_and(|request| request.debug_mode);
        if debug_mode {
            println!("query_data({query}) for {user_id}");
        }
        // Use context for personalized queries...
        format!("Results for {user_id}")
    }
    // --8<-- [end:invocation_state_tool]
}

mod multi_agent_state {
    // --8<-- [start:multi_agent_state]
    use strands::Agent;
    use strands::multiagent::{BeforeNodeCallEvent, Graph, MultiAgent, MultiAgentInvokeOptions};

    async fn run() -> strands::Result<()> {
        let researcher = Agent::builder().id("researcher").build()?;
        let writer = Agent::builder().id("writer").build()?;

        let graph = Graph::builder()
            .nodes([researcher, writer])
            .edge("researcher", "writer")
            .build()?;

        graph.add_hook(|event: &mut BeforeNodeCallEvent<'_>| -> strands::Result<()> {
            // Read execution progress
            println!("Step {}, node {} starting", event.state().steps, event.node_id());

            // Check a previous node's status
            if let Some(researcher) = event.state().node("researcher") {
                println!("Researcher status: {}", researcher.status);
            }

            // Read/write custom shared state
            event.state_mut().app.set("requestId", "req-123")?;
            let request_id: Option<String> = event.state().app.get("requestId")?;
            println!("Request: {}", request_id.unwrap_or_default());
            Ok(())
        });

        graph
            .invoke(
                "Write a short report on customer churn".into(),
                MultiAgentInvokeOptions::default(),
            )
            .await?;
        Ok(())
    }
    // --8<-- [end:multi_agent_state]
}
