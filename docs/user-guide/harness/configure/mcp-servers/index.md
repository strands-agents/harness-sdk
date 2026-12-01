[MCP tools](/docs/user-guide/sdk/tools/mcp-tools/index.md) let the agent use tools served by a Model Context Protocol server. Strands harness reads a standard MCP server configuration, adds every discovered tool to the agent, and manages its lifecycle.

## Pass a config file or an inline mapping

The `mcp_servers``mcpServers``.mcp_servers` option accepts either a path to a JSON file or the mapping itself. The mapping can be a flat `{name: {...}}` map, or that map nested under an `mcpServers` key:

(( tab "Strands harness" ))
(( tab "Python" ))
```python
# pip install strands-harness
from strands_harness import create_harness

# From a JSON file:
agent = create_harness(mcp_servers="./mcp.json")

# Or inline:
agent = create_harness(
    mcp_servers={
        "filesystem": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]},
    },
)
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
// npm install @strands-agents/harness
import { createHarness } from '@strands-agents/harness'

// From a JSON file:
const agent = await createHarness({ mcpServers: './mcp.json' })

// Or inline:
const inline = await createHarness({
  mcpServers: {
    filesystem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'] },
  },
})
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
```bash
cargo add strands-harness
```

```rust
use strands_harness::{HarnessAgentOptions, create_harness};

let _agent = create_harness(
    HarnessAgentOptions::builder()
        .mcp_servers("./mcp.json")
        .build(),
)
.await?;
```
(( /tab "Rust" ))
(( /tab "Strands harness" ))

(( tab "SDK" ))
(( tab "Python" ))
```python
# pip install strands-agents
from mcp import stdio_client, StdioServerParameters
from strands import Agent
from strands.tools.mcp import MCPClient

# The Strands Harness SDK has no mcpServers-file loader; make a client per server.
mcp_client = MCPClient(lambda: stdio_client(
    StdioServerParameters(command="npx",
        args=["-y", "@modelcontextprotocol/server-filesystem", "."])))
agent = Agent(tools=[mcp_client])
agent("list the files in this project")
```
(( /tab "Python" ))

(( tab "TypeScript" ))
```typescript
// npm install @strands-agents/sdk
import { Agent, McpClient } from '@strands-agents/sdk'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

// The Strands Harness SDK has no mcpServers-file loader; make a client per server.
const mcpClient = new McpClient({
  transport: new StdioClientTransport({
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
  }),
})
const agent = new Agent({ tools: [mcpClient] })
await agent.invoke('list the files in this project')
```
(( /tab "TypeScript" ))

(( tab "Rust" ))
Enable the `mcp` Cargo feature:

```bash
cargo add strands --features mcp
```

```rust
use strands::mcp::{
    McpClient, McpClientOptions, McpLoadServersOptions,
};
use strands::Agent;

let clients = McpClient::load_servers(
    "./mcp.json",
    McpClientOptions::default(),
    McpLoadServersOptions::default(),
)
.await?;
let _agent = Agent::builder().tools(clients).build()?;
```
(( /tab "Rust" ))
(( /tab "SDK" ))

The Strands Harness SDK connects each server, discovers its tools, and manages its lifecycle.

## A failed server yields no tools, not a crash

Each server defaults to continuing on error, so a server that fails to start yields no tools rather than taking construction down with it. Make a specific server’s failure fatal by setting `"continue_on_error": false``"continueOnError": false``"continueOnError": false` on it in the config.

If two servers, or a server and a local tool, would register the same tool name, set a server’s `"prefix"` in the config so its tools are namespaced and cannot clash.

The [CLI](/docs/user-guide/harness/quickstart/index.md#build-an-agent-with-the-cli) also discovers project MCP config automatically and can add config files with `--mcp-config`. For the full option list, see the [configuration reference](/docs/user-guide/harness/reference/configuration/index.md).

## Implementation

### Python

- [harness-sdk/harness-py/src/strands_harness/agent.py](https://github.com/strands-agents/harness-sdk/blob/main/harness-py/src/strands_harness/agent.py)

### TypeScript

- [harness-sdk/harness-ts/src/agent.ts](https://github.com/strands-agents/harness-sdk/blob/main/harness-ts/src/agent.ts)

### Rust

- [harness-sdk/harness-rs/strands-harness/src/agent.rs](https://github.com/strands-agents/harness-sdk/blob/main/harness-rs/strands-harness/src/agent.rs)
