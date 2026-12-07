#![allow(dead_code)]

fn direct_passing() -> strands::Result<strands::Agent> {
    // --8<-- [start:direct_passing]
    let specialist = |name: &str, description: &str, prompt: &str| {
        strands::Agent::builder()
            .name(name)
            .description(description)
            .system_prompt(prompt)
            .printer(false)
            .build()
    };
    let researcher = specialist(
        "research_agent",
        concat!(
            "Provides factual, well-sourced information in response to ",
            "research questions.",
        ),
        "You are a specialized research assistant. Focus only on providing\n\
         factual, well-sourced information in response to research questions.\n\
         Always cite your sources when possible.",
    )?;
    let product = specialist(
        "product_agent",
        "Provides personalized product suggestions based on user preferences.",
        "You are a specialized product recommendation assistant.\n\
         Provide personalized product suggestions based on user preferences.",
    )?;
    let travel = specialist(
        "travel_agent",
        "Creates detailed travel itineraries based on user preferences.",
        "You are a specialized travel planning assistant.\n\
         Create detailed travel itineraries based on user preferences.",
    )?;

    strands::Agent::builder()
        .system_prompt(
            "You are an assistant that routes queries to specialized agents:\n\
             - For research questions and factual information → Use the \
             research_agent tool\n\
             - For product recommendations and shopping advice → Use the \
             product_agent tool\n\
             - For travel planning and itineraries → Use the travel_agent tool\n\
             - For simple questions not requiring specialized knowledge → \
             Answer directly\n\n\
             Always select the most appropriate tool based on the user's query.",
        )
        .tools([researcher, product, travel])
        .build()
    // --8<-- [end:direct_passing]
}

fn as_tool_customization() -> strands::Result<strands::Agent> {
    // --8<-- [start:as_tool_customization]
    let researcher = strands::Agent::builder()
        .name("research_agent")
        .description(
            "Provides factual, well-sourced information in response to \
             research questions.",
        )
        .system_prompt(
            "You are a specialized research assistant. Focus only on providing\n\
             factual, well-sourced information in response to research questions.\n\
             Always cite your sources when possible.",
        )
        .printer(false)
        .build()?;
    let research_tool = researcher.as_tool(
        strands::agent::AgentAsToolOptions::builder()
            .name("research_assistant")
            .description(
                "Process and respond to research-related queries requiring \
                 factual information.",
            )
            .build(),
    );

    strands::Agent::builder()
        .system_prompt("You are an assistant that routes queries to specialized agents.")
        .tools([research_tool])
        .build()
    // --8<-- [end:as_tool_customization]
}

fn as_tool_context() -> strands::Result<strands::Agent> {
    // --8<-- [start:as_tool_context]
    let researcher = strands::Agent::builder()
        .name("research_agent")
        .description(
            "Provides factual, well-sourced information in response to \
             research questions.",
        )
        .system_prompt(
            "You are a specialized research assistant. Focus only on providing\n\
             factual, well-sourced information in response to research questions.\n\
             Always cite your sources when possible.",
        )
        .printer(false)
        .build()?;
    let research_tool = researcher.as_tool(
        strands::agent::AgentAsToolOptions::builder()
            .preserve_context(true)
            .build(),
    );

    strands::Agent::builder()
        .system_prompt("You are an assistant that routes queries to specialized agents.")
        .tools([research_tool])
        .build()
    // --8<-- [end:as_tool_context]
}

// --8<-- [start:research_assistant]
#[strands::tool(description = "Process and respond to research-related queries requiring \
                   factual information.")]
async fn research_assistant(
    /// A research question requiring factual information.
    query: String,
) -> Result<String, strands::ToolError> {
    let mut agent = strands::Agent::builder()
        .system_prompt(
            "You are a specialized research assistant. Focus only on providing\n\
             factual, well-sourced information in response to research questions.\n\
             Always cite your sources when possible.",
        )
        .printer(false)
        .build()
        .map_err(strands::ToolError::new)?;
    let response = agent.invoke(query).await.map_err(strands::ToolError::new)?;
    Ok(response.to_string())
}
// --8<-- [end:research_assistant]

// --8<-- [start:multiple_specialists]
#[strands::tool(description = "Handle product recommendation queries by suggesting \
                   appropriate products.")]
async fn product_recommendation_assistant(
    /// A product inquiry with user preferences.
    query: String,
) -> Result<String, strands::ToolError> {
    let mut agent = strands::Agent::builder()
        .system_prompt(
            "You are a specialized product recommendation assistant.\n\
             Provide personalized product suggestions based on user preferences.",
        )
        .printer(false)
        .build()
        .map_err(strands::ToolError::new)?;
    let response = agent.invoke(query).await.map_err(strands::ToolError::new)?;
    Ok(response.to_string())
}

#[strands::tool(description = "Create travel itineraries and provide travel advice.")]
async fn trip_planning_assistant(
    /// A travel planning request with destination and preferences.
    query: String,
) -> Result<String, strands::ToolError> {
    let mut agent = strands::Agent::builder()
        .system_prompt(
            "You are a specialized travel planning assistant.\n\
             Create detailed travel itineraries based on user preferences.",
        )
        .printer(false)
        .build()
        .map_err(strands::ToolError::new)?;
    let response = agent.invoke(query).await.map_err(strands::ToolError::new)?;
    Ok(response.to_string())
}
// --8<-- [end:multiple_specialists]

fn orchestrator() -> strands::Result<strands::Agent> {
    // --8<-- [start:orchestrator]
    strands::Agent::builder()
        .system_prompt(
            "You are an assistant that routes queries to specialized agents:\n\
             - For research questions and factual information → Use the \
             research_assistant tool\n\
             - For recommendations and advice → Use the \
             product_recommendation_assistant tool\n\
             - For travel planning and itineraries → Use the \
             trip_planning_assistant tool\n\
             - For simple questions not requiring specialized knowledge → \
             Answer directly\n\n\
             Always select the most appropriate tool based on the user's query.",
        )
        .tools(strands::tool_list![
            ResearchAssistant,
            ProductRecommendationAssistant,
            TripPlanningAssistant,
        ])
        .printer(false)
        .build()
    // --8<-- [end:orchestrator]
}

async fn usage() -> strands::Result<()> {
    // --8<-- [start:usage]
    let mut agent = orchestrator()?;
    let response = agent
        .invoke("I'm looking for hiking boots for a trip to Patagonia next month")
        .await?;
    println!("{response}");
    // --8<-- [end:usage]
    Ok(())
}

async fn delegation_basic() -> strands::Result<()> {
    // --8<-- [start:delegation_basic]
    use schemars::JsonSchema;
    use serde::Deserialize;

    #[derive(Deserialize, JsonSchema)]
    struct BillingResponse {
        summary: String,
        refund_amount: f64,
    }

    let billing = strands::Agent::builder()
        .name("billing_expert")
        .description("Answers billing questions: charges, refunds, and invoices.")
        .system_prompt("You handle billing questions with precision.")
        .structured_output_schema::<BillingResponse>()
        .printer(false)
        .build()?;
    let billing_tool = billing.as_tool(strands::agent::AgentAsToolOptions::builder().delegate(true).build());
    let mut orchestrator = strands::Agent::builder()
        .system_prompt(
            "Route billing questions to billing_expert.\n\
             Answer general questions yourself.",
        )
        .tools([billing_tool])
        .printer(false)
        .build()?;
    let result = orchestrator.invoke("Why was I charged twice?").await?;
    println!("{result}");
    // --8<-- [end:delegation_basic]
    Ok(())
}
