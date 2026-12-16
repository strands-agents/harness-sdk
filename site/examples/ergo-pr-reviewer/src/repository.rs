use std::fmt::Write;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

use anyhow::{Context, Result, ensure};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use strands::tools::{FunctionTool, ToolError};

use crate::verification::Verification;

const FILE_PAGE_SIZE: usize = 100;
const EXCERPT_LINES: usize = 120;
const LINE_CHAR_LIMIT: usize = 600;
const FILE_BYTE_LIMIT: u64 = 2 * 1024 * 1024;

pub struct Repository {
    root: PathBuf,
    base: String,
    head: String,
    changed_files: Vec<ChangedFile>,
}

#[derive(Serialize)]
pub struct ChangedFile {
    status: String,
    path: String,
}

#[derive(Deserialize, JsonSchema)]
struct FilePage {
    /// Zero-based offset. Start at zero, then use next_start_offset if present.
    #[serde(default)]
    start_offset: usize,
}

#[derive(Serialize)]
struct ChangedFiles<'a> {
    merge_base: &'a str,
    head: &'a str,
    files: &'a [ChangedFile],
    next_start_offset: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
struct DiffRequest {
    /// Exact path from list_changed_files.
    path: String,
    /// One-based line number within the diff output. Omit for the first page.
    start_line: Option<usize>,
}

#[derive(Default, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
enum Revision {
    Base,
    #[default]
    Head,
}

#[derive(Deserialize, JsonSchema)]
struct FileRequest {
    /// Exact, repository-relative path to a tracked text file.
    path: String,
    /// The proposed commit (head) or the merge base (base). Defaults to head.
    #[serde(default)]
    revision: Revision,
    /// One-based source line. Omit for the first page.
    start_line: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
struct SearchRequest {
    /// Literal single-line source text, such as a function name.
    query: String,
    /// The proposed commit (head) or the merge base (base). Defaults to head.
    #[serde(default)]
    revision: Revision,
    /// One-based index into the matching lines. Omit for the first page.
    start_line: Option<usize>,
}

#[derive(Serialize)]
struct Excerpt {
    text: String,
    next_start_line: Option<usize>,
    contains_truncated_lines: bool,
}

impl Repository {
    pub fn open(path: &Path, base: &str, head: &str) -> Result<Self> {
        let top_level = git_text(path, &["rev-parse", "--show-toplevel"])?;
        let root = fs::canonicalize(top_level.trim_end_matches('\n')).context("Resolve the repository root")?;
        // Pin both refs so follow-up tool calls keep reading the same change.
        let base = resolve_commit(&root, base)?;
        let head = resolve_commit(&root, head)?;
        let base = git_text(&root, &["merge-base", &base, &head])
            .context("Find a common ancestor between base and head")?
            .trim()
            .to_owned();

        let records = git_text(
            &root,
            &[
                "diff",
                "--no-ext-diff",
                "--no-renames",
                "--name-status",
                "-z",
                &base,
                &head,
                "--",
            ],
        )?;
        let mut records = records.split_terminator('\0');
        let mut changed_files = Vec::new();
        while let Some(status) = records.next() {
            let path = records.next().context("Git returned an incomplete change record")?;
            changed_files.push(ChangedFile {
                status: status.to_owned(),
                path: path.to_owned(),
            });
        }
        Ok(Self {
            root,
            base,
            head,
            changed_files,
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn base(&self) -> &str {
        &self.base
    }

    pub fn head(&self) -> &str {
        &self.head
    }

    pub fn changed_files(&self) -> &[ChangedFile] {
        &self.changed_files
    }

    fn list_changed_files(&self, input: FilePage) -> Result<serde_json::Value> {
        let start = input.start_offset.min(self.changed_files.len());
        let end = (start + FILE_PAGE_SIZE).min(self.changed_files.len());
        Ok(serde_json::to_value(ChangedFiles {
            merge_base: &self.base,
            head: &self.head,
            files: &self.changed_files[start..end],
            next_start_offset: (end < self.changed_files.len()).then_some(end),
        })?)
    }

    fn read_diff(&self, input: DiffRequest) -> Result<serde_json::Value> {
        ensure!(
            self.changed_files.iter().any(|file| file.path == input.path),
            "Choose an exact changed path from list_changed_files"
        );
        let diff = git_text(
            &self.root,
            &[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--no-renames",
                "--no-color",
                &self.base,
                &self.head,
                "--",
                &input.path,
            ],
        )?;
        Ok(serde_json::to_value(excerpt(&diff, input.start_line, false)?)?)
    }

    fn read_file(&self, input: FileRequest) -> Result<serde_json::Value> {
        ensure!(
            !input.path.is_empty()
                && Path::new(&input.path)
                    .components()
                    .all(|part| matches!(part, Component::Normal(_))),
            "Use a repository-relative path inside the committed tree"
        );
        let revision = self.revision(input.revision);
        // Read the committed blob so local edits stay out of the review evidence.
        let object = format!("{revision}:{}", input.path);
        let size: u64 = git_text(&self.root, &["cat-file", "-s", &object])?.trim().parse()?;
        ensure!(size <= FILE_BYTE_LIMIT, "File exceeds the 2 MiB review limit");
        let content = git_text(&self.root, &["cat-file", "blob", &object])?;
        ensure!(!content.contains('\0'), "File is binary");
        Ok(serde_json::to_value(excerpt(&content, input.start_line, true)?)?)
    }

    fn search_source(&self, input: SearchRequest) -> Result<serde_json::Value> {
        ensure!(
            !input.query.trim().is_empty() && !input.query.contains(['\r', '\n', '\0']) && input.query.len() <= 200,
            "Use a nonempty single-line query of at most 200 bytes"
        );
        let revision = self.revision(input.revision);
        let output = git_command(&self.root)
            .args(["grep", "-nI", "-F", "--no-color", "-e", &input.query, revision, "--"])
            .output()
            .context("Search committed source with Git")?;
        ensure!(
            output.status.success() || output.status.code() == Some(1),
            "Git grep failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
        let matches = String::from_utf8_lossy(&output.stdout);
        Ok(serde_json::to_value(excerpt(&matches, input.start_line, false)?)?)
    }

    fn revision(&self, revision: Revision) -> &str {
        match revision {
            Revision::Base => &self.base,
            Revision::Head => &self.head,
        }
    }
}

pub fn tools(repository: Arc<Repository>, verification: Verification) -> [FunctionTool; 5] {
    [
        repository_tool(
            "list_changed_files",
            "List changed paths from the merge base to the proposed commit. Status A is added, D is deleted, M is modified. Follow next_start_offset for subsequent pages.",
            Arc::clone(&repository),
            Repository::list_changed_files,
        ),
        repository_tool(
            "read_diff",
            "Read one changed path's unified diff. Follow next_start_line for subsequent pages.",
            Arc::clone(&repository),
            Repository::read_diff,
        ),
        repository_tool(
            "read_file",
            "Read numbered lines from a committed text file, including unchanged context. Follow next_start_line for subsequent pages.",
            Arc::clone(&repository),
            Repository::read_file,
        ),
        repository_tool(
            "search_source",
            "Find a literal name or phrase in committed source and tests. Returns paths and source line numbers. Follow next_start_line for subsequent pages.",
            repository,
            Repository::search_source,
        ),
        FunctionTool::builder(
            "verification_result",
            "Read the command, exit status, and captured output of the operator's local check, or see that no check was requested.",
        )
        .callback(move |_, _| {
            let verification = verification.clone();
            async move { serde_json::to_value(verification).map_err(ToolError::new) }
        }),
    ]
}

fn repository_tool<I>(
    name: &str,
    description: &str,
    repository: Arc<Repository>,
    handler: fn(&Repository, I) -> Result<serde_json::Value>,
) -> FunctionTool
where
    I: DeserializeOwned + JsonSchema + Send + 'static,
{
    FunctionTool::builder(name, description)
        .input_schema_for::<I>()
        .callback(move |input, _| {
            let repository = Arc::clone(&repository);
            async move {
                let input = serde_json::from_value(input).map_err(ToolError::new)?;
                // Git subprocesses are synchronous, so run them off the async worker threads.
                tokio::task::spawn_blocking(move || handler(&repository, input))
                    .await
                    .map_err(ToolError::new)?
                    .map_err(|error| ToolError::msg(format_args!("{error:#}")))
            }
        })
}

fn excerpt(text: &str, start_line: Option<usize>, number_lines: bool) -> Result<Excerpt> {
    // Keep line numbers and page cursors tied to the original input when shortening lines.
    let start = start_line
        .unwrap_or(1)
        .checked_sub(1)
        .context("start_line must be positive")?;
    let mut lines = text.lines().enumerate().skip(start);
    let mut text = String::new();
    let mut contains_truncated_lines = false;
    for (line_number, line) in lines.by_ref().take(EXCERPT_LINES) {
        if number_lines {
            write!(text, "{}: ", line_number + 1)?;
        }
        let mut chars = line.chars();
        text.extend(chars.by_ref().take(LINE_CHAR_LIMIT));
        if chars.next().is_some() {
            text.push_str(" [line truncated]");
            contains_truncated_lines = true;
        }
        text.push('\n');
    }
    Ok(Excerpt {
        text,
        next_start_line: lines.next().map(|(line, _)| line + 1),
        contains_truncated_lines,
    })
}

fn resolve_commit(repo: &Path, reference: &str) -> Result<String> {
    let commit = git_text(
        repo,
        &[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{reference}^{{commit}}"),
        ],
    )
    .with_context(|| format!("Resolve {reference} to a commit"))?;
    Ok(commit.trim().to_owned())
}

pub fn git_command(repo: &Path) -> Command {
    let mut command = Command::new("git");
    command
        .arg("-C")
        .arg(repo)
        .args(["--literal-pathspecs", "-c", "core.hooksPath=/dev/null"]);
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ] {
        command.env_remove(key);
    }
    command
}

fn git_text(repo: &Path, args: &[&str]) -> Result<String> {
    let output = git_command(repo).args(args).output().context("Run Git")?;
    ensure!(
        output.status.success(),
        "Git {} failed: {}",
        args[0],
        String::from_utf8_lossy(&output.stderr).trim()
    );
    String::from_utf8(output.stdout).context("Git output is not UTF-8 text")
}
