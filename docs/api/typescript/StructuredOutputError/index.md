Defined in: [src/errors.ts:252](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/errors.ts#L252)

Thrown when the model fails to produce structured output. This occurs when the LLM refuses to use the structured output tool even after being forced via toolChoice.

## Extends

-   `Error`

## Constructors

### Constructor

```ts
new StructuredOutputError(message): StructuredOutputError;
```

Defined in: [src/errors.ts:253](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/errors.ts#L253)

#### Parameters

| Parameter | Type |
| --- | --- |
| `message` | `string` |

#### Returns

`StructuredOutputError`

#### Overrides

`Error.constructor`