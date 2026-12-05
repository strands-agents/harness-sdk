#![allow(dead_code)]

mod agent_node_options {
    // --8<-- [start:agent_node_options]
    use std::time::Duration;

    use strands::Agent;
    use strands::multiagent::{AgentNode, AgentNodeOptions, Graph, NodeTimeout};

    fn build() -> strands::Result<Graph> {
        let researcher = Agent::builder().id("research").build()?;
        let analyst = Agent::builder().id("analysis").build()?;

        // Bound this node on its own and keep its context across revisits
        let analyst = AgentNode::with_options(
            analyst,
            AgentNodeOptions {
                timeout: NodeTimeout::After(Duration::from_secs(30)),
                preserve_context: true,
            },
        )?;

        Graph::builder()
            .node(researcher)
            .node(analyst)
            .edge("research", "analysis")
            // Applies to every AgentNode that sets no timeout of its own
            .node_timeout(Duration::from_secs(120))
            .build()
    }
    // --8<-- [end:agent_node_options]
}
