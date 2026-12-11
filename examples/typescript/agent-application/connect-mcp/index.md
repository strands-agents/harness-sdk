The support application owns order data, but shipping policy changes belong to another service. Connect that service through MCP so the agent can discover the policy tool without copying its implementation into the application.

**In this lesson**

-   MCP client connections
-   Remote tool discovery
-   External tool trust boundaries

## Strands Harness SDK capability

This lesson uses a Strands Harness SDK capability. The same extension code works with a Harness-assembled or directly assembled agent; deterministic examples may not assemble an agent at all.

## Build it

Connect an MCP client to a shipping-policy server over the transport supported by the language SDK, discover its tools, and register an allowlisted policy tool with the support agent. Harness still assembles the base agent, while the SDK owns the MCP connection. Keep credentials and trust decisions at the connection boundary.

```typescript
import { fileURLToPath } from "node:url";

import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpClient } from "@strands-agents/sdk";

import { createWorkshopAgent } from "./agent-factory.js";
const sourceMode = import.meta.url.endsWith(".ts");
const serverPath = fileURLToPath(
  new URL(
    sourceMode ? "./mcp-support-server.ts" : "./mcp-support-server.js",
    import.meta.url,
  ),
);
const client = new McpClient({
  applicationName: "Strands support workshop",
  transport: new StdioClientTransport({
    command: process.execPath,
    args: sourceMode ? ["--import", "tsx", serverPath] : [serverPath],
  }),
  prefix: "workshop",
  toolFilters: { allowed: ["get_support_policy"] },
});
const agent = await createWorkshopAgent({
  systemPrompt:
    "Use the workshop_get_support_policy tool before answering a support-policy question.",
  tools: [client],
  printer: false,
});

try {
  await agent.initialize();
  console.log(
    "Agent MCP tools:",
    agent.toolRegistry.list().map((tool) => tool.name),
  );

  const directResult = await agent.tool.workshop_get_support_policy!.invoke({
    issue: "late_delivery",
  });
  console.log("Deterministic tool check:", directResult.content);

  if (process.env.MCP_TOOL_ONLY !== "1") {
    const result = await agent.invoke(
      "Use the connected policy tool to explain the next step for a late delivery.",
    );
    console.log("Agent response:", result.toString());
  }
} finally {
  await client.disconnect();
}
```

## Run and verify

```bash
npm run lesson:21
```

Start or select the lesson’s MCP server, request the late-delivery policy for ORD-123, and inspect the discovered tool metadata. Confirm the agent cannot see tools outside the configured filter or unrelated Harness built-ins.

**Checkpoint:** The application discovers an allowlisted MCP tool and can use it during the support workflow.

**Take it further:** Add a second policy tool and expose it through the same allowlist.

## Upstream source

- [View this sample at the imported commit](https://github.com/strands-agents/samples/blob/b8f5d14996522b68e14448a9f30ac54bf843d8da/typescript/01-learn/08-agent-application/src/21_connect_mcp.ts)
