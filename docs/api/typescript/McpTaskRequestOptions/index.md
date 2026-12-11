Defined in: [src/mcp/client.ts:249](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L249)

Options for an explicit SEP-2663 lifecycle request.

## Properties

### signal?

```ts
signal?: AbortSignal;
```

Defined in: [src/mcp/client.ts:251](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L251)

AbortSignal to cancel the lifecycle request.

---

### timeoutMs?

```ts
timeoutMs?: number;
```

Defined in: [src/mcp/client.ts:253](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L253)

Overrides the configured per-request timeout in milliseconds.