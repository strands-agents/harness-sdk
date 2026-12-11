Defined in: [src/errors.ts:61](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/errors.ts#L61)

Error thrown when the model reaches its maximum token limit during generation.

This error indicates that the model stopped generating content because it reached the maximum number of tokens allowed for the response. When an agent raises it, a non-empty partial message (with every tool use replaced by explanatory text) has already been added to the conversation history, so the agent can be invoked again to continue.

## Extends

-   [`ModelError`](/docs/api/typescript/ModelError/index.md)

## Constructors

### Constructor

```ts
new MaxTokensError(message, partialMessage): MaxTokensError;
```

Defined in: [src/errors.ts:75](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/errors.ts#L75)

Creates a new MaxTokensError.

#### Parameters

| Parameter | Type | Description |
| --- | --- | --- |
| `message` | `string` | Error message describing the max tokens condition |
| `partialMessage` | [`Message`](/docs/api/typescript/Message/index.md) | The partial assistant message generated before the limit |

#### Returns

`MaxTokensError`

#### Overrides

[`ModelError`](/docs/api/typescript/ModelError/index.md).[`constructor`](/docs/api/typescript/ModelError/index.md#constructor)

## Properties

### partialMessage

```ts
readonly partialMessage: Message;
```

Defined in: [src/errors.ts:67](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/errors.ts#L67)

The partial assistant message that was generated before hitting the token limit, as produced by the model. Tool uses are not sanitized: one whose input could not be parsed carries an empty `input`.