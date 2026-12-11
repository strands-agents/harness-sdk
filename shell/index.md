# Strands Shell

Run commands inside your app. Choose which files, URLs, and credentials the shell can use.

## Connect the shell over MCP

Add this configuration to your MCP client to give your agent shell and file tools in an in-memory sandbox.

```sh
pip install strands-shell
```

```json
{
  "mcpServers": {
    "shell": {
      "command": "strands-shell",
      "args": [
        "--mcp"
      ]
    }
  }
}
```

## Capabilities

- **Limit access to selected directories.** Bind specific host directories into the sandbox. A copy bind keeps writes off the live filesystem. [Configure file access](https://strandsagents.com/docs/user-guide/shell/configuration/#binds).
- **Control outbound requests.** Allow the URLs your workflow needs and configure credentials for specific destinations. [Configure network access](https://strandsagents.com/docs/user-guide/shell/configuration/#network-access).
- **Run commands and edit files.** Connect over MCP or embed the shell in a Python or Node.js application. [Connect the MCP server](https://strandsagents.com/docs/user-guide/shell/mcp-server/).

## Start with Strands Shell

- [Run the quickstart](https://strandsagents.com/docs/user-guide/shell/quickstart/)
- [Configure the sandbox](https://strandsagents.com/docs/user-guide/shell/configuration/)
- [Read the security model](https://strandsagents.com/docs/user-guide/shell/security/)
