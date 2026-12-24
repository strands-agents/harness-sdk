#![allow(dead_code)]

mod define {
    // --8<-- [start:define]
    use schemars::JsonSchema;
    use serde::Deserialize;
    use serde_json::json;
    use strands::Agent;
    use strands::tools::{ClientTool, ClientToolConfig};

    #[derive(Deserialize, JsonSchema)]
    #[serde(rename_all = "lowercase")]
    enum Precision {
        City,
        Exact,
    }

    #[derive(Deserialize, JsonSchema)]
    struct LocationRequest {
        /// How precise to be
        precision: Precision,
    }

    fn build() -> strands::Result<Agent> {
        // A typed schema: the agent validates the model's input before stopping
        let get_location = ClientTool::new(
            ClientToolConfig::builder()
                .name("get_location")
                .description("Get the user's current location from their device.")
                .build(),
        )
        .input_schema_for::<LocationRequest>();

        // A JSON schema: sent to the model as-is, without validation
        let pick_file = ClientTool::new(
            ClientToolConfig::builder()
                .name("pick_file")
                .description("Ask the user to pick a file from their computer.")
                .input_schema(json!({
                    "type": "object",
                    "properties": {"extensions": {"type": "array", "items": {"type": "string"}}}
                }))
                .build(),
        );

        Agent::builder().tools([get_location, pick_file]).build()
    }
    // --8<-- [end:define]
}

mod resume {
    // --8<-- [start:resume]
    use serde_json::json;
    use strands::tools::{ClientTool, ClientToolConfig};
    use strands::{Agent, InterruptResponse, JsonValue, StopReason};

    fn run_on_client(name: &str, _input: &JsonValue) -> JsonValue {
        // Stands in for the code that runs where the tool lives
        match name {
            "get_location" => json!({"city": "Seattle", "country": "US"}),
            _ => json!({"status": "error", "content": [{"text": format!("Unknown client tool: {name}")}]}),
        }
    }

    async fn run() -> strands::Result<()> {
        let get_location = ClientTool::new(
            ClientToolConfig::builder()
                .name("get_location")
                .description("Get the user's current location from their device.")
                .build(),
        );
        let mut agent = Agent::builder().tools([get_location.clone()]).printer(false).build()?;

        let mut result = agent.invoke("Is it a good day for a walk where I am?").await?;
        while result.stop_reason() == StopReason::Interrupt {
            let responses: Vec<InterruptResponse> = result
                .interrupts()
                .iter()
                .filter(|interrupt| get_location.is_interrupt(interrupt))
                .map(|interrupt| {
                    let reason = interrupt.reason.clone().unwrap_or_default();
                    let output = run_on_client(reason["name"].as_str().unwrap_or_default(), &reason["input"]);
                    InterruptResponse::new(interrupt.id.clone(), output)
                })
                .collect();
            result = agent.invoke(responses).await?;
        }

        println!("{result}");
        Ok(())
    }
    // --8<-- [end:resume]
}

mod error {
    // --8<-- [start:error]
    use serde_json::json;
    use strands::tools::{ClientTool, ClientToolConfig};
    use strands::{Agent, InterruptResponse};

    async fn run() -> strands::Result<()> {
        let get_location = ClientTool::new(
            ClientToolConfig::builder()
                .name("get_location")
                .description("Get the user's current location from their device.")
                .build(),
        );
        let mut agent = Agent::builder().tools([get_location]).printer(false).build()?;

        let result = agent.invoke("Is it a good day for a walk where I am?").await?;
        let denied = json!({
            "status": "error",
            "content": [{"text": "The user denied location access."}]
        });
        let responses: Vec<InterruptResponse> = result
            .interrupts()
            .iter()
            .map(|interrupt| InterruptResponse::new(interrupt.id.clone(), denied.clone()))
            .collect();
        agent.invoke(responses).await?;
        Ok(())
    }
    // --8<-- [end:error]
}

mod server_client {
    // --8<-- [start:server_client]
    use serde_json::json;
    use strands::storage::LocalFileStorage;
    use strands::tools::{ClientTool, ClientToolConfig};
    use strands::{Agent, InterruptResponse, InvokeArgs, JsonValue, SessionManager, StopReason};

    struct ToolCall {
        id: String,
        name: String,
        input: JsonValue,
    }

    enum Reply {
        Reply(String),
        ToolCalls(Vec<ToolCall>),
    }

    fn get_location() -> ClientTool {
        ClientTool::new(
            ClientToolConfig::builder()
                .name("get_location")
                .description("Get the user's current location from their device.")
                .build(),
        )
    }

    // Server: run one agent turn and return the reply or the pending tool calls
    async fn handle_request(session_id: &str, payload: InvokeArgs) -> strands::Result<Reply> {
        let tool = get_location();
        let session = SessionManager::builder()
            .session_id(session_id)
            .storage(LocalFileStorage::new("./sessions"))
            .build()?;
        let mut agent = Agent::builder()
            .tools([tool.clone()])
            .session_manager(session)
            .printer(false)
            .build()?;
        let result = agent.invoke(payload).await?;
        if result.stop_reason() != StopReason::Interrupt {
            return Ok(Reply::Reply(result.to_string()));
        }
        let calls = result
            .interrupts()
            .iter()
            .filter(|interrupt| tool.is_interrupt(interrupt))
            .map(|interrupt| {
                let reason = interrupt.reason.clone().unwrap_or_default();
                ToolCall {
                    id: interrupt.id.clone(),
                    name: reason["name"].as_str().unwrap_or_default().to_owned(),
                    input: reason["input"].clone(),
                }
            })
            .collect();
        Ok(Reply::ToolCalls(calls))
    }

    fn run_on_device(_call: &ToolCall) -> JsonValue {
        // Client: in a real app this reads the device's location API
        json!({"city": "Seattle", "country": "US"})
    }

    async fn client() -> strands::Result<()> {
        // Each handle_request call stands in for an HTTP request to the server
        let mut reply = handle_request("user-42", "Is it a good day for a walk where I am?".into()).await?;
        while let Reply::ToolCalls(calls) = &reply {
            let responses: Vec<InterruptResponse> = calls
                .iter()
                .map(|call| InterruptResponse::new(call.id.clone(), run_on_device(call)))
                .collect();
            reply = handle_request("user-42", responses.into()).await?;
        }
        if let Reply::Reply(text) = reply {
            println!("{text}");
        }
        Ok(())
    }
    // --8<-- [end:server_client]
}

mod long_running {
    // --8<-- [start:long_running]
    use serde_json::json;
    use strands::storage::LocalFileStorage;
    use strands::tools::{ClientTool, ClientToolConfig};
    use strands::{Agent, InterruptResponse, JsonValue, SessionManager};

    fn run_tests() -> ClientTool {
        ClientTool::new(
            ClientToolConfig::builder()
                .name("run_tests")
                .description("Run the integration test suite on a branch. Takes up to an hour.")
                .input_schema(json!({
                    "type": "object",
                    "properties": {"branch": {"type": "string"}},
                    "required": ["branch"]
                }))
                .build(),
        )
    }

    fn create_agent(session_id: &str) -> strands::Result<Agent> {
        let session = SessionManager::builder()
            .session_id(session_id)
            .storage(LocalFileStorage::new("./sessions"))
            .build()?;
        Agent::builder()
            .tools([run_tests()])
            .session_manager(session)
            .printer(false)
            .build()
    }

    fn submit_ci_job(branch: &str, _session_id: &str, _interrupt_id: &str) {
        // Stands in for your CI system's API; store the IDs with the job
        println!("Started tests on {branch}");
    }

    async fn start(session_id: &str, prompt: &str) -> strands::Result<()> {
        let result = create_agent(session_id)?.invoke(prompt).await?;
        let tool = run_tests();
        for interrupt in result
            .interrupts()
            .iter()
            .filter(|interrupt| tool.is_interrupt(interrupt))
        {
            let reason = interrupt.reason.clone().unwrap_or_default();
            submit_ci_job(
                reason["input"]["branch"].as_str().unwrap_or_default(),
                session_id,
                &interrupt.id,
            );
        }
        // Return now: nothing stays in memory while the tests run
        Ok(())
    }

    async fn on_ci_finished(session_id: &str, interrupt_id: &str, outcome: JsonValue) -> strands::Result<()> {
        // Runs when the CI system reports back, possibly in another process
        let response = InterruptResponse::new(interrupt_id, outcome);
        let result = create_agent(session_id)?.invoke(vec![response]).await?;
        println!("{result}");
        Ok(())
    }

    async fn run() -> strands::Result<()> {
        start(
            "release-7",
            "Run the tests on main and tell me if it's safe to release.",
        )
        .await
        // Later, from your CI webhook handler:
        // on_ci_finished("release-7", interrupt_id, json!({"passed": 412, "failed": 0})).await
    }
    // --8<-- [end:long_running]
}
