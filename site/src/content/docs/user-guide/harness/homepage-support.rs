use strands::{tool, tool_list};
use strands_harness::{HarnessAgentOptions, create_harness};

#[tool(description = "Read the sample refund policy.")]
async fn lookup_refund_policy() -> String {
    "Orders can be refunded within 30 days of purchase.".into()
}

#[tool(description = "Simulate a customer refund.")]
async fn issue_refund(order_id: String, amount: f64) -> String {
    format!("Simulated ${amount:.2} refund for {order_id}")
}

#[tokio::main]
async fn main() -> strands::Result<()> {
    let mut agent = create_harness(
        HarnessAgentOptions::builder()
            .instructions("Use the refund policy tool to answer support questions.")
            .tools(tool_list![LookupRefundPolicy, IssueRefund])
            .interventions("Ask before issuing any refund.")
            .build(),
    )
    .await?;

    agent
        .invoke("Can you refund $40 for order A1234, placed 10 days ago?")
        .await?;
    agent.shutdown().await
}
