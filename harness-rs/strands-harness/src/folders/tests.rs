#![cfg(unix)]
//! The working-directory cases of `refuse_linked_folder`, with the working directory passed in
//! so the tests never change the process's. The `create_harness` cases are in the agent and
//! memory tests.

use std::fs;
use std::os::unix::fs::symlink;

use super::*;

/// A project whose `.agent` folder links outside it, and a chosen folder that is a link.
fn linked_project() -> (tempfile::TempDir, PathBuf) {
    let root = tempfile::tempdir().unwrap();
    let root_path = fs::canonicalize(root.path()).unwrap();
    fs::create_dir_all(root_path.join("project")).unwrap();
    fs::create_dir(root_path.join("outside")).unwrap();
    symlink(root_path.join("outside"), root_path.join("project/.agent")).unwrap();
    symlink(root_path.join("outside"), root_path.join("chosen")).unwrap();
    (root, root_path)
}

#[test]
fn refuses_a_session_folder_reached_through_a_link_in_the_working_directory() {
    let (_root, root) = linked_project();
    let cwd = root.join("project");
    let error = refuse_linked_folder_in(
        "session",
        Path::new(".agent/sessions/linked"),
        Path::new("./.agent/sessions"),
        &cwd,
    )
    .unwrap_err();
    assert_eq!(
        error.to_string(),
        format!(
            "Refusing to use session folder .agent/sessions/linked: {} is a symbolic link.",
            cwd.join(".agent").display()
        )
    );
}

#[test]
fn refuses_a_link_on_the_way_to_the_memory_folder_only_inside_the_working_directory() {
    let (_root, root) = linked_project();
    let cwd = root.join("project");
    let default = Path::new("./.agent/memory");
    let error = refuse_linked_folder_in("memory", default, default, &cwd).unwrap_err();
    assert_eq!(
        error.to_string(),
        format!(
            "Refusing to use memory folder ./.agent/memory: {} is a symbolic link.",
            cwd.join(".agent").display()
        )
    );
    let chosen = root.join("chosen");
    refuse_linked_folder_in("memory", &chosen, &chosen, &cwd).unwrap();
}
