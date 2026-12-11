Defined in: [src/types/messages.ts:999](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L999)

JSON content block within a message. Used for structured data returned from tools or model responses.

## Implements

-   `JsonBlockData`
-   `JSONSerializable`<`JsonBlockData`\>

## Constructors

### Constructor

```ts
new JsonBlock(data): JsonBlock;
```

Defined in: [src/types/messages.ts:1010](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L1010)

#### Parameters

| Parameter | Type |
| --- | --- |
| `data` | `JsonBlockData` |

#### Returns

`JsonBlock`

## Properties

### type

```ts
readonly type: "jsonBlock";
```

Defined in: [src/types/messages.ts:1003](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L1003)

Discriminator for JSON content.

---

### json

```ts
readonly json: JSONValue;
```

Defined in: [src/types/messages.ts:1008](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L1008)

Structured JSON data.

#### Implementation of

`JsonBlockData.json`

## Methods

### toJSON()

```ts
toJSON(): JsonBlockData;
```

Defined in: [src/types/messages.ts:1018](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L1018)

Serializes the JsonBlock to a JSON-compatible JsonBlockData object. Called automatically by JSON.stringify().

#### Returns

`JsonBlockData`

#### Implementation of

`JSONSerializable.toJSON`

---

### fromJSON()

```ts
static fromJSON(data): JsonBlock;
```

Defined in: [src/types/messages.ts:1028](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/messages.ts#L1028)

Creates a JsonBlock instance from JsonBlockData.

#### Parameters

| Parameter | Type | Description |
| --- | --- | --- |
| `data` | `JsonBlockData` | JsonBlockData to deserialize |

#### Returns

`JsonBlock`

JsonBlock instance