Defined in: [src/telemetry/tracer.ts:148](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/telemetry/tracer.ts#L148)

Execution trace for performance analysis. Tracks timing and hierarchy of operations within the agent loop. Fields default to null for JSON serialization compatibility.

## Implements

-   `JSONSerializable`<`AgentTraceData`\>

## Constructors

### Constructor

```ts
new AgentTrace(name, options?): AgentTrace;
```

Defined in: [src/telemetry/tracer.ts:172](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/telemetry/tracer.ts#L172)

#### Parameters

| Parameter | Type | Description |
| --- | --- | --- |
| `name` | `string` | Display name for this trace |
| `options?` | { `parent?`: `AgentTrace`; `startTime?`: `number`; } | Optional configuration for parent and startTime |
| `options.parent?` | `AgentTrace` | \- |
| `options.startTime?` | `number` | \- |

#### Returns

`AgentTrace`

## Properties

### id

```ts
readonly id: string;
```

Defined in: [src/telemetry/tracer.ts:150](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/telemetry/tracer.ts#L150)

Unique identifier (UUID) for this trace.

---

### name

```ts
readonly name: string;
```

Defined in: [src/telemetry/tracer.ts:152](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/telemetry/tracer.ts#L152)

Human-readable display name (e.g., “Cycle 1”, “Tool: calc”, “stream\_messages”).

---

### parentId

```ts
readonly parentId: string;
```

Defined in: [src/telemetry/tracer.ts:154](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/telemetry/tracer.ts#L154)

ID of the parent trace, if this trace is nested. Null for root traces.

---

### startTime

```ts
readonly startTime: number;
```

Defined in: [src/telemetry/tracer.ts:156](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/telemetry/tracer.ts#L156)

Start time in milliseconds since epoch.

---

### endTime

```ts
endTime: number = null;
```

Defined in: [src/telemetry/tracer.ts:158](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/telemetry/tracer.ts#L158)

End time in milliseconds since epoch. Null until trace is ended.

---

### duration

```ts
duration: number = 0;
```

Defined in: [src/telemetry/tracer.ts:160](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/telemetry/tracer.ts#L160)

Duration in milliseconds (endTime - startTime).

---

### children

```ts
readonly children: AgentTrace[] = [];
```

Defined in: [src/telemetry/tracer.ts:162](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/telemetry/tracer.ts#L162)

Child traces nested under this trace.

---

### metadata

```ts
readonly metadata: Record<string, string> = {};
```

Defined in: [src/telemetry/tracer.ts:164](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/telemetry/tracer.ts#L164)

Additional metadata for this trace (e.g., cycleId, toolUseId, toolName).

---

### message

```ts
message: Message = null;
```

Defined in: [src/telemetry/tracer.ts:166](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/telemetry/tracer.ts#L166)

Message associated with this trace (e.g., model output). Null if not applicable.

## Methods

### end()

```ts
end(endTime?): void;
```

Defined in: [src/telemetry/tracer.ts:186](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/telemetry/tracer.ts#L186)

#### Parameters

| Parameter | Type | Description |
| --- | --- | --- |
| `endTime?` | `number` | Optional end time in milliseconds since epoch |

#### Returns

`void`

---

### toJSON()

```ts
toJSON(): AgentTraceData;
```

Defined in: [src/telemetry/tracer.ts:191](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/telemetry/tracer.ts#L191)

#### Returns

`AgentTraceData`

#### Implementation of

`JSONSerializable.toJSON`