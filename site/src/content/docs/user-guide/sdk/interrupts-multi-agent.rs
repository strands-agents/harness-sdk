#![allow(dead_code)]

mod multiagent_graph {
    // --8<-- [start:multiagent_graph]
    use serde_json::json;
    use strands::multiagent::{BeforeNodeCallEvent, Graph, MultiAgent, MultiAgentInvokeOptions, Status};
    use strands::{Agent, InterruptParams, InterruptResponse};

    async fn run() -> strands::Result<()> {
        let inspector_agent = Agent::builder()
            .id("inspector")
            .system_prompt("You inspect resources.")
            .build()?;
        let cleanup_agent = Agent::builder()
            .id("cleanup")
            .system_prompt("You clean up resources older than 5 days.")
            .build()?;

        let graph = Graph::builder()
            .nodes([inspector_agent, cleanup_agent])
            .edge("inspector", "cleanup")
            .build()?;

        graph.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
            if event.node_id() != "cleanup" {
                return;
            }

            let params = InterruptParams::new("myapp-approval").with_reason(json!({ "resources": "example" }));
            // Err means the interrupt is pending: the run pauses until it is answered.
            if let Ok(approval) = event.interrupt(params)
                && !approval.as_str().is_some_and(|answer| answer.eq_ignore_ascii_case("y"))
            {
                event.set_cancel("User denied permission to cleanup resources");
            }
        });

        let mut result = graph
            .invoke(
                "Inspect and clean up my resources".into(),
                MultiAgentInvokeOptions::default(),
            )
            .await?;

        while result.status == Status::Interrupted {
            let responses: Vec<InterruptResponse> = result
                .interrupts
                .iter()
                // In a real app, collect user input here
                .map(|interrupt| InterruptResponse::new(interrupt.id.clone(), "y"))
                .collect();

            result = graph
                .invoke(responses.into(), MultiAgentInvokeOptions::default())
                .await?;
        }

        for node_result in &result.results {
            println!("{}: {:?}", node_result.node_id, node_result.content);
        }
        Ok(())
    }
    // --8<-- [end:multiagent_graph]
}

mod multiagent_swarm {
    // --8<-- [start:multiagent_swarm]
    use serde_json::json;
    use strands::multiagent::{BeforeNodeCallEvent, MultiAgent, MultiAgentInvokeOptions, Status, Swarm};
    use strands::{Agent, InterruptParams, InterruptResponse};

    async fn run() -> strands::Result<()> {
        let cleanup_agent = Agent::builder()
            .id("cleanup")
            .system_prompt("You clean up resources older than 5 days.")
            .build()?;

        let swarm = Swarm::builder().node(cleanup_agent).start("cleanup").build()?;

        swarm.add_hook(|event: &mut BeforeNodeCallEvent<'_>| {
            if event.node_id() != "cleanup" {
                return;
            }

            let params = InterruptParams::new("myapp-approval").with_reason(json!({ "resources": "example" }));
            // Err means the interrupt is pending: the run pauses until it is answered.
            if let Ok(approval) = event.interrupt(params)
                && !approval.as_str().is_some_and(|answer| answer.eq_ignore_ascii_case("y"))
            {
                event.set_cancel("User denied permission to cleanup resources");
            }
        });

        let mut result = swarm
            .invoke("Clean up my resources".into(), MultiAgentInvokeOptions::default())
            .await?;

        while result.status == Status::Interrupted {
            let responses: Vec<InterruptResponse> = result
                .interrupts
                .iter()
                // In a real app, collect user input here
                .map(|interrupt| InterruptResponse::new(interrupt.id.clone(), "y"))
                .collect();

            result = swarm
                .invoke(responses.into(), MultiAgentInvokeOptions::default())
                .await?;
        }

        for node_result in &result.results {
            println!("{}: {:?}", node_result.node_id, node_result.content);
        }
        Ok(())
    }
    // --8<-- [end:multiagent_swarm]
}
