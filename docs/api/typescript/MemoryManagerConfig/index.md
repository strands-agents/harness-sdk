Defined in: [src/memory/types.ts:266](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/memory/types.ts#L266)

Configuration for the [MemoryManager](/docs/api/typescript/MemoryManager/index.md).

## Properties

### stores

```ts
stores: MemoryStore[];
```

Defined in: [src/memory/types.ts:268](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/memory/types.ts#L268)

One or more memory stores to manage.

---

### searchToolConfig?

```ts
searchToolConfig?: boolean | MemoryToolConfig;
```

Defined in: [src/memory/types.ts:270](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/memory/types.ts#L270)

Search tool configuration. Defaults to `true`.

---

### addToolConfig?

```ts
addToolConfig?: boolean | MemoryAddToolConfig;
```

Defined in: [src/memory/types.ts:275](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/memory/types.ts#L275)

Add tool configuration. Defaults to `false` (opt-in). `true` lets the tool write to all writable stores; pass a [MemoryAddToolConfig](/docs/api/typescript/MemoryAddToolConfig/index.md) with `stores` to restrict it to specific ones.

---

### injection?

```ts
injection?: boolean | MemoryInjectionConfig;
```

Defined in: [src/memory/types.ts:291](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/memory/types.ts#L291)

Memory context injection. Defaults to `true`. `true` uses the default injection settings; pass a [MemoryInjectionConfig](/docs/api/typescript/MemoryInjectionConfig/index.md) to customize retrieval, timing, and formatting; `false` disables it.

`true` is equivalent to:

```ts
{
  trigger: 'userTurn',          // inject only on a fresh user ask
  maxEntries: 5,                // retrieve and inject up to 5 entries
  // query:  the latest user text on a user turn, else the most recent assistant text
  // format: a <memory> block with one <entry source="STORE_NAME"> per result (content escaped)
}
```