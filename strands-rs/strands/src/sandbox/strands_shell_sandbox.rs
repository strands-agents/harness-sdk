//! A sandbox on an in-process Strands Shell.

use std::future::pending;
use std::io;
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use futures::{StreamExt, stream};
use strands_shell::os::Process;
use strands_shell::{Shell, ShellBuilder};
use tokio::sync::{mpsc, oneshot};

use crate::cancel::CancelSignal;
use crate::error::{
    Error, Result, SandboxAbortError, SandboxIsADirectoryError, SandboxPathNotFoundError, SandboxPermissionError,
    SandboxTimeoutError,
};
use crate::sandbox::base::{ExecuteOptions, ExecutionStream};
use crate::sandbox::constants::shell_quote;
use crate::sandbox::posix_shell::{PosixShellSandbox, build_shell_env_prefix};
use crate::sandbox::types::{ExecutionResult, ExecutionStreamItem, FileInfo, StreamChunk, StreamType};

/// How long past its deadline the sandbox waits for a command. The shell stops a command at the
/// deadline itself; this only covers one that never yields to it.
const DEADLINE_GRACE: Duration = Duration::from_secs(1);

/// A sandbox that runs commands and file operations in an in-process
/// [Strands Shell](https://github.com/strands-agents/shell) (`StrandsShellSandbox`).
///
/// Commands run on the shell's own Rust implementations of `grep`, `sed`, `jq`, `curl` and its
/// other commands, without forking a process, over a virtual filesystem. Only the host paths the
/// [`ShellBuilder`] binds exist in it: a copy bind (`bind`) never writes back to the host, a
/// direct bind (`bind_direct`) does. `curl` follows the builder's URL policy and credentials.
///
/// - Every command starts from the state the shell was built with, so variables, functions and
///   the working directory do not carry over between commands. Files do.
/// - A command stops at the earlier of [`ExecuteOptions::timeout`] and the builder's `timeout`,
///   which is 30 seconds unless the builder sets another.
/// - Output reaches the stream when the command ends, and a command stopped through
///   [`ExecuteOptions::signal`] keeps none of it.
/// - Commands and file operations run one at a time, in the order they arrive.
/// - [`execute_code`](crate::sandbox::Sandbox::execute_code) pipes the code into the named
///   interpreter. The shell has `lua` and no other, so any other language exits with code 127.
///
/// Strands Shell checks file and network access inside the agent's process; it is not an
/// OS-level sandbox. Run it in a container or a VM for untrusted or multi-tenant workloads.
///
/// ```
/// use strands::sandbox::strands_shell::Shell;
/// use strands::sandbox::{ExecuteOptions, Sandbox, StrandsShellSandbox};
/// use strands::vended_tools::shell::make_shell;
///
/// # tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
/// # let project = tempfile::tempdir()?;
/// # std::fs::write(project.path().join("notes.txt"), "TODO: ship it\n")?;
/// // A copy of the project at /workspace: what the agent writes there stays out of the host.
/// let shell = Shell::builder().bind(project.path().to_string_lossy(), "/workspace");
/// let sandbox = StrandsShellSandbox::new(shell).await?;
/// let result = sandbox.execute("grep -c TODO /workspace/notes.txt", ExecuteOptions::default()).await?;
/// assert_eq!(result.stdout, "1\n");
///
/// let agent = strands::Agent::builder()
/// #   .model(strands::testing::MockModel::new())
///     .sandbox(sandbox)
///     .tools([make_shell(Default::default())?])
///     .build()?;
/// # Ok::<_, strands::Error>(())
/// # }).unwrap();
/// ```
#[derive(Debug, Clone)]
pub struct StrandsShellSandbox {
    jobs: mpsc::UnboundedSender<Job>,
    timeout: Option<Duration>,
}

impl StrandsShellSandbox {
    /// Builds the shell from `builder` on a thread of its own and starts the sandbox. The thread
    /// ends when the last clone of the sandbox is dropped.
    ///
    /// # Errors
    ///
    /// When the thread cannot start, or the shell cannot be built, for example because a bind
    /// source does not exist.
    pub async fn new(builder: ShellBuilder) -> Result<Self> {
        let (jobs, queue) = mpsc::unbounded_channel();
        let (ready, started) = oneshot::channel();
        std::thread::Builder::new()
            .name("strands-shell".to_owned())
            .spawn(move || serve(builder, queue, ready))?;
        let timeout = started.await.map_err(|_| stopped())??;
        Ok(Self { jobs, timeout })
    }

    async fn call<T>(&self, job: impl FnOnce(oneshot::Sender<T>) -> Job) -> Result<T> {
        let (reply, result) = oneshot::channel();
        self.jobs.send(job(reply)).map_err(|_| stopped())?;
        result.await.map_err(|_| stopped())
    }

    async fn run(&self, command: &str, options: ExecuteOptions) -> Result<ExecutionResult> {
        if options.signal.as_ref().is_some_and(CancelSignal::is_cancelled) {
            return Err(SandboxAbortError::new().into());
        }
        let script = script(command, options.cwd.as_deref(), options.env.as_deref())?;
        let timeout = earlier(options.timeout, self.timeout);
        let deadline = timeout.and_then(|timeout| Instant::now().checked_add(timeout));
        let seconds = timeout.unwrap_or_default().as_secs_f64();
        let executed = self.call(|reply| Job::Execute {
            script,
            deadline,
            reply,
        });
        // Returning from another branch drops the reply channel, which stops the command.
        tokio::select! {
            executed = executed => {
                let executed = executed?;
                if executed.timed_out {
                    return Err(SandboxTimeoutError::new(seconds).with_output(executed.stdout, executed.stderr).into());
                }
                Ok(ExecutionResult::new(executed.exit_code, executed.stdout, executed.stderr))
            }
            () = cancelled(options.signal) => Err(SandboxAbortError::new().into()),
            () = overdue(deadline) => Err(SandboxTimeoutError::new(seconds).into()),
        }
    }
}

#[async_trait]
impl PosixShellSandbox for StrandsShellSandbox {
    fn execute_streaming(&self, command: &str, options: ExecuteOptions) -> ExecutionStream {
        let sandbox = self.clone();
        let command = command.to_owned();
        let items = async move {
            match sandbox.run(&command, options).await {
                Ok(result) => output_items(result),
                Err(error) => vec![Err(error)],
            }
        };
        Box::pin(stream::once(items).flat_map(stream::iter))
    }

    async fn read_file(&self, path: &str) -> Result<Vec<u8>> {
        let owned = path.to_owned();
        self.call(|reply| Job::Read { path: owned, reply })
            .await?
            .map_err(|error| read_error(path, error))
    }

    async fn write_file(&self, path: &str, content: &[u8]) -> Result<()> {
        let path = path.to_owned();
        let content = content.to_vec();
        Ok(self.call(|reply| Job::Write { path, content, reply }).await??)
    }

    async fn remove_file(&self, path: &str) -> Result<()> {
        let path = path.to_owned();
        Ok(self.call(|reply| Job::Remove { path, reply }).await??)
    }

    async fn list_files(&self, path: &str) -> Result<Vec<FileInfo>> {
        let owned = path.to_owned();
        let entries = self
            .call(|reply| Job::List { path: owned, reply })
            .await?
            .map_err(|error| list_error(path, error))?;
        Ok(entries.into_iter().map(file_info).collect())
    }
}

/// What a command produced on the shell's thread.
struct Executed {
    exit_code: i32,
    stdout: String,
    stderr: String,
    timed_out: bool,
}

/// Work for the shell's thread, with the channel its result goes back on.
enum Job {
    Execute {
        script: String,
        deadline: Option<Instant>,
        reply: oneshot::Sender<Executed>,
    },
    Read {
        path: String,
        reply: oneshot::Sender<io::Result<Vec<u8>>>,
    },
    Write {
        path: String,
        content: Vec<u8>,
        reply: oneshot::Sender<io::Result<()>>,
    },
    Remove {
        path: String,
        reply: oneshot::Sender<io::Result<()>>,
    },
    List {
        path: String,
        reply: oneshot::Sender<io::Result<Vec<strands_shell::FileInfo>>>,
    },
}

impl Job {
    async fn run(self, shell: &mut Shell, template: &Process) {
        match self {
            Self::Execute {
                script,
                deadline,
                mut reply,
            } => {
                // The caller can give up while the job waits in the queue.
                if reply.is_closed() {
                    return;
                }
                let executed = tokio::select! {
                    executed = execute(shell, template, &script, deadline) => executed,
                    () = reply.closed() => return,
                };
                let _ = reply.send(executed);
            }
            Self::Read { path, reply } => {
                let _ = reply.send(read(shell, &path).await);
            }
            Self::Write { path, content, reply } => {
                let _ = reply.send(shell.write_file(&path, &content).await);
            }
            Self::Remove { path, reply } => {
                let _ = reply.send(shell.remove_file(&path).await);
            }
            Self::List { path, reply } => {
                let _ = reply.send(shell.list_files(&path).await);
            }
        }
    }
}

/// The shell's thread: builds the shell, reports how that went on `ready`, then runs jobs until
/// every sender is dropped. The shell runs pipeline stages as local tasks, so it needs a
/// current-thread runtime and a `LocalSet` of its own.
fn serve(
    builder: ShellBuilder,
    mut queue: mpsc::UnboundedReceiver<Job>,
    ready: oneshot::Sender<io::Result<Option<Duration>>>,
) {
    let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(error) => {
            let _ = ready.send(Err(error));
            return;
        }
    };
    let local = tokio::task::LocalSet::new();
    local.block_on(&runtime, async move {
        let mut shell = match builder.build() {
            Ok(shell) => shell,
            Err(error) => {
                let _ = ready.send(Err(error));
                return;
            }
        };
        shell.start_mcp().await;
        let template = shell.proc.fork();
        let timeout = shell
            .config()
            .timeout_secs
            .and_then(|secs| Duration::try_from_secs_f64(secs).ok());
        if ready.send(Ok(timeout)).is_err() {
            return;
        }
        while let Some(job) = queue.recv().await {
            job.run(&mut shell, &template).await;
        }
    });
}

/// Runs `script` in a fork of the built shell's process, so it shares the filesystem but none of
/// the state an earlier command left. `Shell::run` would keep that state and replace the
/// deadline with the builder's timeout.
async fn execute(shell: &Shell, template: &Process, script: &str, deadline: Option<Instant>) -> Executed {
    let mut process = template.fork();
    process.deadline = deadline.map(tokio::time::Instant::from_std);
    let (exit_code, stdout, stderr) =
        strands_shell::exec::execute_capture(Arc::clone(shell.kernel()), &mut process, script).await;
    Executed {
        exit_code,
        stdout,
        stderr,
        timed_out: deadline.is_some_and(|deadline| Instant::now() >= deadline),
    }
}

/// Reads a file. The shell reports a directory as invalid input, which a listing tells apart.
async fn read(shell: &mut Shell, path: &str) -> io::Result<Vec<u8>> {
    let error = match shell.read_file(path).await {
        Ok(content) => return Ok(content),
        Err(error) => error,
    };
    if error.kind() == io::ErrorKind::InvalidInput && shell.list_files(path).await.is_ok() {
        return Err(io::Error::new(io::ErrorKind::IsADirectory, error));
    }
    Err(error)
}

fn script(command: &str, cwd: Option<&str>, env: Option<&[(String, String)]>) -> Result<String> {
    let cd = cwd
        .map(|cwd| format!("cd {} && ", shell_quote(cwd)))
        .unwrap_or_default();
    Ok(format!("{cd}{}{command}", build_shell_env_prefix(env)?))
}

fn earlier(first: Option<Duration>, second: Option<Duration>) -> Option<Duration> {
    match (first, second) {
        (Some(first), Some(second)) => Some(first.min(second)),
        (first, second) => first.or(second),
    }
}

async fn cancelled(signal: Option<CancelSignal>) {
    match signal {
        Some(signal) => signal.cancelled().await,
        None => pending().await,
    }
}

async fn overdue(deadline: Option<Instant>) {
    match deadline.and_then(|deadline| deadline.checked_add(DEADLINE_GRACE)) {
        Some(limit) => tokio::time::sleep_until(tokio::time::Instant::from_std(limit)).await,
        None => pending().await,
    }
}

fn output_items(result: ExecutionResult) -> Vec<Result<ExecutionStreamItem>> {
    let chunks = [
        (&result.stdout, StreamType::Stdout),
        (&result.stderr, StreamType::Stderr),
    ];
    let mut items: Vec<Result<ExecutionStreamItem>> = chunks
        .into_iter()
        .filter(|(text, _)| !text.is_empty())
        .map(|(text, stream_type)| Ok(StreamChunk::new(text.clone(), stream_type).into()))
        .collect();
    items.push(Ok(result.into()));
    items
}

fn file_info(entry: strands_shell::FileInfo) -> FileInfo {
    let mut info = FileInfo::new(entry.name);
    info.is_dir = entry.is_dir;
    info.size = entry.size;
    info
}

fn read_error(path: &str, error: io::Error) -> Error {
    match error.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => {
            SandboxPathNotFoundError::new(path).with_source(error).into()
        }
        io::ErrorKind::IsADirectory => SandboxIsADirectoryError::new(path).with_source(error).into(),
        io::ErrorKind::PermissionDenied => SandboxPermissionError::new(path).with_source(error).into(),
        _ => error.into(),
    }
}

fn list_error(path: &str, error: io::Error) -> Error {
    match error.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => {
            SandboxPathNotFoundError::new(path).with_source(error).into()
        }
        _ => error.into(),
    }
}

fn stopped() -> Error {
    Error::other("the strands-shell thread stopped")
}

#[cfg(test)]
mod tests;
