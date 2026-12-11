Defined in: [src/mcp/client.ts:208](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L208)

Error thrown when a server reports a task as cancelled.

## Extends

-   `Error`

## Constructors

### Constructor

```ts
new McpTaskCancelledError(statusMessage?): McpTaskCancelledError;
```

Defined in: [src/mcp/client.ts:212](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L212)

#### Parameters

| Parameter | Type |
| --- | --- |
| `statusMessage?` | `string` |

#### Returns

`McpTaskCancelledError`

#### Overrides

`Error.constructor`

## Properties

### statusMessage

```ts
readonly statusMessage: string;
```

Defined in: [src/mcp/client.ts:210](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/mcp/client.ts#L210)

Optional server-provided context for the cancellation.