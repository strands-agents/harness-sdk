#![allow(dead_code)]

// --8<-- [start:attach_plugin]
use strands::Agent;
use strands::vended_plugins::context_injector::{ContextInjector, ContextInjectorConfig};

async fn run() -> strands::Result<()> {
    let injector = ContextInjector::new(ContextInjectorConfig::new(|_context| async {
        Ok(Some(format!("<now>{}</now>", jiff::Timestamp::now())))
    }));
    let mut agent = Agent::builder().plugins([injector]).printer(false).build()?;
    agent.invoke("What time is it right now?").await?;
    agent.shutdown().await
}
// --8<-- [end:attach_plugin]
