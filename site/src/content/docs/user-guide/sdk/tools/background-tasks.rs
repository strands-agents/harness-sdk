#![allow(dead_code)]

mod basic {
    // --8<-- [start:background_basic]
    use std::time::Duration;

    use strands::{Agent, ToolError, background_tasks::BackgroundTasksConfig, tool};

    #[tool(description = "Build an example sales report for a region.")]
    async fn build_report(region: String) -> Result<String, ToolError> {
        tokio::time::sleep(Duration::from_secs(1)).await;
        Ok(format!("Example report for {region}: revenue grew 12%."))
    }

    #[tokio::main]
    async fn main() -> strands::Result<()> {
        let mut agent = Agent::builder()
            .tools([BuildReport])
            .background_tasks(BackgroundTasksConfig {
                always: Some(vec!["build_report".into()]),
                never: Some(vec!["*".into()]),
                max_concurrency: Some(2),
                timeout: Some(Duration::from_secs(30)),
                ..BackgroundTasksConfig::default()
            })
            .printer(false)
            .build()?;
        let result = agent
            .invoke(
                "Build the north region report. While it runs, outline three \
                 questions to ask about sales growth. Then summarize the report.",
            )
            .await?;
        println!("{result}");
        agent.shutdown().await
    }
    // --8<-- [end:background_basic]
}

mod manage {
    // --8<-- [start:background_manage]
    use std::time::Duration;

    use serde_json::json;
    use strands::{
        Agent, ContentBlock, DirectToolCallOptions, ToolError, ToolResultContent,
        background_tasks::BackgroundTasksConfig, tool,
    };

    #[tool(description = "Build an example sales report for a region.")]
    async fn build_report(region: String) -> Result<String, ToolError> {
        tokio::time::sleep(Duration::from_secs(10)).await;
        Ok(format!("Example report for {region}: revenue grew 12%."))
    }

    #[tokio::main]
    async fn main() -> strands::Result<()> {
        let mut agent = Agent::builder()
            .tools([BuildReport])
            .system_prompt("Report cancelled tasks without retrying them.")
            .background_tasks(BackgroundTasksConfig {
                always: Some(vec!["build_report".into()]),
                never: Some(vec!["*".into()]),
                wait_for_completion: Some(false),
                ..BackgroundTasksConfig::default()
            })
            .printer(false)
            .build()?;
        agent
            .invoke("Start the north region report and tell me it has started.")
            .await?;

        let options = DirectToolCallOptions {
            record_direct_tool_call: Some(false),
        };
        let listing = agent
            .tool("strands_manage_background_task")
            .invoke_with(json!({"mode": "list"}), options)
            .await?;
        let tasks = listing
            .content
            .iter()
            .find_map(|content| match content {
                ToolResultContent::Json(block) => block.json["tasks"].as_array(),
                _ => None,
            })
            .cloned()
            .unwrap_or_default();

        for task in tasks {
            let Some(task_id) = task["taskId"].as_str() else {
                continue;
            };
            let details = agent
                .tool("strands_manage_background_task")
                .invoke_with(json!({"mode": "get", "taskId": task_id}), options)
                .await?;
            println!("{details:?}");

            if matches!(
                task["status"].as_str(),
                Some("queued" | "working" | "input_required")
            ) {
                agent
                    .tool("strands_manage_background_task")
                    .invoke_with(json!({"mode": "cancel", "taskId": task_id}), options)
                    .await?;
            }
        }

        let result = agent.invoke(Vec::<ContentBlock>::new()).await?;
        println!("{result}");
        agent.shutdown().await
    }
    // --8<-- [end:background_manage]
}
