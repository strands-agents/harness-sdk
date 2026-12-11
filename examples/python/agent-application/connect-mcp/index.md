The support application owns order data, but shipping policy changes belong to another service. Connect that service through MCP so the agent can discover the policy tool without copying its implementation into the application.

**In this lesson**

-   MCP client connections
-   Remote tool discovery
-   External tool trust boundaries

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Connect an MCP client to a shipping-policy server over the transport supported by the language SDK, discover its tools, and register an allowlisted policy tool with the support agent. Harness still assembles the base agent, while the SDK owns the MCP connection. Keep credentials and trust decisions at the connection boundary.

```python
"""Lesson 21: expose a local shipping-policy tool through MCP."""

from __future__ import annotations

import sys

from mcp import StdioServerParameters, stdio_client
from mcp.server.fastmcp import FastMCP
from strands.tools.mcp import MCPClient

from agent_factory import build_agent

server = FastMCP("shipping-policy")


@server.tool()
def shipping_policy(status: str) -> str:
    """Return the support policy for an order status."""

    if status.lower() == "in transit":
        return "Wait through the expected delivery date, then offer support escalation."
    return "Confirm the order record before recommending a next action."


def run_client() -> None:
    parameters = StdioServerParameters(
        command=sys.executable,
        args=[str(__file__), "--server"],
    )
    with MCPClient(lambda: stdio_client(parameters)) as mcp_client:
        agent = build_agent(
            instructions="Use the MCP shipping-policy tool before recommending a next action.",
            tools=[mcp_client],
        )
        print(agent("What should Riley do while ORD-123 is in transit?"))


if __name__ == "__main__":
    if "--server" in sys.argv:
        server.run(transport="stdio")
    else:
        run_client()
```

## Run and verify

```bash
python 21_connect_mcp.py
```

Start or select the lesson’s MCP server, request the late-delivery policy for ORD-123, and inspect the discovered tool metadata. Confirm the agent cannot see tools outside the configured filter or unrelated Harness built-ins.

**Checkpoint:** The application discovers an allowlisted MCP tool and can use it during the support workflow.

**Take it further:** Add a second policy tool and expose it through the same allowlist.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/python/01-learn/21-agent-application/21_connect_mcp.py)
