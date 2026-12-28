//! The harness `shell`: the SDK's stateless sandbox shell
//! ([`strands::vended_tools::shell::make_shell`]).

use strands::tools::FunctionTool;
use strands::vended_tools::shell::{MakeShellOptions, make_shell};

/// The harness `shell` built-in (`makeShell(builtinTools.shell)`): the SDK's stateless sandbox
/// shell, whose schema is `command` and `timeout` only. `description` replaces the SDK's default
/// description (`ShellConfig.description`).
///
/// # Errors
///
/// None in practice; [`make_shell`] fails only on an invalid default timeout, which this does
/// not set.
pub fn shell_tool(description: Option<String>) -> strands::Result<FunctionTool> {
    make_shell(MakeShellOptions {
        description,
        ..MakeShellOptions::default()
    })
}

#[cfg(test)]
mod tests;
