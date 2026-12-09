use strands::{tool, tool_list};
use strands_harness::{HarnessAgentOptions, create_harness};

#[tool(description = "Score a lead using sample data.")]
async fn classify_lead(email: String, company: String) -> String {
    format!("lead_id={email}, company={company}, score=87")
}

#[tool(description = "Simulate assigning a lead to a regional sales representative.")]
async fn route_to_rep(lead_id: String, region: String) -> String {
    format!("{lead_id} assigned to {region} rep")
}

#[tokio::main]
async fn main() -> strands::Result<()> {
    let mut agent = create_harness(
        HarnessAgentOptions::builder()
            .tools(tool_list![ClassifyLead, RouteToRep])
            .build(),
    )
    .await?;

    agent
        .invoke("Score and route jane@example.com from Example Corp in US-West.")
        .await?;
    agent.shutdown().await
}
