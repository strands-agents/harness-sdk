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

mod sliding_window {
    // --8<-- [start:sliding_window]
    use strands::Agent;
    use strands::context_manager::{
        ContextManagerConfig,
        ContextManagerStrategy,
        Offload,
        OffloadConditions,
        OffloadTarget,
        StrategyPresetName,
    };

    fn agent() -> strands::Result<Agent> {
        let window = Offload::drop(OffloadTarget::All)?.when(
            OffloadConditions::builder()
                .preserve_recent(40)
                .build(),
        )?;
        let context_manager = ContextManagerConfig::builder()
            .strategies(vec![
                StrategyPresetName::LargeToolOffloading.into(),
                window.into(),
            ])
            .archive(false)
            .build();
        Agent::builder()
            .context_manager(ContextManagerStrategy::Config(
                context_manager,
            ))
            .build()
    }
    // --8<-- [end:sliding_window]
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
