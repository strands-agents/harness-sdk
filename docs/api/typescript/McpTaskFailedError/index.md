Defined in: [src/mcp/client.ts:220](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L220)

Error thrown when a server reports a task as failed.

## Extends

-   `Error`

## Constructors

### Constructor

```ts
new McpTaskFailedError(statusMessage?, details?): McpTaskFailedError;
```

Defined in: [src/mcp/client.ts:228](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L228)

#### Parameters

| Parameter | Type |
| --- | --- |
| `statusMessage?` | `string` |
| `details?` | { `code?`: `number`; `data?`: `unknown`; } |
| `details.code?` | `number` |
| `details.data?` | `unknown` |

#### Returns

`McpTaskFailedError`

#### Overrides

`Error.constructor`

## Properties

### statusMessage

```ts
readonly statusMessage: string;
```

Defined in: [src/mcp/client.ts:222](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L222)

Optional server-provided context for the failure.

---

### code

```ts
readonly code: number;
```

Defined in: [src/mcp/client.ts:224](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L224)

JSON-RPC error code reported by a failed SEP-2663 task.

---

### data

```ts
readonly data: unknown;
```

Defined in: [src/mcp/client.ts:226](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L226)

Sender-defined error details reported by a failed SEP-2663 task.