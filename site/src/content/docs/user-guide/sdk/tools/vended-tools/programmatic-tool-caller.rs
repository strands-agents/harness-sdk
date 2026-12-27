#![allow(dead_code)]

mod default_tool {
    // --8<-- [start:example]
    use strands::vended_tools::read::read;
    use strands::{Agent, tool_list};
    use strands_harness::tools::programmatic_tool_caller::{ProgrammaticToolCallerConfig, programmatic_tool_caller};

    async fn run() -> Result<(), Box<dyn std::error::Error>> {
        let caller = programmatic_tool_caller(ProgrammaticToolCallerConfig::default());
        let mut agent = Agent::builder().tools(tool_list![caller, read()]).build()?;
        agent
            .invoke("Count the TODOs in /app/src/agent.py, /app/src/tools.py, and /app/src/hooks.py")
            .await?;
        Ok(())
    }
    // --8<-- [end:example]
}

mod custom {
    // --8<-- [start:custom]
    use std::time::Duration;

    use strands::vended_tools::{read::read, write::write};
    use strands::{Agent, tool_list};
    use strands_harness::tools::programmatic_tool_caller::{
        MakeProgrammaticToolCallerOptions, make_programmatic_tool_caller,
    };

    fn agent() -> strands::Result<Agent> {
        let caller = make_programmatic_tool_caller(
            MakeProgrammaticToolCallerOptions::builder()
                .allowed_tools(vec!["read".to_owned()]) // the code can read files, but not write them
                .timeout(Some(Duration::from_secs(300))) // 5 minutes for the whole run
                .build(),
        );
        Agent::builder().tools(tool_list![caller, read(), write()]).build()
    }
    // --8<-- [end:custom]
}
