Defined in: [src/mcp/client.ts:238](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L238)

Options for MCP tool invocation.

## Properties

### signal?

```ts
signal?: AbortSignal;
```

Defined in: [src/mcp/client.ts:240](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L240)

AbortSignal to cancel the in-flight request.

---

### timeoutMs?

```ts
timeoutMs?: number;
```

Defined in: [src/mcp/client.ts:242](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L242)

Overall time limit in milliseconds for this call. Overrides `tasksConfig.pollTimeout` when tasks are configured.

---

### progressCallback?

```ts
progressCallback?: McpProgressCallback;
```

Defined in: [src/mcp/client.ts:245](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L245)

Callback for progress notifications during this call. Takes precedence over the client’s callback.