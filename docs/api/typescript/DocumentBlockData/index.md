Defined in: [src/types/media.ts:521](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L521)

Data for a document block.

## Properties

### name

```ts
name: string;
```

Defined in: [src/types/media.ts:525](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L525)

Document name.

---

### format

```ts
format:
  | "pdf"
  | "csv"
  | "doc"
  | "docx"
  | "xls"
  | "xlsx"
  | "html"
  | "txt"
  | "md"
  | "json"
  | "xml";
```

Defined in: [src/types/media.ts:530](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L530)

Document format.

---

### source

```ts
source: DocumentSourceData;
```

Defined in: [src/types/media.ts:535](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L535)

Document source.

---

### citations?

```ts
citations?: {
  enabled: boolean;
};
```

Defined in: [src/types/media.ts:540](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L540)

Citation configuration.

#### enabled

```ts
enabled: boolean;
```

---

### context?

```ts
context?: string;
```

Defined in: [src/types/media.ts:545](https://github.com/strands-agents/harness-sdk/blob/main/strands-ts/src/types/media.ts#L545)

Context information for the document.