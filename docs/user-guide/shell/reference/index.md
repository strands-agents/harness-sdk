This page is the single index to everything you can look up about Strands Shell: the command-line interface, the Python and Node.js API, the command inventory, the configuration and TOML schema, and the MCP server tools. Each section summarizes a surface and links to its detailed home. For how the sandbox holds up and where it stops, see the [security model](/docs/user-guide/shell/security/index.md).

## Command-line interface

The `strands-shell` executable ships the shell as a command-line tool. Install it with `pip install strands-shell`, or run it without installing via `uvx strands-shell`; the Node.js package is `@strands-agents/shell`.

### Options and subcommands

The binary accepts these top-level options:

| Option | Description |
| --- | --- |
| `--config <path>` | Load a [TOML config file](/docs/user-guide/shell/configuration/index.md#toml-configuration) for binds, credentials, the network allowlist, and limits. Applies to the `--mcp`, `-c`, and interactive paths. |
| `-c <command>` | Run a single command string, then exit. Stdin is not connected to commands under `-c`; use an in-shell pipe instead. |
| `--mcp` | Run as an [MCP server](/docs/user-guide/shell/mcp-server/index.md) over stdio. |
| `-V`, `--version` | Print the version and exit. |
| `-h`, `--help` | Print usage and exit. |

One subcommand is available:

| Subcommand | Description |
| --- | --- |
| `strands-shell list-commands` | Print the available commands, one per line, sorted alphabetically. |

The invocation modes are mutually exclusive. When more than one is present they resolve in this order: the subcommand runs first, then `--mcp`, then `-c`. With none of them, `strands-shell` starts an interactive read-eval-print loop.

| Invocation | What it does |
| --- | --- |
| `strands-shell --mcp` | Start the MCP server over stdio with a bare in-memory sandbox and the [default network policy](/docs/user-guide/shell/configuration/index.md#network-access). |
| `strands-shell --config sandbox.toml --mcp` | Start the MCP server with the policy from a TOML config file. |
| `strands-shell -c 'grep -rn TODO /workspace'` | Run one command string against the configured sandbox, then exit. |
| `strands-shell` | Start an interactive prompt. |

Per-command flags follow the standard POSIX and coreutils tools the shell reimplements; the [command inventory](/docs/user-guide/shell/commands/index.md) lists which flags each command supports and where behavior diverges.

### Exit status

A command’s exit status surfaces three ways: the `status` field of the `Output` returned by the programmatic API, the `metadata.exit_code` of the MCP `shell` tool response, and the process exit code under `strands-shell -c`. The shell follows POSIX conventions:

| Status | Meaning |
| --- | --- |
| `0` | The command succeeded. |
| `1` | General failure, including parse errors and limit violations. |
| `126` | A script invoked as a program could not be opened or read. |
| `127` | Command not found. |
| *n* | The status a script sets explicitly with `exit n` or `return n`. |

The `strands-shell` process itself exits `1` when `--config` fails to load or the shell fails to build.

## Programmatic API

Embed the shell directly in your application. The selected binding covers the common policy options below; TOML also configures nested MCP servers.

| Construct | Purpose |
| --- | --- |
| `Shell(...)``Shell.create({ ... })` | Create a configured shell. |
| `Bind(...)``BindConfig` | Map a host directory into the VFS. |
| `Cred(...)``CredConfig` | Attach a secret to a URL prefix. |
| `Limits(...)``ShellLimits` | Set resource caps. |
| `Output` | The result of `run`: `stdout`, `stderr`, and `status` (the exit code). |

A constructed shell exposes these methods:

| Method | Purpose |
| --- | --- |
| `run(command)``run(command)` | Run a command; returns an `Output`. |
| `set_env(key, value)``setEnv(key, value)` | Set an environment variable in the shell’s persistent state. |
| `get_env(key)``getEnv(key)` | Read an environment variable. |
| `read_file(path)``readFile(path)` | Read a file from the VFS as bytes. |
| `write_file(path, content)``writeFile(path, content)` | Create or overwrite a file in the VFS. |
| `remove_file(path)``removeFile(path)` | Remove a file from the VFS. |
| `list_files(path)``listFiles(path)` | List directory entries as `FileInfo`. |
| `config``config()` | A read-only [configuration snapshot](/docs/user-guide/shell/inspecting-configuration/index.md); credential secrets are never included. |

The [configuration](/docs/user-guide/shell/configuration/index.md) guide documents every constructor option and its default; the [quickstart](/docs/user-guide/shell/quickstart/index.md) shows each surface end to end.

## Commands

The [command inventory](/docs/user-guide/shell/commands/index.md) is the reference for the external commands the shell reimplements and where they diverge from GNU or BSD behavior. It groups them into text processing, file contents, file management, path and system utilities, networking, JSON, and search. Commands reimplement a curated subset of POSIX and coreutils in Rust; unsupported flags are rejected rather than ignored, and each divergence is listed per command. The shell language and builtins are documented in [Shell language and builtins](/docs/user-guide/shell/shell-language/index.md), and `lua` scripting in [Lua scripting](/docs/user-guide/shell/lua-scripting/index.md).

## Configuration and TOML schema

[Configuration](/docs/user-guide/shell/configuration/index.md) documents the full policy surface: [binds](/docs/user-guide/shell/configuration/index.md#binds), [credential injection](/docs/user-guide/shell/configuration/index.md#credentials), the [network allowlist](/docs/user-guide/shell/configuration/index.md#network-access), the behavioral settings (`env`, `timeout`, `umask`), and the [resource limits](/docs/user-guide/shell/configuration/index.md#resource-limits). The code bindings and TOML both configure binds, bearer credentials, the allowlist, environment, behavior, and resource limits. TOML also supports method- and query-scoped credentials and `[[mcp]]` tables for nested MCP servers. The same file is read by the constructors and the MCP server’s `--config` flag.

## MCP server tools

The [MCP server](/docs/user-guide/shell/mcp-server/index.md) exposes four sandboxed tools over stdio and can surface nested MCP servers declared under `[[mcp]]` as Lua modules.

| Tool | Purpose |
| --- | --- |
| `shell` | Run a command in the virtual shell. State persists across calls on the same connection. |
| `read_file` | Read a file from the VFS, honoring `offset` and `limit`. |
| `write_file` | Create or overwrite a file in the VFS. |
| `list_dir` | List the entries in a directory in the VFS. |

That page documents each tool’s parameters and how to register the server with an MCP client.