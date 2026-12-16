mod repository;
mod verification;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use clap::Parser;
use serde_json::json;
use strands::agent::{InvokeLimits, InvokeOptions};
use strands::types::StopReason;

use repository::Repository;

// --8<-- [start:reviewer_wiring]
use anyhow::{Context, Result, ensure};
use clap::ValueEnum;
use strands::Agent;
use strands::agent::ModelSource;
use strands::context_manager::ContextManagerStrategy;
use strands::models::bedrock::BedrockModel;
use strands::models::openai::{OpenAIApi, OpenAIClientConfig, OpenAIModel};
use strands::tools::FunctionTool;
use strands_harness::{BuiltinToolName, HarnessAgentOptions, create_harness};

// Ergo's reasoning and response share this per-call output budget.
const MAX_MODEL_OUTPUT_TOKENS: u64 = 8192;

#[derive(Clone, Debug, ValueEnum)]
enum Provider {
    Bedrock,
    Openrouter,
}

fn select_model(provider: Provider, region: String) -> Result<ModelSource> {
    match provider {
        // Bedrock uses the AWS credential chain and a US cross-Region inference profile for Converse.
        Provider::Bedrock => Ok(BedrockModel::builder()
            .model_id("us.amazon.ergo-1.0")
            .region(region)
            .max_tokens(MAX_MODEL_OUTPUT_TOKENS)
            .build()
            .into()),
        Provider::Openrouter => {
            // OpenRouter uses the OpenAI-compatible Chat Completions API with its own endpoint and key.
            let key = std::env::var("OPENROUTER_API_KEY").context("Set OPENROUTER_API_KEY to use OpenRouter")?;
            ensure!(!key.trim().is_empty(), "OPENROUTER_API_KEY must contain a key");
            Ok(OpenAIModel::builder()
                .api(OpenAIApi::Chat)
                .model_id("amazon/ergo-1.0")
                .max_tokens(MAX_MODEL_OUTPUT_TOKENS)
                .api_key(key)
                .client_config(
                    OpenAIClientConfig::builder()
                        .base_url("https://openrouter.ai/api/v1")
                        .build(),
                )
                .build()?
                .into())
        }
    }
}

async fn build_reviewer(
    model: ModelSource,
    tools: impl IntoIterator<Item = FunctionTool>,
    review_prompt: &str,
) -> strands::Result<Agent> {
    // Keep model tools limited to committed repository evidence and the recorded check.
    create_harness(
        HarnessAgentOptions::builder()
            .model(model)
            .system_prompt(review_prompt)
            .tools(tools)
            .builtin_tools(Vec::<BuiltinToolName>::new())
            .builtin_plugins([])
            .background_tasks(false)
            .context_manager(ContextManagerStrategy::Disabled)
            .caching(false)
            .memory(false)
            .session(false)
            .skills(false)
            // The CLI prints the completed report to stdout.
            .printer(false)
            .build(),
    )
    .await
}
// --8<-- [end:reviewer_wiring]

const REVIEW_PROMPT: &str = include_str!("../review-prompt.md");

#[derive(Parser)]
#[command(about = "Review committed changes with Amazon Ergo-1.0")]
struct Args {
    /// Local checkout containing both review refs.
    #[arg(long, default_value = ".")]
    repo: PathBuf,
    /// Base branch, tag, or commit. Review starts at its merge base with head.
    #[arg(long)]
    base: String,
    /// Proposed branch, tag, or commit.
    #[arg(long, default_value = "HEAD")]
    head: String,
    #[arg(long, value_enum, default_value = "bedrock")]
    provider: Provider,
    /// Source Region for the US Amazon Bedrock inference profile.
    #[arg(long, default_value = "us-east-1")]
    region: String,
    /// The proposed behavior or acceptance criteria to verify.
    #[arg(long)]
    instructions: Option<String>,
    /// Print local review inputs and verification evidence without calling a model.
    #[arg(long)]
    dry_run: bool,
    /// Time limit for the optional local check.
    #[arg(long, default_value_t = 300, value_parser = clap::value_parser!(u64).range(1..))]
    check_timeout_seconds: u64,
    /// Optional executable and arguments to run on the proposed commit.
    #[arg(last = true)]
    check: Vec<String>,
}

#[tokio::main]
async fn main() -> Result<()> {
    let args = Args::parse();
    let repository = Arc::new(Repository::open(&args.repo, &args.base, &args.head)?);
    let model = if args.dry_run {
        None
    } else {
        Some(select_model(args.provider, args.region)?)
    };
    // A dry run still executes the chosen check and includes its result in the JSON output.
    let verification = verification::run(
        &repository,
        &args.check,
        Duration::from_secs(args.check_timeout_seconds),
    )
    .await?;

    let Some(model) = model else {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "base": repository.base(),
                "head": repository.head(),
                "changed_files": repository.changed_files(),
                "verification": verification,
            }))?
        );
        return Ok(());
    };

    let prompt = match args.instructions {
        Some(instructions) => format!("Review the proposed commit. Operator acceptance criteria:\n{instructions}"),
        None => "Review the proposed commit.".to_owned(),
    };
    let tools = repository::tools(repository, verification);
    let mut reviewer = build_reviewer(model, tools, REVIEW_PROMPT).await?;
    // Bound review effort when a large change requires many tool calls.
    let result = reviewer
        .invoke_with(
            prompt,
            InvokeOptions::builder()
                .limits(InvokeLimits {
                    turns: Some(40),
                    total_tokens: Some(250_000),
                    ..Default::default()
                })
                .build(),
        )
        .await;
    reviewer.shutdown().await?;
    let result = result?;
    if result.stop_reason() != StopReason::EndTurn {
        println!(
            "**Incomplete review.** The agent stopped with {:?}.\n",
            result.stop_reason()
        );
    }
    let report = result.to_string();
    ensure!(!report.trim().is_empty(), "The reviewer returned no report");
    println!("{report}");
    ensure!(
        result.stop_reason() == StopReason::EndTurn,
        "Review ended before completion"
    );
    Ok(())
}
