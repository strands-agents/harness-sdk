use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use serde::Serialize;
use tokio::process::Child;
#[cfg(unix)]
use tokio::signal::unix::{Signal, SignalKind, signal};

use crate::repository::{Repository, git_command};

const LOG_TAIL_BYTES: u64 = 12_000;
#[cfg(unix)]
const INTERRUPT_EXIT_CODE: i32 = 130;

#[derive(Clone, Serialize)]
#[serde(rename_all = "snake_case")]
enum Outcome {
    NotRequested,
    Passed,
    Failed,
    CouldNotStart,
    TimedOut,
}

#[derive(Clone, Serialize)]
pub struct Verification {
    command: Vec<String>,
    outcome: Outcome,
    exit_code: Option<i32>,
    stdout_tail: String,
    stderr_tail: String,
    execution_detail: Option<String>,
}

pub async fn run(repository: &Repository, check: &[String], timeout: Duration) -> Result<Verification> {
    let mut verification = Verification {
        command: check.to_vec(),
        outcome: Outcome::NotRequested,
        exit_code: None,
        stdout_tail: String::new(),
        stderr_tail: String::new(),
        execution_detail: None,
    };
    let Some((program, arguments)) = check.split_first() else {
        return Ok(verification);
    };

    // Give the check its own checkout at the exact commit the reviewer reads.
    let scratch = tempfile::tempdir().context("Create the verification directory")?;
    let checkout = scratch.path().join("checkout");
    if let Err(error) = checkout_head(repository, &checkout) {
        verification.outcome = Outcome::CouldNotStart;
        verification.execution_detail = Some(format!("{error:#}"));
        return Ok(verification);
    }

    // Capture streams on disk and load only their tails into the review evidence.
    let stdout = scratch.path().join("stdout");
    let stderr = scratch.path().join("stderr");
    let mut command = tokio::process::Command::new(program);
    command
        .args(arguments)
        .current_dir(&checkout)
        .stdin(Stdio::null())
        .stdout(File::create(&stdout)?)
        .stderr(File::create(&stderr)?)
        .kill_on_drop(true)
        .env_clear();
    // A separate Unix process group lets the timeout stop build and test children too.
    #[cfg(unix)]
    command.process_group(0);
    // Allow toolchain discovery while keeping provider credential variables out of the child environment.
    for name in [
        "PATH",
        "HOME",
        "TMPDIR",
        "CARGO_HOME",
        "RUSTUP_HOME",
        "USERPROFILE",
        "SystemRoot",
    ] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    #[cfg(unix)]
    let mut interrupt = signal(SignalKind::interrupt()).context("Listen for verification interrupts")?;
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            #[cfg(unix)]
            exit_on_interrupt(interrupt);
            verification.outcome = Outcome::CouldNotStart;
            verification.execution_detail = Some(error.to_string());
            return Ok(verification);
        }
    };
    #[cfg(unix)]
    let result = tokio::select! {
        biased;
        _ = interrupt.recv() => {
            terminate_check(&mut child).await.context("Terminate the interrupted verification command")?;
            drop(scratch);
            std::process::exit(INTERRUPT_EXIT_CODE);
        }
        result = tokio::time::timeout(timeout, child.wait()) => result,
    };
    #[cfg(not(unix))]
    let result = tokio::time::timeout(timeout, child.wait()).await;
    match result {
        Ok(status) => {
            let status = status?;
            verification.outcome = if status.success() {
                Outcome::Passed
            } else {
                Outcome::Failed
            };
            verification.exit_code = status.code();
            if verification.exit_code.is_none() {
                verification.execution_detail = Some(status.to_string());
            }
        }
        Err(_) => {
            terminate_check(&mut child)
                .await
                .context("Terminate the timed-out verification command")?;
            verification.outcome = Outcome::TimedOut;
            verification.execution_detail = Some(format!("Timed out after {} seconds", timeout.as_secs()));
        }
    }
    #[cfg(unix)]
    exit_on_interrupt(interrupt);
    verification.stdout_tail = log_tail(&stdout)?;
    verification.stderr_tail = log_tail(&stderr)?;
    Ok(verification)
}

#[cfg(unix)]
fn exit_on_interrupt(mut interrupt: Signal) {
    // Tokio keeps its signal handler installed, so later Ctrl+C still needs an exit path.
    tokio::spawn(async move {
        if interrupt.recv().await.is_some() {
            std::process::exit(INTERRUPT_EXIT_CODE);
        }
    });
}

#[cfg(unix)]
async fn terminate_check(child: &mut Child) -> Result<()> {
    use rustix::io::Errno;
    use rustix::process::{Pid, Signal, kill_process_group};

    let pid = child.id().context("Read the check process ID")?;
    let group = Pid::from_raw(pid.try_into()?).context("Read the check process group")?;
    match kill_process_group(group, Signal::KILL) {
        Ok(()) | Err(Errno::SRCH) => {}
        Err(error) => return Err(error.into()),
    }
    child.wait().await?;
    Ok(())
}

#[cfg(not(unix))]
async fn terminate_check(child: &mut Child) -> Result<()> {
    child.kill().await?;
    Ok(())
}

fn checkout_head(repository: &Repository, checkout: &Path) -> Result<()> {
    git_success(
        git_command(repository.root())
            .args(["clone", "--quiet", "--shared", "--no-checkout", "--"])
            .arg(repository.root())
            .arg(checkout),
        "Clone repository for verification",
    )?;
    git_success(
        git_command(checkout).args(["checkout", "--quiet", "--detach", repository.head()]),
        "Check out the proposed commit for verification",
    )
}

fn git_success(command: &mut Command, operation: &str) -> Result<()> {
    let output = command.output().with_context(|| operation.to_owned())?;
    ensure!(
        output.status.success(),
        "{operation}: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(())
}

fn log_tail(path: &Path) -> Result<String> {
    let mut file = File::open(path)?;
    let start = file.metadata()?.len().saturating_sub(LOG_TAIL_BYTES);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(LOG_TAIL_BYTES).read_to_end(&mut bytes)?;
    let tail = String::from_utf8_lossy(&bytes);
    Ok(if start == 0 {
        tail.into_owned()
    } else {
        format!("[earlier output omitted]\n{tail}")
    })
}
