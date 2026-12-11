Defined in: [src/mcp/client.ts:107](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L107)

Filters controlling which MCP tools a client exposes.

## Properties

### allowed?

```ts
allowed?: McpToolMatcher[];
```

Defined in: [src/mcp/client.ts:109](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L109)

When present, only tools matching at least one matcher are exposed.

---

### rejected?

```ts
rejected?: McpToolMatcher[];
```

Defined in: [src/mcp/client.ts:111](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L111)

Tools matching at least one matcher are excluded, even when also allowed.