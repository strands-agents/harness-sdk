Defined in: [src/decisions/typesafe-decision-model.ts:42](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/decisions/typesafe-decision-model.ts#L42)

Decision model backed by TypeSafe’s hosted Jev API. HTTP 413 and TypeSafe’s HTTP 400 `max_tokens_exceeded` responses raise [ContextWindowOverflowError](/docs/api/typescript/ContextWindowOverflowError/index.md), preserving the HTTP failure as the cause.

## Example

```typescript
const decisions = new TypeSafeDecisionModel()
const result = await decisions.ask('A customer needs a refund today.', {
  urgent: { question: 'Is this urgent?', choices: 'boolean' },
})
```

## Extends

-   [`DecisionModel`](/docs/api/typescript/DecisionModel/index.md)

## Constructors

### Constructor

```ts
new TypeSafeDecisionModel(options?): TypeSafeDecisionModel;
```

Defined in: [src/decisions/typesafe-decision-model.ts:49](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/decisions/typesafe-decision-model.ts#L49)

#### Parameters

| Parameter | Type | Description |
| --- | --- | --- |
| `options?` | [`TypeSafeDecisionModelOptions`](/docs/api/typescript/TypeSafeDecisionModelOptions/index.md) | Provider, model, and confidence configuration. |

#### Returns

`TypeSafeDecisionModel`

#### Throws

Error if the API key, model identifier, confidence threshold, or fetch implementation is invalid.

#### Overrides

[`DecisionModel`](/docs/api/typescript/DecisionModel/index.md).[`constructor`](/docs/api/typescript/DecisionModel/index.md#constructor)

## Methods

### ask()

```ts
ask<Q>(
   state,
   questions,
   options?
): Promise<DecisionResult<Q>>;
```

Defined in: [src/decisions/decision-model.ts:36](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/decisions/decision-model.ts#L36)

Ask one or more closed questions over the given state.

#### Type Parameters

| Type Parameter |
| --- |
| `Q` *extends* `Record`<`string`, [`Question`](/docs/api/typescript/Question/index.md)<`"boolean"` | readonly `string`\[\]>> |

#### Parameters

| Parameter | Type | Description |
| --- | --- | --- |
| `state` | [`DecisionInput`](/docs/api/typescript/DecisionInput/index.md) | A plain string, a one-shot content list, or a message history. |
| `questions` | `Q` | Map of identifier → question. The returned `answers` object is keyed off this same map and statically narrowed per question. |
| `options?` | [`AskOptions`](/docs/api/typescript/AskOptions/index.md) | Per-call options, such as the request to add the decision’s usage to, or a `cancelSignal` that aborts the underlying call. |

#### Returns

`Promise`<[`DecisionResult`](/docs/api/typescript/DecisionResult/index.md)<`Q`\>>

A [DecisionResult](/docs/api/typescript/DecisionResult/index.md) whose answers are statically narrowed from each question’s `choices`.

#### Throws

Error if `questions` is empty or contains an invalid `question`, `choices`, or `uncertainty`.

#### Throws

TypeError if `options.invocationContext` was not created by the SDK.

#### Inherited from

[`DecisionModel`](/docs/api/typescript/DecisionModel/index.md).[`ask`](/docs/api/typescript/DecisionModel/index.md#ask)

---

### \_ask()

```ts
protected _ask<Q>(
   state,
   questions,
   options
): Promise<DecisionResult<Q>>;
```

Defined in: [src/decisions/typesafe-decision-model.ts:61](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/decisions/typesafe-decision-model.ts#L61)

Implementation-specific decision logic. Must return a complete [DecisionResult](/docs/api/typescript/DecisionResult/index.md), including `metadata.latencyMs` sourced from the underlying model provider. Implementations should forward `options.cancelSignal` to any cancellable work they start. The request’s `invocationContext` is not passed: `ask` records the reported usage itself.

#### Type Parameters

| Type Parameter |
| --- |
| `Q` *extends* `Record`<`string`, [`Question`](/docs/api/typescript/Question/index.md)<`"boolean"` | readonly `string`\[\]>> |

#### Parameters

| Parameter | Type |
| --- | --- |
| `state` | [`DecisionInput`](/docs/api/typescript/DecisionInput/index.md) |
| `questions` | `Q` |
| `options` | [`DecisionCallOptions`](/docs/api/typescript/DecisionCallOptions/index.md) |

#### Returns

`Promise`<[`DecisionResult`](/docs/api/typescript/DecisionResult/index.md)<`Q`\>>

#### Overrides

[`DecisionModel`](/docs/api/typescript/DecisionModel/index.md).[`_ask`](/docs/api/typescript/DecisionModel/index.md#_ask)