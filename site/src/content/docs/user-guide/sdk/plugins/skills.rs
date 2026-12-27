#![allow(dead_code)]

mod usage {
    // --8<-- [start:usage]
    use strands::Agent;
    use strands::vended_plugins::skills::{AgentSkills, AgentSkillsConfig, Skill, SkillConfig, SkillSource};

    fn agent() -> strands::Result<Agent> {
        let custom = Skill::new(SkillConfig {
            name: "custom-greeting".into(),
            description: "Generate custom greetings".into(),
            instructions: Some("Always greet the user by name with enthusiasm.".into()),
            ..SkillConfig::default()
        });
        let sources = vec![SkillSource::from("./skills/"), SkillSource::from(custom)];
        let plugin = AgentSkills::new(AgentSkillsConfig::builder().skills(sources).build());
        Agent::builder().plugins([plugin]).printer(false).build()
    }
    // --8<-- [end:usage]
}

mod tools {
    // --8<-- [start:tools]
    use strands::Agent;
    use strands::vended_plugins::skills::{AgentSkills, AgentSkillsConfig};
    use strands::vended_tools::edit::edit;
    use strands::vended_tools::read::read;
    use strands::vended_tools::shell::{MakeShellOptions, make_shell};
    use strands::vended_tools::write::write;

    fn agent() -> strands::Result<Agent> {
        let skills = AgentSkills::new(AgentSkillsConfig::builder().skills(["./skills/"]).build());
        let shell = make_shell(MakeShellOptions::default())?;
        Agent::builder()
            .plugins([skills])
            .tools([read(), write(), edit(), shell])
            .printer(false)
            .build()
    }
    // --8<-- [end:tools]
}

mod programmatic {
    // --8<-- [start:programmatic]
    use strands::vended_plugins::skills::{Skill, SkillConfig, SkillLoadOptions};

    fn load() -> strands::Result<Vec<Skill>> {
        let direct = Skill::new(SkillConfig {
            name: "code-review".into(),
            description: "Review code for best practices and bugs".into(),
            instructions: Some("Review the provided code. Check for...".into()),
            ..SkillConfig::default()
        });
        let parsed = Skill::from_content(
            "---\nname: code-review\ndescription: Review code for best \
             practices\n---\nReview the provided code. Check for...\n",
            SkillLoadOptions::default(),
        )?;
        let loaded = Skill::from_file("./skills/code-review", SkillLoadOptions::default())?;
        let mut skills = Skill::from_directory("./skills/", SkillLoadOptions::default())?;
        skills.extend([direct, parsed, loaded]);
        Ok(skills)
    }
    // --8<-- [end:programmatic]
}

mod runtime {
    // --8<-- [start:runtime]
    use strands::Agent;
    use strands::vended_plugins::skills::{AgentSkills, AgentSkillsConfig, Skill, SkillConfig};

    async fn update(plugin: &AgentSkills, agent: &Agent) -> strands::Result<Vec<String>> {
        let summarize = Skill::new(SkillConfig {
            name: "summarize".into(),
            description: "Summarize long documents".into(),
            instructions: Some("Read the document and produce a concise summary...".into()),
            ..SkillConfig::default()
        });
        let mut available = plugin.get_available_skills(Some(agent.local())).await;
        available.push(summarize);
        plugin.set_available_skills(available);
        Ok(plugin.get_activated_skills(agent.local()))
    }

    fn plugin() -> AgentSkills {
        AgentSkills::new(AgentSkillsConfig::builder().skills(["./skills/"]).build())
    }
    // --8<-- [end:runtime]
}
