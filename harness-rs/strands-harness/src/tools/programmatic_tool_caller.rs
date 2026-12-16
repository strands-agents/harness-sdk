//! `programmatic_tool_caller`: the SDK's
//! [programmatic tool caller](strands::vended_tools::programmatic_tool_caller) with the harness's
//! description and run timeout, no per-call timeout, and the portable config.

use std::time::Duration;

use serde::{Deserialize, Deserializer, Serialize};
use strands::vended_tools::programmatic_tool_caller as sdk;
/// The harness [`make_programmatic_tool_caller`] fills an absent field with its own default: a
/// 900 s run timeout, no per-call timeout and [`DEFAULT_PROGRAMMATIC_TOOL_CALLER_DESCRIPTION`].
///
/// ```
/// use strands_harness::tools::programmatic_tool_caller::{
///     MakeProgrammaticToolCallerOptions, MakeProgrammaticToolCallerOptionsBuilder,
/// };
///
/// let _builder: MakeProgrammaticToolCallerOptionsBuilder = MakeProgrammaticToolCallerOptions::builder();
/// ```
pub use strands::vended_tools::programmatic_tool_caller::MakeProgrammaticToolCallerOptions;
pub use strands::vended_tools::programmatic_tool_caller::{
    Isolation, MONTY_WORKER_ENV, MONTY_WORKER_VERSION, MakeProgrammaticToolCallerOptionsBuilder,
    ProgrammaticToolCaller, ProgrammaticToolCallerPrintEvent,
};

/// The description shown to the model (`DEFAULT_PROGRAMMATIC_TOOL_CALLER_DESCRIPTION`).
pub const DEFAULT_PROGRAMMATIC_TOOL_CALLER_DESCRIPTION: &str = concat!(
    "Execute Python code that orchestrates the agent's other tools, each exposed as an async function ",
    "taking keyword arguments -- always `await` them, e.g. `result = await read(path=\"/etc/hosts\")`. ",
    "The code runs in an async context, so `await` and `asyncio.gather(...)` work without boilerplate. ",
    "A tool result that is structured content or JSON text (an object or array) arrives parsed, as a ",
    "dict/list; anything else arrives as a string. A tool that fails raises RuntimeError, which you can ",
    "catch. ",
    "Only text sent to `print()` is returned to you: a tool's return value stays in the code's local ",
    "scope unless you print it. A tool whose name is not a valid Python identifier (for example ",
    "`fetch-url` or `ns.fetch`) is also available with those characters replaced by underscores ",
    "(`fetch_url`, `ns_fetch`). The code runs in a sandboxed Python subset: `asyncio`, `json`, `re`, ",
    "`math`, `datetime`, `collections`, `itertools`, `functools`, `dataclasses`, `typing`, `base64` ",
    "are importable; filesystem, network, and subprocess access do not exist -- use the agent's tools ",
    "for those. Generators (`yield`), class inheritance, `match`, and `del` are not supported. Use this ",
    "to chain, loop over, filter, or parallelize tool calls in a single turn instead of one tool call ",
    "per model round-trip, keeping large intermediate results out of the conversation."
);

/// The wall-clock ceiling for a run, tool calls included, when none is configured.
pub const DEFAULT_PROGRAMMATIC_TOOL_CALLER_TIMEOUT: Duration = Duration::from_secs(900);

/// The portable `builtinTools.programmatic_tool_caller` config (`ProgrammaticToolCallerConfig`).
///
/// ```
/// use strands_harness::tools::programmatic_tool_caller::ProgrammaticToolCallerConfig;
///
/// let config: ProgrammaticToolCallerConfig = serde_json::from_str(r#"{"allowedTools": ["read"], "timeout": null}"#)?;
/// assert_eq!(config.allowed_tools, Some(vec!["read".to_owned()]));
/// assert_eq!(config.timeout, Some(None));
/// # Ok::<(), serde_json::Error>(())
/// ```
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, bon::Builder)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProgrammaticToolCallerConfig {
    /// Names of the agent's other tools the code may call; `None` (or JSON `null`) for all of
    /// them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_tools: Option<Vec<String>>,
    /// Wall-clock bound in seconds for one run, tool calls included: `None` (absent) for the
    /// default of 900, `Some(None)` (JSON `null`) for no bound.
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub timeout: Option<Option<f64>>,
}

fn present<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Builds the tool from the portable config: the timeout is in seconds, and a negative or
/// non-finite one ends every run at once.
///
/// ```
/// use strands_harness::tools::programmatic_tool_caller::{ProgrammaticToolCallerConfig, programmatic_tool_caller};
///
/// let caller = programmatic_tool_caller(ProgrammaticToolCallerConfig::default());
/// let agent = strands::Agent::builder().tools([caller]).printer(false).build()?;
/// assert!(agent.tool_registry().get("programmatic_tool_caller").is_some());
/// # Ok::<(), strands::Error>(())
/// ```
#[must_use]
pub fn programmatic_tool_caller(config: ProgrammaticToolCallerConfig) -> ProgrammaticToolCaller {
    let timeout = config
        .timeout
        .map(|timeout| timeout.map(|seconds| Duration::try_from_secs_f64(seconds).unwrap_or(Duration::ZERO)));
    make_programmatic_tool_caller(MakeProgrammaticToolCallerOptions {
        allowed_tools: config.allowed_tools,
        timeout,
        ..MakeProgrammaticToolCallerOptions::default()
    })
}

/// Creates a programmatic tool caller with the harness defaults: [`DEFAULT_PROGRAMMATIC_TOOL_CALLER_DESCRIPTION`],
/// [`DEFAULT_PROGRAMMATIC_TOOL_CALLER_TIMEOUT`] and no per-call timeout.
///
/// ```
/// use std::time::Duration;
/// use strands::Tool;
/// use strands_harness::tools::programmatic_tool_caller::{
///     Isolation, MakeProgrammaticToolCallerOptions, make_programmatic_tool_caller,
/// };
///
/// let caller = make_programmatic_tool_caller(
///     MakeProgrammaticToolCallerOptions::builder()
///         .name("run_code")
///         .allowed_tools(vec!["read".to_owned()])
///         .timeout(Some(Duration::from_secs(60)))
///         .isolation(Isolation::InProcess)
///         .build(),
/// );
/// assert_eq!(caller.name(), "run_code");
/// ```
#[must_use]
pub fn make_programmatic_tool_caller(mut options: MakeProgrammaticToolCallerOptions) -> ProgrammaticToolCaller {
    options
        .description
        .get_or_insert_with(|| DEFAULT_PROGRAMMATIC_TOOL_CALLER_DESCRIPTION.to_owned());
    options
        .timeout
        .get_or_insert(Some(DEFAULT_PROGRAMMATIC_TOOL_CALLER_TIMEOUT));
    options.tool_timeout.get_or_insert(None);
    sdk::make_programmatic_tool_caller(options)
}

#[cfg(test)]
mod tests;
