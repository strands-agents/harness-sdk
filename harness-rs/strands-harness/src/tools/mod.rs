//! Harness-authored tools.
//!
//! Thin tools that fill gaps in the SDK's vended set: the harness `read`, `write` and `edit`
//! ([`file_tools`]), [`web_fetch`] and the Exa-backed [`web_search`]. `shell` is the SDK's
//! sandbox shell ([`file_tools::shell_tool`]), `subagent` is the SDK's subagent tool with the
//! harness's presets and description, and [`programmatic_tool_caller`] is the SDK's with the
//! harness's defaults.

pub mod file_tools;
pub mod programmatic_tool_caller;
pub mod web_fetch;
pub mod web_search;

#[cfg(test)]
mod conformance_tests;
