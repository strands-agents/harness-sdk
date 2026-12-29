//! Harness-authored tools.
//!
//! Thin tools that fill gaps in the SDK's vended set: [`web_fetch`], the Exa-backed
//! [`web_search`] and the Monty-backed [`programmatic_tool_caller`]. `shell` is the SDK's sandbox
//! shell ([`shell::shell_tool`]), `read`, `write` and `edit` are the SDK's vended file tools, and
//! `subagent` is the SDK's subagent tool with the harness's presets and description.

pub mod programmatic_tool_caller;
pub mod shell;
pub mod web_fetch;
pub mod web_search;

#[cfg(test)]
mod conformance_tests;
