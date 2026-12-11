Defined in: [src/mcp/client.ts:73](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L73)

A progress update reported by an MCP server during a tool call.

## Properties

### progress

```ts
progress: number;
```

Defined in: [src/mcp/client.ts:75](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L75)

Amount of work completed so far. Increases even when the total is unknown.

---

### total?

```ts
total?: number;
```

Defined in: [src/mcp/client.ts:78](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L78)

Total amount of work, when the server reports one.

---

### message?

```ts
message?: string;
```

Defined in: [src/mcp/client.ts:81](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L81)

Human-readable description of the current progress, when the server provides one.