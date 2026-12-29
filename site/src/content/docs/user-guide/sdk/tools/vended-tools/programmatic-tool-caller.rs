#![allow(dead_code)]

mod default_tool {
    // --8<-- [start:example]
    use strands::vended_tools::read::read;
    use strands::{Agent, tool_list};
    use strands::vended_tools::programmatic_tool_caller::programmatic_tool_caller;

    async fn run() -> Result<(), Box<dyn std::error::Error>> {
        let mut agent = Agent::builder()
            .tools(tool_list![programmatic_tool_caller(), read()])
            .build()?;
        agent
            .invoke("Count the TODOs in /app/src/agent.py, /app/src/tools.py, and /app/src/hooks.py")
            .await?;
        Ok(())
    }
    // --8<-- [end:example]
}

mod stream {
    // --8<-- [start:stream]
    use futures::StreamExt;
    use strands::vended_tools::programmatic_tool_caller::{ProgrammaticToolCallerPrintEvent, programmatic_tool_caller};
    use strands::vended_tools::read::read;
    use strands::{Agent, AgentStreamEvent, tool_list};

    async fn run() -> Result<(), Box<dyn std::error::Error>> {
        let mut agent = Agent::builder()
            .tools(tool_list![programmatic_tool_caller(), read()])
            .printer(false)
            .build()?;
        let mut stream = agent.stream("Count the TODOs in /app/src/agent.py, /app/src/tools.py, and /app/src/hooks.py");
        while let Some(event) = stream.next().await {
            if let AgentStreamEvent::ToolStreamUpdate(update) = event?
                && let Some(data) = update.event.data
                && let Ok(print) = serde_json::from_value::<ProgrammaticToolCallerPrintEvent>(data)
            {
                print!("{}", print.text);
            }
        }
        Ok(())
    }
    // --8<-- [end:stream]
}

mod custom {
    // --8<-- [start:custom]
    use std::time::Duration;

    use strands::vended_tools::{read::read, write::write};
    use strands::{Agent, tool_list};
    use strands::vended_tools::programmatic_tool_caller::{
        MakeProgrammaticToolCallerOptions, make_programmatic_tool_caller,
    };

    fn agent() -> strands::Result<Agent> {
        let caller = make_programmatic_tool_caller(
            MakeProgrammaticToolCallerOptions::builder()
                .allowed_tools(vec!["read".to_owned()]) // the code can read files, but not write them
                .timeout(Some(Duration::from_secs(300))) // 5 minutes for the whole run
                .tool_timeout(Some(Duration::from_secs(60))) // 1 minute for each tool call
                .build(),
        );
        Agent::builder().tools(tool_list![caller, read(), write()]).build()
    }
    // --8<-- [end:custom]
}
