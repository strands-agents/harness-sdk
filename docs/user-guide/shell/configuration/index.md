A fresh shell starts without host files or credentials and uses the [default network policy](#network-access). You grant additional access by declaring which directories the agent sees, which credentials get injected on which requests, and which internal URLs the shell may reach. This guide covers each option, plus resource limits and the TOML format that captures the whole policy in one file.

Use constructor options when the policy is dynamic (per session or computed at runtime). Use TOML when the policy is static, needs to be shared with the [MCP server](/docs/user-guide/shell/mcp-server/index.md), scopes credentials by method or query parameter, or configures nested MCP servers.

## Binds

A bind maps a host directory into the shell’s virtual filesystem. The agent sees the destination path; everything outside a bound path doesn’t exist.

Each bind has a mode that decides how host and sandbox relate:

-   `copy` snapshots the host directory into the VFS at construction time. The agent’s reads and writes stay inside the sandbox and don’t touch your host files. Use this for source code.
-   `direct` passes reads and writes through to the host in real time. The agent can modify your live files, and host-side changes after construction are visible to the agent. Use this only for designated output directories.

(( tab "Python" ))
```python
import strands_shell

shell = strands_shell.Shell(
    binds=[
        strands_shell.Bind("/host/project", "/workspace", mode="copy"),
        strands_shell.Bind("/tmp/output", "/output", mode="direct"),
    ],
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Shell } from '@strands-agents/shell'

const shell = await Shell.create({
  binds: [
    {
      source: '/host/project',
      destination: '/workspace',
      mode: 'copy',
    },
    {
      source: '/tmp/output',
      destination: '/output',
      mode: 'direct',
    },
  ],
})
```
(( /tab "TypeScript" ))

Caution

The TOML parser defaults `mode` to `copy` when omitted, but code constructors default to `direct`. Always pass `mode` explicitly to avoid accidentally granting live host access.

Set the read-only option to reject writes through a mount even in `direct` mode. This lets you expose a live host directory for reading without risking modification.

(( tab "Python" ))
```python
import strands_shell

reference = strands_shell.Bind(
    "/host/reference",
    "/ref",
    mode="direct",
    readonly=True,
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Shell } from '@strands-agents/shell'

const shell = await Shell.create({
  binds: [
    {
      source: '/host/reference',
      destination: '/ref',
      mode: 'direct',
      readonly: true,
    },
  ],
})
```
(( /tab "TypeScript" ))

Caution

A `direct` bind is live. The agent can read and modify host files in real time, including deleting them. Avoid `direct`\-binding a directory that holds secrets, credentials, or configuration you don’t want the agent to change. When in doubt, use `copy`.

## Credentials

A credential rule attaches a secret to a URL prefix. When a command makes a request to a matching URL, the Kernel injects the secret as a bearer token at request time. The agent doesn’t hold the value: it doesn’t appear in the environment, in command output, or in the Lua scripting context.

Provide the secret one of two ways, and exactly one: an inline `token`, or an environment variable that resolves when the shell is constructed.

(( tab "Python" ))
```python
import strands_shell

shell = strands_shell.Shell(
    credentials=[
        strands_shell.Cred("https://api.example.com/", env_var="API_TOKEN"),
    ],
    allowed_urls=["https://api.example.com/"],
)

# The bearer token from $API_TOKEN is injected automatically.
result = shell.run("curl https://api.example.com/v1/status")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Shell } from '@strands-agents/shell'

const shell = await Shell.create({
  credentials: [
    {
      url: 'https://api.example.com/',
      envVar: 'API_TOKEN',
    },
  ],
  allowedUrls: ['https://api.example.com/'],
})

const result = await shell.run('curl https://api.example.com/v1/status')
```
(( /tab "TypeScript" ))

The Kernel matches on URL prefix with a path-boundary check, and it injects only on the original request. It doesn’t re-inject on a redirect, even a redirect back to the same host, which closes the credential-exfiltration path where an agent follows a redirect to a logging endpoint.

## Network access

By default `curl` blocks private address ranges (RFC1918, link-local, loopback, and cloud metadata endpoints such as IMDS) while letting public URLs through. The block happens at DNS-resolution time, so a public hostname that resolves to a private address is still blocked.

To permit a specific internal host, add its URL prefix to `allowed_urls``allowedUrls`.

(( tab "Python" ))
```python
import strands_shell

shell = strands_shell.Shell(
    allowed_urls=["https://internal-api.corp.example.com/"],
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Shell } from '@strands-agents/shell'

const shell = await Shell.create({
  allowedUrls: ['https://internal-api.corp.example.com/'],
})
```
(( /tab "TypeScript" ))

Caution

Don’t allowlist a bare scheme like `https://`. A prefix that broad permits every host and disables the SSRF guard entirely. List the specific endpoints the agent needs.

## Behavioral settings

Three top-level settings tune how commands run:

-   `env` seeds environment variables into the shell.
-   `timeout` sets a per-command wall-clock limit in seconds. It defaults to 30, which bounds runaway commands out of the box; raise it for long-running work. It must be a positive, finite number.
-   `umask` sets the file-creation mask. The default is `0o022`.

(( tab "Python" ))
```python
import strands_shell

shell = strands_shell.Shell(
    env={"PROJECT": "demo"},
    timeout=30.0,
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Shell } from '@strands-agents/shell'

const shell = await Shell.create({
  env: { PROJECT: 'demo' },
  timeout: 30,
})
```
(( /tab "TypeScript" ))

## Resource limits

Resource caps go in a single `Limits``ShellLimits` bundle, separate from behavioral settings so protective caps stay visually distinct from runtime behavior. Override only the caps you care about; the rest keep their defaults.

(( tab "Python" ))
```python
import strands_shell

shell = strands_shell.Shell(
    limits=strands_shell.Limits(
        max_output=1 << 20,
        max_file_size=10 << 20,
    ),
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Shell } from '@strands-agents/shell'

const shell = await Shell.create({
  limits: {
    maxOutput: 1 << 20,
    maxFileSize: 10 << 20,
  },
})
```
(( /tab "TypeScript" ))

| Limit | Default | Caps |
| --- | --- | --- |
| `max_output``maxOutput` | 1 MiB | Command output bytes |
| `max_file_size``maxFileSize` | 10 MiB | File size |
| `max_fds``maxFds` | 128 | Open file descriptors at once |
| `max_bg_jobs``maxBgJobs` | 8 | Concurrent background jobs |
| `max_pipeline``maxPipeline` | 16 | Stages in a single pipeline |
| `max_input``maxInput` | 1 MiB | Bytes of a single input |
| `max_inodes``maxInodes` | 10,000 | VFS entries |
| `max_depth``maxDepth` | 64 | Directory nesting depth |

These caps are best-effort. They stop a runaway agent from exhausting memory or hanging; they aren’t a defense against an adversary actively trying to break out. For hard guarantees, see the [security model](/docs/user-guide/shell/security/index.md).

## TOML configuration

When the policy is static, declare it in a TOML file. Code constructors accept a config file path, and the [MCP server](/docs/user-guide/shell/mcp-server/index.md) reads the same format through its `--config` flag. Pass a file and explicit constructor arguments together, and the explicit arguments win.

```toml
umask = "022"

[[bind]]
mode = "copy"
source = "/host/project"
destination = "/workspace"

[[bind]]
mode = "direct"
source = "/tmp/output"
destination = "/output"

[[cred]]
url = "https://api.openai.com/v1/"
methods = ["POST"]
kind = "bearer"
api_key_env = "OPENAI_API_KEY"

allowed_urls = ["https://api.openai.com/"]

[env]
PROJECT = "demo"

[limits]
timeout = 30
max_output = 1048576
```

Load it in code:

(( tab "Python" ))
```python
import strands_shell

shell = strands_shell.Shell(config_file="sandbox.toml")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
import { Shell } from '@strands-agents/shell'

const shell = await Shell.create({ configFile: 'sandbox.toml' })
```
(( /tab "TypeScript" ))

A few rules the parser enforces:

-   Unknown keys are rejected, so a typo like `timeout_seconds` fails loudly instead of being silently ignored.
-   In TOML, `bind` mode defaults to `copy` when omitted. Code constructors default to `direct`, so always specify `mode` explicitly in code.
-   A `cred` entry needs a `kind` (`bearer` or `query`) and exactly one of `api_key` or `api_key_env`. A `query` credential also needs a `param` naming the query parameter.
-   `timeout` is in whole seconds and defaults to 30 when the key is absent. A value of `0` is rejected, because it would expire every command immediately.

## Next steps

-   [Commands](/docs/user-guide/shell/commands/index.md): the full command inventory and supported flags.
-   [MCP Server](/docs/user-guide/shell/mcp-server/index.md): serve this configuration to any MCP-compatible agent.
-   [Security Model](/docs/user-guide/shell/security/index.md): how binds, credential injection, and the SSRF guard hold up, and where they stop.