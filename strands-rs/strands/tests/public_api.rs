//! Compile-and-run checks of the public surface: builder names, builder conversions and the
//! testing constructors.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test helpers report failures by panicking"
)]

use std::sync::Arc;

use strands::context_manager::{ContextManager, ContextManagerConfig, ContextManagerConfigBuilder};
use strands::memory::{MemoryManagerConfigBuilder, SearchOptions};
use strands::storage::{InMemoryStorage, LocalFileStorageConfigBuilder, Storage};
use strands::testing::MockModel;
use strands::vended_memory_stores::file_memory_store::{FileMemoryStore, FileMemoryStoreConfig};
use strands::vended_memory_stores::test_memory_store::TestMemoryStoreConfig;
use strands::vended_plugins::skills::{AgentSkillsConfigBuilder, SkillLoadOptions};
use strands::{Agent, MemoryStore};

#[test]
fn builder_types_are_nameable_next_to_their_configs() {
    let _: ContextManagerConfigBuilder = ContextManagerConfig::builder();
    let _: MemoryManagerConfigBuilder = strands::memory::MemoryManagerConfig::builder();
    let _: LocalFileStorageConfigBuilder = strands::storage::LocalFileStorageConfig::builder();
    let _: AgentSkillsConfigBuilder = strands::vended_plugins::skills::AgentSkillsConfig::builder();
}

#[test]
fn the_agent_builder_takes_a_context_manager_config_or_instance_directly() {
    Agent::builder()
        .model(MockModel::new())
        .context_manager(ContextManagerConfig::default())
        .printer(false)
        .build()
        .unwrap();
    let manager = ContextManager::new(ContextManagerConfig::default()).unwrap();
    let agent = Agent::builder()
        .model(MockModel::new())
        .context_manager(manager.clone())
        .printer(false)
        .build()
        .unwrap();
    assert_eq!(agent.context_manager().unwrap(), &manager);
    let shared = Arc::new(manager.clone());
    let agent = Agent::builder()
        .model(MockModel::new())
        .context_manager(shared)
        .printer(false)
        .build()
        .unwrap();
    assert_eq!(agent.context_manager().unwrap(), &manager);
    assert_ne!(
        agent.context_manager().unwrap(),
        &ContextManager::new(ContextManagerConfig::default()).unwrap()
    );
}

#[tokio::test]
async fn store_configs_build_with_the_name_first() {
    let config = FileMemoryStoreConfig::builder("notes")
        .description("Things to remember")
        .storage(Arc::new(InMemoryStorage::new()) as Arc<dyn Storage>)
        .build();
    let store = FileMemoryStore::new(config).unwrap();
    assert_eq!(store.name(), "notes");
    store.add("# Prefs\nLikes tea", None).await.unwrap();
    assert_eq!(store.search("tea", SearchOptions::default()).await.unwrap().len(), 1);

    let config = TestMemoryStoreConfig::builder("scratch").persist(false).build();
    assert_eq!(config.name, "scratch");
    assert_eq!(config.persist, Some(false));
}

#[test]
fn skill_load_options_build_lenient_by_default() {
    assert_eq!(SkillLoadOptions::builder().build(), SkillLoadOptions::default());
    assert_eq!(
        SkillLoadOptions::builder().strict(true).build(),
        SkillLoadOptions::strict()
    );
}

/// Every library crate the public API re-exports by name, from any feature, with the package the
/// crate docs' "Public dependencies" section records it under: a table row, or for
/// `strands-macros` the lockstep note. `aws_config` re-exports `SdkConfig` from `aws-types`.
const REEXPORTED_CRATES: &[(&str, &str)] = &[
    ("a2a", "a2a-lf"),
    ("a2a_server", "a2a-server-lf"),
    ("async_trait", "async-trait"),
    ("aws_config", "aws-types"),
    ("aws_credential_types", "aws-credential-types"),
    ("axum", "axum"),
    ("opentelemetry", "opentelemetry"),
    ("opentelemetry_sdk", "opentelemetry_sdk"),
    ("rmcp", "rmcp"),
    ("strands_macros", "strands-macros"),
    ("tracing_opentelemetry", "tracing-opentelemetry"),
    ("tracing_subscriber", "tracing-subscriber"),
];

/// The library names of the `[dependencies]` in this crate's manifest.
fn dependency_crates() -> Vec<String> {
    let manifest = include_str!("../Cargo.toml");
    let section = manifest
        .split("\n[dependencies]\n")
        .nth(1)
        .and_then(|rest| rest.split("\n[").next())
        .unwrap();
    section
        .lines()
        .filter_map(|line| line.split(['=', '.', ' ']).next())
        .filter(|name| !name.is_empty() && !name.starts_with('#'))
        .map(|name| name.replace('-', "_"))
        .collect()
}

/// The first path segment of each `pub use` in `source` that names an external crate: one with
/// a leading `::`, or a dependency not shadowed by a module of the same file.
fn reexported_crates(source: &str, dependencies: &[String], found: &mut std::collections::BTreeSet<String>) {
    for line in source.lines().map(str::trim_start) {
        let Some(path) = line.strip_prefix("pub use ") else {
            continue;
        };
        let rooted = path.starts_with("::");
        let first = path
            .trim_start_matches("::")
            .split(|c: char| !(c.is_alphanumeric() || c == '_'))
            .next()
            .unwrap();
        let local = source.contains(&format!("mod {first};")) || source.contains(&format!("mod {first} {{"));
        if rooted || (dependencies.iter().any(|dependency| dependency == first) && !local) {
            found.insert(first.to_owned());
        }
    }
}

fn source_files(dir: &std::path::Path, files: &mut Vec<std::path::PathBuf>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            source_files(&path, files);
        } else if path.extension().is_some_and(|extension| extension == "rs") {
            files.push(path);
        }
    }
}

#[test]
fn every_reexported_crate_is_a_recorded_public_dependency() {
    let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    source_files(&src, &mut files);
    let dependencies = dependency_crates();
    let mut found = std::collections::BTreeSet::new();
    for file in files.iter().filter(|file| !file.ends_with("__private.rs")) {
        reexported_crates(&std::fs::read_to_string(file).unwrap(), &dependencies, &mut found);
    }
    let known: std::collections::BTreeSet<String> =
        REEXPORTED_CRATES.iter().map(|(name, _)| (*name).to_owned()).collect();
    assert_eq!(
        found, known,
        "a crate is re-exported without a REEXPORTED_CRATES entry, or the reverse"
    );

    let docs = include_str!("../src/lib.rs");
    let section: Vec<&str> = docs
        .split("//! # Public dependencies")
        .nth(1)
        .unwrap()
        .lines()
        .skip(1)
        .take_while(|line| line.starts_with("//!"))
        .collect();
    assert!(
        section
            .iter()
            .any(|line| line.contains("`strands` and `strands-macros` release in lockstep")),
        "the lockstep note records `strands-macros`"
    );
    let table: Vec<&str> = section.into_iter().filter(|line| line.starts_with("//! | `")).collect();
    for (name, package) in REEXPORTED_CRATES.iter().filter(|(name, _)| *name != "strands_macros") {
        let cell = format!("`{package}`");
        assert!(
            table
                .iter()
                .any(|row| row.split(" | ").nth(1).is_some_and(|crates| crates.contains(&cell))),
            "`{name}` is re-exported but `{package}` has no row in the lib.rs Public dependencies table"
        );
    }
    assert!(
        table.iter().any(|row| row.contains("`axum`")
            && row.contains("`a2a::A2AServer::router`")
            && row.ends_with("| `a2a` |")),
        "the axum row must name `A2AServer::router` under the `a2a` feature"
    );
    assert!(
        table
            .iter()
            .any(|row| row.starts_with("//! | `a2a-lf`") && row.contains("`Error::A2A`")),
        "the a2a-lf row must name `Error::A2A`"
    );
}

/// docs/TESTING.md: a module's unit tests are `#[cfg(test)] mod tests;` in `foo.rs` (or
/// `foo/mod.rs`) with the body in `foo/tests.rs`, never an inline `mod tests { ... }`.
#[test]
fn a2a_unit_tests_live_in_a_tests_rs_file_next_to_their_module() {
    let a2a = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/a2a");
    let mut files = Vec::new();
    source_files(&a2a, &mut files);
    let mut problems = Vec::new();
    for file in &files {
        let source = std::fs::read_to_string(file).unwrap();
        let name = file.strip_prefix(&a2a).unwrap().display();
        if file.ends_with("tests.rs") {
            let dir = file.parent().unwrap();
            let owner = if dir.join("mod.rs").is_file() {
                dir.join("mod.rs")
            } else {
                dir.with_extension("rs")
            };
            let declared =
                std::fs::read_to_string(owner).is_ok_and(|owner| owner.contains("#[cfg(test)]\nmod tests;\n"));
            if !declared {
                problems.push(format!("{name}: its parent has no `#[cfg(test)] mod tests;`"));
            }
            continue;
        }
        if source.contains("mod tests {") {
            problems.push(format!("{name}: inline `mod tests {{ ... }}`"));
        }
        if source.contains("mod tests;") {
            let tests = if file.ends_with("mod.rs") {
                file.with_file_name("tests.rs")
            } else {
                file.with_extension("").join("tests.rs")
            };
            if !tests.is_file() {
                problems.push(format!(
                    "{name}: declares `mod tests;` but {} is missing",
                    tests.strip_prefix(&a2a).unwrap().display()
                ));
            }
        }
    }
    assert!(
        problems.is_empty(),
        "A2A test layout breaks docs/TESTING.md: {problems:#?}"
    );
}
