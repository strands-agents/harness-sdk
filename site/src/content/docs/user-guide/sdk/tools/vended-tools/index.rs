#![allow(dead_code)]

mod quickstart {
    // --8<-- [start:quickstart]
    use strands::Agent;
    use strands::vended_tools::edit::edit;
    use strands::vended_tools::http_request::http_request;
    use strands::vended_tools::notebook::notebook;
    use strands::vended_tools::shell::{MakeShellOptions, make_shell};

    fn agent() -> strands::Result<Agent> {
        let shell = make_shell(MakeShellOptions::default())?;
        Agent::builder()
            .tools([shell, edit(), http_request(), notebook()])
            .printer(false)
            .build()
    }
    // --8<-- [end:quickstart]
}

mod multi_agent {
    // --8<-- [start:multi_agent]
    use strands::Agent;
    use strands::multiagent::{Axis, Choice, Fixed, Inherit, Open, Preset};
    use strands::vended_tools::http_request::http_request;
    use strands::vended_tools::shell::{MakeShellOptions, make_shell};
    use strands::vended_tools::subagent::{MakeSubagentOptions, make_subagent};

    async fn run() -> strands::Result<()> {
        let researcher = Preset::builder()
            .instructions("You research topics on the web and cite your sources.")
            .description("web research")
            .build();
        let summarizer = Preset::builder()
            .instructions("You condense documents into short bullet summaries.")
            .description("summarize a document")
            .build();
        let delegate = make_subagent(
            MakeSubagentOptions::builder()
                .presets([("researcher", researcher), ("summarizer", summarizer)])
                .default_preset("researcher")
                .instructions(Axis::Open(Open::new()))
                .tools(Axis::Fixed(Fixed::new(vec!["http_request"])))
                .model(Axis::Inherit(Inherit::new()))
                .context(Axis::Choice(Choice::new(["none", "no_tools"])))
                .build(),
        )?;
        let shell = make_shell(MakeShellOptions::default())?;
        let mut agent = Agent::builder()
            .tools(strands::tool_list![shell, http_request(), delegate])
            .printer(false)
            .build()?;
        agent
            .invoke(
                "Have a subagent summarize the latest Rust release notes, \
                 then run the tests.",
            )
            .await?;
        agent.shutdown().await
    }
    // --8<-- [end:multi_agent]
}

mod custom_builder {
    // --8<-- [start:custom_builder]
    use strands::Agent;
    use strands::multiagent::{AgentSpec, ChildAgentBuilder};
    use strands::vended_tools::http_request::http_request;
    use strands::vended_tools::subagent::{MakeSubagentOptions, make_subagent};

    fn agent() -> strands::Result<Agent> {
        let builder = ChildAgentBuilder::sync(|spec: &AgentSpec| {
            Agent::builder()
                .system_prompt(spec.instructions.as_deref().unwrap_or("Complete the delegated task."))
                .tools([http_request()])
                .printer(false)
                .build()
        });
        let delegate = make_subagent(MakeSubagentOptions::builder().builder(builder).build())?;
        Agent::builder().tools([delegate]).printer(false).build()
    }
    // --8<-- [end:custom_builder]
}
