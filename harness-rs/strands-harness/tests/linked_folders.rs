//! The harness refuses a symbolic link on the way to its memory and session folders. One test,
//! because it changes the process's working directory.

#![cfg(unix)]
#![allow(clippy::unwrap_used, reason = "a test that fails by panicking")]

use std::os::unix::fs::symlink;

use strands::testing::MockModel;
use strands_harness::{
    BuiltinToolsOption, HarnessAgentOptions, MemoryConfig, MemoryOption, SessionConfig, SessionOption, SkillsOption,
    create_harness,
};

fn options(memory: MemoryOption, session: SessionOption) -> HarnessAgentOptions {
    HarnessAgentOptions {
        model: Some(MockModel::new().into()),
        memory: Some(memory),
        session: Some(session),
        builtin_tools: Some(BuiltinToolsOption::List(Vec::new())),
        builtin_plugins: Some(Vec::new()),
        skills: Some(SkillsOption::Off),
        printer: Some(false),
        ..Default::default()
    }
}

async fn refusal(options: HarnessAgentOptions) -> String {
    create_harness(options).await.unwrap_err().to_string()
}

#[tokio::test]
async fn refuses_a_link_on_the_way_to_the_memory_or_session_folder() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let (outside, project, sessions) = (root.join("outside"), root.join("project"), root.join("sessions"));
    for folder in [&outside, &project, &sessions] {
        std::fs::create_dir(folder).unwrap();
    }
    symlink(&outside, project.join(".agent")).unwrap();
    symlink(&outside, root.join("chosen")).unwrap();
    symlink(&outside, sessions.join("abc")).unwrap();
    std::env::set_current_dir(&project).unwrap();
    let linked = project.join(".agent");

    let memory = refusal(options(MemoryOption::On(MemoryConfig::default()), SessionOption::Off)).await;
    assert_eq!(
        memory,
        format!(
            "Refusing to use memory folder ./.agent/memory: {} is a symbolic link.",
            linked.display()
        )
    );
    let chosen = MemoryConfig::builder().dir(root.join("chosen")).build();
    create_harness(options(MemoryOption::On(chosen), SessionOption::Off))
        .await
        .unwrap();

    let default_dir = SessionConfig::builder().id("abc").build();
    let session = refusal(options(MemoryOption::Off, default_dir.into())).await;
    assert_eq!(
        session,
        format!(
            "Refusing to use session folder ./.agent/sessions/abc: {} is a symbolic link.",
            linked.display()
        )
    );
    let chosen_dir = SessionConfig::builder().id("abc").dir(&sessions).build();
    let session = refusal(options(MemoryOption::Off, chosen_dir.into())).await;
    let folder = sessions.join("abc");
    assert_eq!(
        session,
        format!(
            "Refusing to use session folder {}: {} is a symbolic link.",
            folder.display(),
            folder.display()
        )
    );
}
