//! Tests for [`StrandsShellSandbox`]. No strands-ts spec covers it: the sandbox exists in Rust only.

use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::StreamExt;
use serde_json::json;
use strands_shell::{Shell, ShellBuilder};

use super::StrandsShellSandbox;
use crate::cancel::{CancelHandle, CancelOptions};
use crate::error::Error;
use crate::sandbox::{ExecuteOptions, ExecutionResult, ExecutionStreamItem, Sandbox, StreamChunk, StreamType};
use crate::vended_tools::test_support::{agent_with_sandbox, ok_json, ok_text};
use crate::vended_tools::{read, shell, write};

async fn sandbox() -> StrandsShellSandbox {
    built(Shell::builder()).await
}

async fn built(builder: ShellBuilder) -> StrandsShellSandbox {
    StrandsShellSandbox::new(builder).await.unwrap()
}

async fn run(sandbox: &StrandsShellSandbox, command: &str) -> ExecutionResult {
    sandbox.execute(command, ExecuteOptions::default()).await.unwrap()
}

fn with_timeout(timeout: Duration) -> ExecuteOptions {
    ExecuteOptions {
        timeout: Some(timeout),
        ..ExecuteOptions::default()
    }
}

#[tokio::test]
async fn runs_a_pipeline_of_the_shell_s_own_commands() {
    let result = run(&sandbox().await, "printf 'b\\na\\nb\\n' | sort | uniq -c | tr -s ' '").await;
    assert_eq!(result, ExecutionResult::new(0, " 1 a\n 2 b\n", ""));
}

#[tokio::test]
async fn returns_a_non_zero_exit_code_as_a_result() {
    let result = run(&sandbox().await, "echo oops >&2; exit 3").await;
    assert_eq!(result, ExecutionResult::new(3, "", "oops\n"));
}

#[tokio::test]
async fn streams_stdout_and_stderr_before_the_result() {
    let sandbox = sandbox().await;
    let items: Vec<ExecutionStreamItem> = sandbox
        .execute_streaming("echo out; echo err >&2", ExecuteOptions::default())
        .map(Result::unwrap)
        .collect()
        .await;
    assert_eq!(
        items,
        [
            StreamChunk::new("out\n", StreamType::Stdout).into(),
            StreamChunk::new("err\n", StreamType::Stderr).into(),
            ExecutionResult::new(0, "out\n", "err\n").into(),
        ]
    );
}

#[tokio::test]
async fn starts_every_command_from_the_state_the_shell_was_built_with() {
    let sandbox = built(Shell::builder().env("GREETING", "hi")).await;
    run(&sandbox, "cd /tmp && export LEFT=over && greet() { echo hey; }").await;
    let result = run(
        &sandbox,
        "echo \"$PWD [$LEFT] $GREETING\"; command -v greet || echo no-greet",
    )
    .await;
    assert_eq!(result.stdout, "/home/lash [] hi\nno-greet\n");
}

#[tokio::test]
async fn shares_files_between_commands_and_the_file_operations() {
    let sandbox = sandbox().await;
    run(&sandbox, "mkdir -p /tmp/work && echo one > /tmp/work/a.txt").await;
    assert_eq!(sandbox.read_text("/tmp/work/a.txt").await.unwrap(), "one\n");

    sandbox.write_file("/tmp/work/sub/b.txt", b"two").await.unwrap();
    assert_eq!(run(&sandbox, "cat /tmp/work/sub/b.txt").await.stdout, "two");

    let entries: Vec<(String, Option<bool>)> = sandbox
        .list_files("/tmp/work")
        .await
        .unwrap()
        .into_iter()
        .map(|entry| (entry.name, entry.is_dir))
        .collect();
    assert_eq!(
        entries,
        [("a.txt".to_owned(), Some(false)), ("sub".to_owned(), Some(true))]
    );

    sandbox.remove_file("/tmp/work/a.txt").await.unwrap();
    assert_eq!(run(&sandbox, "test -e /tmp/work/a.txt").await.exit_code, 1);
}

#[tokio::test]
async fn applies_the_working_directory_and_environment_of_the_call() {
    let options = ExecuteOptions::builder()
        .cwd("/tmp")
        .env([("SPACED", "bar baz"), ("QUOTED", "it's $HOME")])
        .build();
    let result = sandbox()
        .await
        .execute("pwd; echo \"$SPACED|$QUOTED\"", options)
        .await
        .unwrap();
    assert_eq!(result.stdout, "/tmp\nbar baz|it's $HOME\n");
}

#[tokio::test]
async fn does_not_run_the_command_when_the_working_directory_is_missing() {
    let options = ExecuteOptions::builder().cwd("/missing").build();
    let result = sandbox().await.execute("echo ran", options).await.unwrap();
    assert_ne!(result.exit_code, 0);
    assert_eq!(result.stdout, "");
}

#[tokio::test]
async fn rejects_an_invalid_environment_variable_name() {
    let options = ExecuteOptions::builder().env([("1BAD", "x")]).build();
    let error = sandbox().await.execute("true", options).await.unwrap_err();
    assert_eq!(error.to_string(), "Invalid environment variable name: 1BAD");
}

#[tokio::test]
async fn times_out_with_the_output_written_so_far_and_stays_usable() {
    let sandbox = sandbox().await;
    let error = sandbox
        .execute(
            "echo before; sleep 5; echo after",
            with_timeout(Duration::from_millis(200)),
        )
        .await
        .unwrap_err();
    let Error::SandboxTimeout(timeout) = error else {
        panic!("expected a timeout, got {error:?}");
    };
    assert_eq!(timeout.seconds, 0.2);
    assert_eq!(timeout.stdout, "before\n");
    assert_eq!(run(&sandbox, "echo after").await.stdout, "after\n");
}

#[tokio::test]
async fn stops_at_the_builder_timeout_when_it_is_earlier_than_the_call_s() {
    let sandbox = built(Shell::builder().timeout(Duration::from_millis(200))).await;
    let error = sandbox
        .execute("sleep 5", with_timeout(Duration::from_secs(30)))
        .await
        .unwrap_err();
    let Error::SandboxTimeout(timeout) = error else {
        panic!("expected a timeout, got {error:?}");
    };
    assert_eq!(timeout.seconds, 0.2);
}

#[tokio::test]
async fn aborts_a_running_command_when_the_signal_fires() {
    let sandbox = sandbox().await;
    let handle = CancelHandle::new();
    let options = ExecuteOptions {
        signal: Some(handle.signal()),
        ..ExecuteOptions::default()
    };
    let started = Instant::now();
    let execution = sandbox.execute("sleep 5", options);
    let cancel = async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        handle.cancel(CancelOptions::default());
    };
    let (result, ()) = tokio::join!(execution, cancel);
    assert!(matches!(result, Err(Error::SandboxAbort(_))), "{result:?}");
    assert!(started.elapsed() < Duration::from_secs(4));
    assert_eq!(run(&sandbox, "echo still-here").await.stdout, "still-here\n");
}

#[tokio::test]
async fn does_not_run_a_command_whose_signal_already_fired() {
    let sandbox = sandbox().await;
    let handle = CancelHandle::new();
    handle.cancel(CancelOptions::default());
    let options = ExecuteOptions {
        signal: Some(handle.signal()),
        ..ExecuteOptions::default()
    };
    let result = sandbox.execute("touch /tmp/ran", options).await;
    assert!(matches!(result, Err(Error::SandboxAbort(_))), "{result:?}");
    assert_eq!(run(&sandbox, "test -e /tmp/ran").await.exit_code, 1);
}

#[tokio::test]
async fn runs_lua_code_and_reports_a_missing_interpreter_as_exit_code_127() {
    let sandbox = sandbox().await;
    let lua = sandbox
        .execute_code("print(6 * 7)", "lua", ExecuteOptions::default())
        .await
        .unwrap();
    assert_eq!((lua.exit_code, lua.stdout.as_str()), (0, "42\n"));
    let python = sandbox
        .execute_code("print(1)", "python3", ExecuteOptions::default())
        .await
        .unwrap();
    assert_eq!(python.exit_code, 127);
    let error = sandbox
        .execute_code("print(1)", "lua; rm -rf /", ExecuteOptions::default())
        .await
        .unwrap_err();
    assert_eq!(
        error.to_string(),
        "language parameter contains invalid characters: lua; rm -rf /"
    );
}

#[tokio::test]
async fn reports_typed_errors_for_missing_paths_and_directories() {
    let sandbox = sandbox().await;
    run(&sandbox, "echo x > /tmp/file.txt").await;
    for (path, expected) in [
        ("/tmp/missing.txt", "Path not found: /tmp/missing.txt"),
        ("/tmp/file.txt/child.txt", "Path not found: /tmp/file.txt/child.txt"),
        ("/tmp", "Is a directory: /tmp"),
    ] {
        let error = sandbox.read_file(path).await.unwrap_err();
        assert_eq!(error.to_string(), expected, "read_file {path}");
    }
    for path in ["/tmp/missing", "/tmp/file.txt"] {
        let error = sandbox.list_files(path).await.unwrap_err();
        assert_eq!(
            error.to_string(),
            format!("Path not found: {path}"),
            "list_files {path}"
        );
    }
    assert!(sandbox.remove_file("/tmp/missing.txt").await.is_err());
}

#[tokio::test]
async fn keeps_writes_to_a_copy_bind_off_the_host_and_lets_a_direct_bind_reach_it() {
    let copied = tempfile::tempdir().unwrap();
    let direct = tempfile::tempdir().unwrap();
    std::fs::write(copied.path().join("notes.txt"), "original\n").unwrap();
    let sandbox = built(
        Shell::builder()
            .bind(copied.path().to_string_lossy(), "/workspace")
            .bind_direct(direct.path().to_string_lossy(), "/output"),
    )
    .await;
    let result = run(
        &sandbox,
        "cat /workspace/notes.txt; echo changed > /workspace/notes.txt; echo kept > /output/result.txt",
    )
    .await;
    assert_eq!(result.stdout, "original\n");
    assert_eq!(sandbox.read_text("/workspace/notes.txt").await.unwrap(), "changed\n");
    assert_eq!(
        std::fs::read_to_string(copied.path().join("notes.txt")).unwrap(),
        "original\n"
    );
    assert_eq!(
        std::fs::read_to_string(direct.path().join("result.txt")).unwrap(),
        "kept\n"
    );
}

#[tokio::test]
async fn sees_no_host_path_it_was_not_given() {
    let result = run(&sandbox().await, "cat /etc/passwd").await;
    assert_ne!(result.exit_code, 0);
    assert_eq!(result.stdout, "");
}

#[tokio::test]
async fn refuses_curl_to_the_cloud_metadata_address() {
    let result = run(&sandbox().await, "curl -sS http://169.254.169.254/latest/meta-data/").await;
    assert_ne!(result.exit_code, 0);
    assert!(result.stderr.contains("access denied"), "{}", result.stderr);
}

#[tokio::test]
async fn fails_to_start_when_a_bind_source_is_missing() {
    let missing = tempfile::tempdir().unwrap().path().join("gone");
    let error = StrandsShellSandbox::new(Shell::builder().bind(missing.to_string_lossy(), "/workspace"))
        .await
        .unwrap_err();
    assert!(error.to_string().contains(&*missing.to_string_lossy()), "{error}");
}

#[tokio::test]
async fn runs_the_vended_shell_write_and_read_tools() {
    let agent = agent_with_sandbox(Arc::new(sandbox().await));
    let shell = shell::make_shell(shell::MakeShellOptions::default()).unwrap();
    assert_eq!(
        ok_json(
            &shell,
            json!({"command": "echo '{\"n\":[20,22]}' | jq '.n | add'"}),
            &agent
        )
        .await,
        json!({"output": "42\n", "error": "", "exit_code": 0})
    );
    ok_text(
        &write::write(),
        json!({"path": "/tmp/answer.txt", "content": "forty-two\n"}),
        &agent,
    )
    .await;
    assert_eq!(
        ok_text(&read::read(), json!({"path": "/tmp/answer.txt"}), &agent).await,
        "     1\tforty-two"
    );
}
