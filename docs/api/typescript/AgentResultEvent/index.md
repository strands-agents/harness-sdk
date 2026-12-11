Defined in: [src/hooks/events.ts:757](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/hooks/events.ts#L757)

Event triggered as the final event in the agent stream. Wraps the agent result containing the stop reason and last message.

## Extends

-   [`HookableEvent`](/docs/api/typescript/HookableEvent/index.md)

## Constructors

### Constructor

```ts
new AgentResultEvent(data): AgentResultEvent;
```

Defined in: [src/hooks/events.ts:763](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/hooks/events.ts#L763)

#### Parameters

| Parameter | Type |
| --- | --- |
| `data` | { `agent`: `LocalAgent`; `result`: [`AgentResult`](/docs/api/typescript/AgentResult/index.md); `invocationState`: [`InvocationState`](/docs/api/typescript/InvocationState/index.md); } & `HookableEventData` |

#### Returns

`AgentResultEvent`

#### Overrides

[`HookableEvent`](/docs/api/typescript/HookableEvent/index.md).[`constructor`](/docs/api/typescript/HookableEvent/index.md#constructor)

## Properties

### invocationContext?

```ts
readonly invocationContext?: InvocationContext;
```

Defined in: [src/hooks/events.ts:100](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/hooks/events.ts#L100)

The request this event belongs to (`undefined` outside one); pass it to [InvokeOptions.invocationContext](/docs/api/typescript/InvokeOptions/index.md#invocationcontext) to join it.

#### Inherited from

[`HookableEvent`](/docs/api/typescript/HookableEvent/index.md).[`invocationContext`](/docs/api/typescript/HookableEvent/index.md#invocationcontext)

---

### type

```ts
readonly type: "agentResultEvent";
```

Defined in: [src/hooks/events.ts:758](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/hooks/events.ts#L758)

---

### agent

```ts
readonly agent: LocalAgent;
```

Defined in: [src/hooks/events.ts:759](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/hooks/events.ts#L759)

---

### result

```ts
readonly result: AgentResult;
```

Defined in: [src/hooks/events.ts:760](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/hooks/events.ts#L760)

---

### invocationState

```ts
readonly invocationState: InvocationState;
```

Defined in: [src/hooks/events.ts:761](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/hooks/events.ts#L761)

## Methods

### toJSON()

```ts
toJSON(): Pick<AgentResultEvent, "type" | "result">;
```

Defined in: [src/hooks/events.ts:774](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/hooks/events.ts#L774)

Serializes for wire transport, excluding the agent reference and invocationState. Called automatically by JSON.stringify().

#### Returns

`Pick`<`AgentResultEvent`, `"type"` | `"result"`\>