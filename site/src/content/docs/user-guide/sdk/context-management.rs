mod basic {
    // --8<-- [start:basic]
    use strands::Agent;
    use strands::context_manager::ContextManagerStrategy;

    fn agent() -> strands::Result<Agent> {
        Agent::builder()
            .context_manager(ContextManagerStrategy::Auto)
            .build()
    }
    // --8<-- [end:basic]
}

mod storage_backends {
    // --8<-- [start:storage_backends]
    use std::sync::Arc;

    use strands::Agent;
    use strands::context_manager::{
        ArchiveConfig,
        ContextManagerConfig,
        ContextManagerStrategy,
    };
    use strands::storage::LocalFileStorage;

    fn agent() -> strands::Result<Agent> {
        let archive = ArchiveConfig::builder()
            .storage(Arc::new(LocalFileStorage::new("./artifacts")))
            .build();
        let context_manager = ContextManagerConfig::builder()
            .archive(archive)
            .build();
        Agent::builder()
            .context_manager(ContextManagerStrategy::Config(
                context_manager,
            ))
            .build()
    }
    // --8<-- [end:storage_backends]
}
