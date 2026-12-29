#![allow(dead_code)]

pub mod example {
    // --8<-- [start:example]
    use std::collections::BTreeMap;

    use strands::Agent;
    use strands::a2a::A2AAgentConfig;
    use strands::vended_tools::a2a_client::{make_a2a_client, MakeA2AClientOptions};

    #[tokio::main]
    pub async fn main() -> strands::Result<()> {
        // This endpoint authenticates with a bearer token read from the environment
        let token = std::env::var("RESEARCHER_TOKEN").map_err(strands::Error::other)?;
        let researcher = A2AAgentConfig::builder()
            .url("https://researcher.example.com")
            .headers(BTreeMap::from([(
                "Authorization".to_owned(),
                format!("Bearer {token}"),
            )]))
            .build();
        let a2a_client = make_a2a_client(
            MakeA2AClientOptions::builder()
                .allowed_endpoints([
                    A2AAgentConfig::from("https://agent.example.com"),
                    researcher,
                ])
                .build(),
        )?;
        let mut agent = Agent::builder().tools([a2a_client]).printer(false).build()?;
        let result = agent.invoke("What has the research agent found recently?").await?;
        println!("{result}");
        Ok(())
    }
    // --8<-- [end:example]
}
