import type { JSONValue, Serialized, MaybeSerializedInput, JSONSerializable } from './json.js'
import { deepCopy, omitUndefined } from './json.js'
import type { AudioBlockData, ImageBlockData, VideoBlockData, DocumentBlockData } from './media.js'
import { AudioBlock, ImageBlock, VideoBlock, DocumentBlock, encodeBase64, decodeBase64 } from './media.js'
import type { CitationsBlockData } from './citations.js'
import { CitationsBlock } from './citations.js'
import type { Usage, Metrics } from '../models/streaming.js'
import { logger } from '../logging/logger.js'

/**
 * Message types and content blocks for conversational AI interactions.
 *
 * This module follows a pattern where "Data" interfaces define the structure
 * for objects, while corresponding classes extend those interfaces with additional
 * functionality and type discrimination.
 */

/**
 * Optional metadata attached to a message.
 *
 * Not sent to model providers — model providers construct their own message format
 * from `role` and `content` only. Persisted alongside the message in session storage.
 */
export interface MessageMetadata {
  /** Token usage information from the model response. */
  usage?: Usage
  /** Performance metrics from the model response. */
  metrics?: Metrics
  /** Arbitrary user/framework metadata (e.g. compression provenance). */
  custom?: Record<string, JSONValue>
}

/**
 * Data for a message.
 */
export interface MessageData {
  /**
   * The role of the message sender.
   */
  role: Role

  /**
   * Array of content blocks that make up this message.
   */
  content: ContentBlockData[]

  /**
   * Durable, stable UUID for the message. Optional here because serialized/legacy data may omit it;
   * the Message constructor backfills a fresh UUID when absent, so a live Message always has one.
   */
  trackingId?: string

  /**
   * Optional metadata, not sent to model providers.
   */
  metadata?: MessageMetadata
}

/**
 * Generate a durable tracking identifier for a message.
 * @internal
 */
export function generateTrackingId(): string {
  return globalThis.crypto.randomUUID()
}

/**
 * A message in a conversation between user and assistant.
 * Each message has a role (user or assistant) and an array of content blocks.
 */
export class Message implements JSONSerializable<MessageData> {
  /**
   * Discriminator for message type.
   */
  readonly type = 'message' as const

  /**
   * The role of the message sender.
   */
  readonly role: Role

  /**
   * Array of content blocks that make up this message.
   */
  readonly content: ContentBlock[]

  /**
   * Durable, stable UUID for the message, assigned at construction. Every Message has one — a
   * caller-supplied id is preserved, otherwise a fresh UUID is minted (so callers do not normally
   * set it; a caller supplying its own should use a UUID v4, e.g. `crypto.randomUUID()`). Survives
   * session save/restore, and is stripped before model calls. Preserved when a message is copied or
   * restored, so ids are unique within a conversation, but the same message carries the same id
   * across sessions (copying another agent's messages does not re-key them).
   */
  readonly trackingId: string

  /**
   * Optional metadata, not sent to model providers.
   */
  metadata?: MessageMetadata

  constructor(data: { role: Role; content: ContentBlock[]; trackingId?: string; metadata?: MessageMetadata }) {
    this.role = data.role
    this.content = data.content
    // Mint a durable id when the caller did not supply a usable one, so every Message has one from
    // the moment it exists — including messages added ad-hoc to agent.messages.
    this.trackingId = data.trackingId || generateTrackingId()
    if (data.metadata !== undefined) {
      this.metadata = data.metadata
    }
  }

  /**
   * Creates a Message instance from MessageData. Use {@link Message.fromJSON} for data {@link Message.toJSON} produced.
   *
   * @param data - MessageData to convert
   * @returns Message instance
   * @throws Error if a content block type, at any depth, is unknown
   */
  public static fromMessageData(data: MessageData): Message {
    return Message._fromData(data, (block) => contentBlockFromData(block))
  }

  private static _fromData(data: MessageData, toContentBlock: (block: ContentBlockData) => ContentBlock): Message {
    return new Message({
      role: data.role,
      content: data.content.map(toContentBlock),
      // A missing trackingId (e.g. legacy serialized data) is backfilled by the constructor.
      ...(data.trackingId !== undefined && { trackingId: data.trackingId }),
      ...(data.metadata !== undefined && { metadata: data.metadata }),
    })
  }

  /**
   * Serializes the Message to a JSON-compatible MessageData object.
   * Called automatically by JSON.stringify().
   */
  toJSON(): MessageData {
    return {
      role: this.role,
      content: this.content.map((block) => block.toJSON() as ContentBlockData),
      ...(this.trackingId !== undefined && { trackingId: this.trackingId }),
      ...(this.metadata !== undefined && { metadata: this.metadata }),
    }
  }

  /**
   * Creates a Message from data {@link Message.toJSON} produced, such as a saved session. Unlike
   * {@link Message.fromMessageData}, it keeps a content block of a type this version does not recognize, also inside
   * a tool result, as an {@link UnknownBlock}, so data a newer SDK version saved still loads.
   *
   * @param data - MessageData to deserialize
   * @returns Message instance
   */
  static fromJSON(data: MessageData): Message {
    return Message._fromData(data, (block) => contentBlockFromSavedData(block))
  }

  /**
   * Creates a deep copy of this Message (round-trips through serialization).
   */
  clone(): Message {
    return Message._fromData(deepCopy(this.toJSON()) as unknown as MessageData, (block) =>
      contentBlockFromSavedData(block, { warn: false })
    )
  }

  /**
   * A shallow copy of this message with the given content or metadata in place of its own. The copy keeps this
   * message's role and tracking id, and shares its blocks. A field left out, or set to `undefined`, keeps this
   * message's value.
   *
   * @param overrides - The content or metadata of the copy
   * @returns The copy
   *
   * @experimental
   */
  with(overrides: { content?: ContentBlock[]; metadata?: MessageMetadata }): Message {
    const metadata = overrides.metadata ?? this.metadata
    return new Message({
      role: this.role,
      content: overrides.content ?? this.content,
      trackingId: this.trackingId,
      ...(metadata !== undefined && { metadata }),
    })
  }
}

/**
 * Role of a message in a conversation.
 * Can be either 'user' (human input) or 'assistant' (model response).
 */
export type Role = 'user' | 'assistant'

/**
 * A block of content within a message.
 * Content blocks can contain text, tool usage requests, tool results, reasoning content, cache points, guard content, citations, text the app injects, or media (audio, image, video, document).
 *
 * This is a discriminated union where the object key determines the content format.
 *
 * @example
 * ```typescript
 * if ('text' in block) {
 *   console.log(block.text.text)
 * }
 * ```
 */
export type ContentBlockData =
  | TextBlockData
  | { toolUse: ToolUseBlockData }
  | { toolResult: ToolResultBlockData }
  | { reasoning: ReasoningBlockData }
  | { cachePoint: CachePointBlockData }
  | { guardContent: GuardContentBlockData }
  | { audio: AudioBlockData }
  | { image: ImageBlockData }
  | { video: VideoBlockData }
  | { document: DocumentBlockData }
  | { citations: CitationsBlockData }
  | { injected: InjectedBlockData }
  | { summary: SummaryBlockData }
  | { serverTool: ServerToolBlockData }

export type ContentBlock =
  | TextBlock
  | ToolUseBlock
  | ToolResultBlock
  | ReasoningBlock
  | CachePointBlock
  | GuardContentBlock
  | AudioBlock
  | ImageBlock
  | VideoBlock
  | DocumentBlock
  | CitationsBlock
  | InjectedBlock
  | SummaryBlock
  | ServerToolBlock
  | UnknownBlock

/**
 * Offload method that replaced content with a placeholder.
 *
 * @experimental
 */
export type OffloadMethod = 'drop' | 'truncate' | 'summarize'

/**
 * Data for a text block.
 */
export interface TextBlockData {
  /**
   * Plain text content.
   */
  text: string
}

/**
 * Text content block within a message.
 */
export class TextBlock implements TextBlockData, JSONSerializable<TextBlockData> {
  /**
   * Discriminator for text content.
   */
  readonly type = 'textBlock' as const

  /**
   * Plain text content.
   */
  readonly text: string

  constructor(data: string) {
    this.text = data
  }

  /**
   * Serializes the TextBlock to a JSON-compatible TextBlockData object.
   * Called automatically by JSON.stringify().
   */
  toJSON(): TextBlockData {
    return { text: this.text }
  }

  /**
   * Creates a TextBlock instance from TextBlockData.
   *
   * @param data - TextBlockData to deserialize
   * @returns TextBlock instance
   */
  static fromJSON(data: TextBlockData): TextBlock {
    return new TextBlock(data.text)
  }
}

/**
 * Data for an offloaded block, as its constructor takes it. Serialization groups everything but the text under an
 * `offloaded` key, so these names stay free for {@link TextBlockData}.
 *
 * @experimental
 */
export interface OffloadedBlockData extends TextBlockData {
  /**
   * Offload method that left the placeholder.
   */
  method: OffloadMethod

  /**
   * Archive reference under which the original is retrievable; absent when it was not archived.
   */
  ref?: string

  /**
   * References of the placeholders this one replaced, oldest first, so the content behind them stays addressable
   * rather than reachable only through the archive entry this placeholder's own content was written to.
   */
  priorRefs?: readonly string[]

  /**
   * Size of the content this placeholder stands for, in tokens, including any placeholder it replaced; absent when
   * the token count could not measure it.
   */
  tokens?: number
}

/**
 * The text a context-manager strategy left in place of content it offloaded, recording what that content was.
 *
 * A text block to every reader of `agent.messages` and to every model provider — `type` stays `'textBlock'`, since
 * the content really is text — so only code that cares about the provenance narrows to it with `instanceof`.
 *
 * @experimental
 */
export class OffloadedBlock extends TextBlock implements OffloadedBlockData {
  /**
   * Offload method that left the placeholder.
   */
  readonly method: OffloadMethod

  /**
   * Archive reference under which the original is retrievable; absent when it was not archived.
   */
  readonly ref?: string

  /**
   * References of the placeholders this one replaced, oldest first, so the content behind them stays addressable.
   */
  readonly priorRefs?: readonly string[]

  /**
   * Size of the content this placeholder stands for, in tokens, including any placeholder it replaced; absent when
   * the token count could not measure it.
   */
  readonly tokens?: number

  constructor(data: OffloadedBlockData) {
    super(data.text)
    this.method = data.method
    if (data.ref !== undefined) this.ref = data.ref
    if (data.priorRefs !== undefined && data.priorRefs.length > 0) this.priorRefs = data.priorRefs
    if (data.tokens !== undefined) this.tokens = data.tokens
  }

  /**
   * Serializes the OffloadedBlock to a JSON-compatible object, with its provenance under `offloaded`.
   * Called automatically by JSON.stringify().
   *
   * One key holds the provenance so a text block's own data keeps the rest of the namespace, and so the presence of
   * that key alone decides whether stored data is a placeholder.
   */
  override toJSON(): TextBlockData & { offloaded: Omit<OffloadedBlockData, 'text'> } {
    return {
      text: this.text,
      offloaded: {
        method: this.method,
        ...(this.ref !== undefined && { ref: this.ref }),
        ...(this.priorRefs !== undefined && { priorRefs: this.priorRefs }),
        ...(this.tokens !== undefined && { tokens: this.tokens }),
      },
    }
  }

  /**
   * Creates an OffloadedBlock instance from its serialized form.
   *
   * @param data - Serialized placeholder to deserialize
   * @returns OffloadedBlock instance
   */
  static override fromJSON(data: TextBlockData & { offloaded: Omit<OffloadedBlockData, 'text'> }): OffloadedBlock {
    return new OffloadedBlock({ text: data.text, ...data.offloaded })
  }
}

/** Whether stored text-block data records an offload, so it deserializes back to an {@link OffloadedBlock}. */
function recordsOffload(data: TextBlockData): data is TextBlockData & { offloaded: Omit<OffloadedBlockData, 'text'> } {
  return 'offloaded' in data
}

/**
 * Data for a tool use block.
 */
export interface ToolUseBlockData {
  /**
   * The name of the tool to execute.
   */
  name: string

  /**
   * Unique identifier for this tool use instance.
   */
  toolUseId: string

  /**
   * The input parameters for the tool.
   * This can be any JSON-serializable value.
   */
  input: JSONValue

  /**
   * Reasoning signature from thinking models (e.g., Gemini).
   * Must be preserved and sent back to the model for multi-turn tool use.
   */
  reasoningSignature?: string

  /**
   * Provider-native data for the call, which goes back only to the provider that wrote it, such as the namespace the
   * OpenAI Responses API gives a tool its tool search loaded and needs back with the call.
   *
   * @experimental
   */
  providerData?: ProviderData
}

/**
 * Tool use content block.
 */
export class ToolUseBlock implements ToolUseBlockData, JSONSerializable<{ toolUse: ToolUseBlockData }> {
  /**
   * Discriminator for tool use content.
   */
  readonly type = 'toolUseBlock' as const

  /**
   * The name of the tool to execute.
   */
  readonly name: string

  /**
   * Unique identifier for this tool use instance.
   */
  readonly toolUseId: string

  /**
   * The input parameters for the tool.
   * This can be any JSON-serializable value.
   */
  readonly input: JSONValue

  /**
   * Reasoning signature from thinking models (e.g., Gemini).
   * Must be preserved and sent back to the model for multi-turn tool use.
   */
  readonly reasoningSignature?: string

  /**
   * Provider-native data for the call, which goes back only to the provider that wrote it, such as the namespace the
   * OpenAI Responses API gives a tool its tool search loaded and needs back with the call.
   *
   * @experimental
   */
  readonly providerData?: ProviderData

  constructor(data: ToolUseBlockData) {
    this.name = data.name
    this.toolUseId = data.toolUseId
    this.input = data.input
    if (data.reasoningSignature !== undefined) {
      this.reasoningSignature = data.reasoningSignature
    }
    if (data.providerData !== undefined) {
      this.providerData = data.providerData
    }
  }

  /**
   * Serializes the ToolUseBlock to a JSON-compatible ContentBlockData object.
   * Called automatically by JSON.stringify().
   */
  toJSON(): { toolUse: ToolUseBlockData } {
    return {
      toolUse: omitUndefined({
        name: this.name,
        toolUseId: this.toolUseId,
        input: this.input,
        reasoningSignature: this.reasoningSignature,
        providerData: this.providerData,
      }),
    }
  }

  /**
   * Creates a ToolUseBlock instance from its wrapped data format.
   *
   * @param data - Wrapped ToolUseBlockData to deserialize
   * @returns ToolUseBlock instance
   */
  static fromJSON(data: { toolUse: ToolUseBlockData }): ToolUseBlock {
    return new ToolUseBlock(data.toolUse)
  }
}

/**
 * Content within a tool result.
 * Can be text, structured JSON data, media blocks (image, video, document), or a tool reference.
 *
 * This is a discriminated union where the object key determines the content format.
 */
export type ToolResultContentData =
  | TextBlockData
  | JsonBlockData
  | { image: ImageBlockData }
  | { video: VideoBlockData }
  | { document: DocumentBlockData }
  | { toolReference: ToolReferenceBlockData }

export type ToolResultContent =
  TextBlock | JsonBlock | ImageBlock | VideoBlock | DocumentBlock | ToolReferenceBlock | UnknownBlock

/**
 * Data for a tool reference block.
 */
export interface ToolReferenceBlockData {
  /**
   * Name of the tool the result loads.
   */
  name: string
}

/**
 * A tool whose input schema a tool result loads. The SDK's loaders, `load_tools` and `search_tools`, return one for
 * each tool they load, and any tool can return them too, such as a custom loader that searches the tool catalog.
 *
 * It reaches the model as a reference only when the model defers tools natively
 * (`modelInfo.capabilities.deferredToolLoading` is `'native'`), the request defers this tool, and the tool result holds
 * only such references, which on OpenAI's Responses API must also be a loader's result; the provider then sends a
 * reference the API expands into the tool's definition. Otherwise the model gets the parameters of the request's tool
 * with this name as text, so a tool that changed is shown as it is now.
 *
 * @example
 * ```typescript
 * new ToolReferenceBlock({ name: weatherTool.name })
 * ```
 */
export class ToolReferenceBlock
  implements ToolReferenceBlockData, JSONSerializable<{ toolReference: ToolReferenceBlockData }>
{
  /**
   * Discriminator for tool reference content.
   */
  readonly type = 'toolReferenceBlock' as const

  /**
   * Name of the tool the result loads.
   */
  readonly name: string

  constructor(data: ToolReferenceBlockData) {
    this.name = data.name
  }

  /**
   * Serializes the ToolReferenceBlock to a JSON-compatible ToolResultContentData object.
   * Called automatically by JSON.stringify().
   */
  toJSON(): { toolReference: ToolReferenceBlockData } {
    return { toolReference: { name: this.name } }
  }

  /**
   * Creates a ToolReferenceBlock instance from its wrapped data format.
   *
   * @param data - Wrapped ToolReferenceBlockData to deserialize
   * @returns ToolReferenceBlock instance
   */
  static fromJSON(data: { toolReference: ToolReferenceBlockData }): ToolReferenceBlock {
    return new ToolReferenceBlock({ name: data.toolReference.name })
  }
}

/**
 * Data for a tool result block.
 */
export interface ToolResultBlockData {
  /**
   * The ID of the tool use that this result corresponds to.
   */
  toolUseId: string

  /**
   * Status of the tool execution.
   */
  status: 'success' | 'error'

  /**
   * The content returned by the tool.
   */
  content: ToolResultContentData[]

  /**
   * The original error object when status is 'error'.
   * Available for inspection by hooks, error handlers, and agent loop.
   * Tools must wrap non-Error thrown values into Error objects.
   */
  error?: Error
}

/**
 * Tool result content block.
 */
export class ToolResultBlock implements JSONSerializable<{ toolResult: ToolResultBlockData }> {
  /**
   * Discriminator for tool result content.
   */
  readonly type = 'toolResultBlock' as const

  /**
   * The ID of the tool use that this result corresponds to.
   */
  readonly toolUseId: string

  /**
   * Status of the tool execution.
   */
  readonly status: 'success' | 'error'

  /**
   * The content returned by the tool.
   */
  readonly content: ToolResultContent[]

  /**
   * The original error object when status is 'error'.
   * Available for inspection by hooks, error handlers, and agent loop.
   * Tools must wrap non-Error thrown values into Error objects.
   */
  readonly error?: Error

  constructor(data: { toolUseId: string; status: 'success' | 'error'; content: ToolResultContent[]; error?: Error }) {
    this.toolUseId = data.toolUseId
    this.status = data.status
    this.content = data.content
    if (data.error !== undefined) {
      this.error = data.error
    }
  }

  /**
   * A shallow copy of this result with the given content in place of its own. The copy keeps this result's tool use
   * id, status, and error. Content left out, or set to `undefined`, keeps this result's content.
   *
   * @param overrides - The content of the copy
   * @returns The copy
   *
   * @experimental
   */
  with(overrides: { content?: ToolResultContent[] }): ToolResultBlock {
    return new ToolResultBlock({
      toolUseId: this.toolUseId,
      status: this.status,
      content: overrides.content ?? this.content,
      ...(this.error !== undefined && { error: this.error }),
    })
  }

  /**
   * Serializes the ToolResultBlock to a JSON-compatible ContentBlockData object.
   * Called automatically by JSON.stringify().
   * Note: The error field is not serialized (deferred for future implementation).
   */
  toJSON(): { toolResult: ToolResultBlockData } {
    return {
      toolResult: {
        toolUseId: this.toolUseId,
        status: this.status,
        content: this.content.map((block) => block.toJSON() as ToolResultContentData),
      },
    }
  }

  /**
   * Creates a ToolResultBlock instance from its wrapped data format. Content of a type this version does not
   * recognize becomes an {@link UnknownBlock}, so data a newer SDK version saved still loads.
   *
   * @param data - Wrapped ToolResultBlockData to deserialize
   * @returns ToolResultBlock instance
   */
  static fromJSON(data: { toolResult: ToolResultBlockData }): ToolResultBlock {
    return toolResultBlockFromData(data, keepUnknown())
  }
}

function toolResultBlockFromData(data: { toolResult: ToolResultBlockData }, onUnknown: OnUnknown): ToolResultBlock {
  return new ToolResultBlock({
    toolUseId: data.toolResult.toolUseId,
    status: data.toolResult.status,
    content: data.toolResult.content.map((entry) => parseToolResultContent(entry, onUnknown)),
  })
}

/**
 * Converts a single ToolResultContentData to a ToolResultContent class instance.
 *
 * @param data - The tool result content data to convert
 * @returns A ToolResultContent instance of the appropriate type
 * @throws Error if the content data type is unknown
 */
export function toolResultContentFromData(data: ToolResultContentData): ToolResultContent {
  return parseToolResultContent(data, rejectUnknown)
}

function parseToolResultContent(data: ToolResultContentData, onUnknown: OnUnknown): ToolResultContent {
  // An instance records its offload in its own fields, not under `offloaded`, so converting it would strip them.
  if (data instanceof OffloadedBlock) return data
  if ('text' in data) return recordsOffload(data) ? OffloadedBlock.fromJSON(data) : new TextBlock(data.text)
  if ('json' in data) return new JsonBlock(data)
  if ('image' in data) return ImageBlock.fromJSON(data as { image: ImageBlockData })
  if ('video' in data) return VideoBlock.fromJSON(data as { video: VideoBlockData })
  if ('document' in data) return DocumentBlock.fromJSON(data as { document: DocumentBlockData })
  if ('toolReference' in data) return ToolReferenceBlock.fromJSON(data)
  return onUnknown(data, 'ToolResultContentData')
}

/**
 * Provider-native reasoning that only a model whose model info names its `provider` tag can replay.
 *
 * Written by an SDK model provider; every other model receives only the block's text. For a signature that is
 * every model of the signing vendor.
 */
export interface ReasoningProviderData {
  /**
   * The format tag of the provider that wrote it: `'openai_responses'`, or the vendor that signed it (`'anthropic'`,
   * `'google'`).
   */
  provider: string

  /**
   * The model that produced the reasoning.
   */
  modelId: string

  /**
   * The provider's own JSON payload; private to that provider and not a stable shape. Empty when the block's own
   * fields already hold everything, as for a signature.
   */
  data: { [key: string]: JSONValue }
}

/**
 * Provider-private data a block carries, which goes back only to a model that takes the provider's format: the shape
 * {@link ReasoningProviderData} has, under a name that isn't specific to reasoning.
 */
export type ProviderData = ReasoningProviderData

/**
 * Data for a reasoning block.
 */
export interface ReasoningBlockData {
  /**
   * The text content of the reasoning process.
   */
  text?: string

  /**
   * A cryptographic signature for verification purposes.
   */
  signature?: string

  /**
   * The redacted content of the reasoning process.
   */
  redactedContent?: Uint8Array

  /**
   * Provider-native reasoning, sent only to models that take it back.
   */
  providerData?: ReasoningProviderData
}

/**
 * Reasoning content block within a message.
 */
export class ReasoningBlock
  implements ReasoningBlockData, JSONSerializable<{ reasoning: Serialized<ReasoningBlockData> }>
{
  /**
   * Discriminator for reasoning content.
   */
  readonly type = 'reasoningBlock' as const

  /**
   * The text content of the reasoning process.
   */
  readonly text?: string

  /**
   * A cryptographic signature for verification purposes.
   */
  readonly signature?: string

  /**
   * The redacted content of the reasoning process.
   */
  readonly redactedContent?: Uint8Array

  /**
   * Provider-native reasoning, sent only to models that take it back.
   */
  readonly providerData?: ReasoningProviderData

  constructor(data: ReasoningBlockData) {
    if (data.text !== undefined) {
      this.text = data.text
    }
    if (data.signature !== undefined) {
      this.signature = data.signature
    }
    if (data.redactedContent !== undefined) {
      this.redactedContent = data.redactedContent
    }
    if (data.providerData !== undefined) {
      this.providerData = data.providerData
    }
  }

  /**
   * Serializes the ReasoningBlock to a JSON-compatible ContentBlockData object.
   * Called automatically by JSON.stringify().
   * Uint8Array redactedContent is encoded as base64 string.
   */
  toJSON(): { reasoning: Serialized<ReasoningBlockData> } {
    return {
      reasoning: omitUndefined({
        text: this.text,
        signature: this.signature,
        redactedContent: this.redactedContent ? encodeBase64(this.redactedContent) : undefined,
        providerData: this.providerData,
      }),
    }
  }

  /**
   * Creates a ReasoningBlock instance from its wrapped data format.
   * Base64-encoded redactedContent is decoded back to Uint8Array.
   *
   * @param data - Wrapped ReasoningBlockData to deserialize (accepts both string and Uint8Array for redactedContent)
   * @returns ReasoningBlock instance
   */
  static fromJSON(data: { reasoning: MaybeSerializedInput<ReasoningBlockData> }): ReasoningBlock {
    const reasoning = data.reasoning
    const result: ReasoningBlockData = {}
    if (reasoning.text !== undefined) {
      result.text = reasoning.text
    }
    if (reasoning.signature !== undefined) {
      result.signature = reasoning.signature
    }
    if (reasoning.redactedContent !== undefined) {
      result.redactedContent =
        typeof reasoning.redactedContent === 'string'
          ? decodeBase64(reasoning.redactedContent)
          : reasoning.redactedContent
    }
    if (reasoning.providerData !== undefined) {
      result.providerData = reasoning.providerData
    }
    return new ReasoningBlock(result)
  }
}

/**
 * Data for a cache point block.
 */
export interface CachePointBlockData {
  /**
   * The cache type. Currently only 'default' is supported.
   */
  cacheType: 'default'

  /**
   * Optional TTL for the cache entry. When omitted, the provider's default TTL is used.
   *
   * The accepted value space is provider-specific. For example, the Bedrock provider only
   * accepts the values defined by `BedrockCacheTTL` (`'5m'` and `'1h'`). Other providers
   * may accept different values or ignore this field.
   */
  ttl?: string
}

/**
 * Cache point block for prompt caching.
 * Marks a position in a message or system prompt where caching should occur.
 */
export class CachePointBlock implements CachePointBlockData, JSONSerializable<{ cachePoint: CachePointBlockData }> {
  /**
   * Discriminator for cache point.
   */
  readonly type = 'cachePointBlock' as const

  /**
   * The cache type. Currently only 'default' is supported.
   */
  readonly cacheType: 'default'

  /**
   * Optional TTL for the cache entry. See {@link CachePointBlockData.ttl} for the
   * provider-specific value space.
   */
  readonly ttl?: string

  constructor(data: CachePointBlockData) {
    this.cacheType = data.cacheType
    if (data.ttl !== undefined) {
      this.ttl = data.ttl
    }
  }

  /**
   * Serializes the CachePointBlock to a JSON-compatible ContentBlockData object.
   * Called automatically by JSON.stringify().
   */
  toJSON(): { cachePoint: CachePointBlockData } {
    return {
      cachePoint: {
        cacheType: this.cacheType,
        ...(this.ttl !== undefined && { ttl: this.ttl }),
      },
    }
  }

  /**
   * Creates a CachePointBlock instance from its wrapped data format.
   *
   * @param data - Wrapped CachePointBlockData to deserialize
   * @returns CachePointBlock instance
   */
  static fromJSON(data: { cachePoint: CachePointBlockData }): CachePointBlock {
    return new CachePointBlock(data.cachePoint)
  }
}

/**
 * Data for a summary block.
 */
export interface SummaryBlockData {
  /**
   * Name of the provider that wrote the summary server-side, for example `'anthropic'`.
   */
  provider?: string

  /**
   * Signature the provider returned with the summary, sent back unchanged.
   */
  signature?: string

  /**
   * The summary text.
   */
  text: string
}

/**
 * A summary of earlier conversation history that takes the summarized messages' place.
 *
 * Through an agent, a model without `serverSideSummary`, or one that did not write it (`provider`), gets the text.
 */
export class SummaryBlock implements SummaryBlockData, JSONSerializable<{ summary: SummaryBlockData }> {
  /**
   * Discriminator for summary content.
   */
  readonly type = 'summaryBlock' as const

  /**
   * Name of the provider that wrote the summary server-side, for example `'anthropic'`.
   */
  readonly provider?: string

  /**
   * Signature the provider returned with the summary, sent back unchanged.
   */
  readonly signature?: string

  /**
   * The summary text.
   */
  readonly text: string

  constructor(data: SummaryBlockData) {
    if (data.provider != null) this.provider = data.provider
    if (data.signature != null) this.signature = data.signature
    this.text = data.text
  }

  /**
   * Serializes the SummaryBlock to a JSON-compatible ContentBlockData object.
   * Called automatically by JSON.stringify().
   */
  toJSON(): { summary: SummaryBlockData } {
    return {
      summary: {
        ...(this.provider !== undefined && { provider: this.provider }),
        ...(this.signature !== undefined && { signature: this.signature }),
        text: this.text,
      },
    }
  }

  /**
   * Creates a SummaryBlock instance from its wrapped data format.
   *
   * @param data - Wrapped SummaryBlockData to deserialize
   * @returns SummaryBlock instance
   */
  static fromJSON(data: { summary: SummaryBlockData }): SummaryBlock {
    return new SummaryBlock(data.summary)
  }
}

/**
 * Data for a server tool block.
 *
 * @experimental
 */
export interface ServerToolBlockData {
  /**
   * Names of the tools the block loaded into the model's context, as a tool search result does; empty for the call
   * and for a search that loaded none. This is the part of the block that reaches every other model.
   */
  loadedTools: string[]

  /**
   * The provider's own content block or output item, which goes back to a natively deferring model of that provider.
   */
  providerData: ProviderData
}

/**
 * A call to a tool the provider runs itself, or its result, such as the provider's tool search. The agent never runs
 * it. It sits in the assistant message as the provider wrote it, unlike a {@link ToolReferenceBlock}, which an SDK tool
 * returns in a tool result. A model that takes the provider's format and defers tools natively gets it back, and every
 * other model leaves it out.
 *
 * @experimental
 */
export class ServerToolBlock implements ServerToolBlockData, JSONSerializable<{ serverTool: ServerToolBlockData }> {
  /**
   * Discriminator for server tool content.
   */
  readonly type = 'serverToolBlock' as const

  /**
   * Names of the tools the block loaded into the model's context, as a tool search result does.
   */
  readonly loadedTools: string[]

  /**
   * The provider's own content block or output item.
   */
  readonly providerData: ProviderData

  constructor(data: ServerToolBlockData) {
    this.loadedTools = [...data.loadedTools]
    this.providerData = data.providerData
  }

  /**
   * Serializes the ServerToolBlock to a JSON-compatible ContentBlockData object.
   * Called automatically by JSON.stringify().
   */
  toJSON(): { serverTool: ServerToolBlockData } {
    return { serverTool: { loadedTools: [...this.loadedTools], providerData: this.providerData } }
  }

  /**
   * Creates a ServerToolBlock instance from its wrapped data format.
   *
   * @param data - Wrapped ServerToolBlockData to deserialize
   * @returns ServerToolBlock instance
   */
  static fromJSON(data: { serverTool: ServerToolBlockData }): ServerToolBlock {
    return new ServerToolBlock(data.serverTool)
  }
}

/**
 * Data for a JSON block.
 */
export interface JsonBlockData {
  /**
   * Structured JSON data.
   */
  json: JSONValue
}

/**
 * JSON content block within a message.
 * Used for structured data returned from tools or model responses.
 */
export class JsonBlock implements JsonBlockData, JSONSerializable<JsonBlockData> {
  /**
   * Discriminator for JSON content.
   */
  readonly type = 'jsonBlock' as const

  /**
   * Structured JSON data.
   */
  readonly json: JSONValue

  constructor(data: JsonBlockData) {
    this.json = data.json
  }

  /**
   * Serializes the JsonBlock to a JSON-compatible JsonBlockData object.
   * Called automatically by JSON.stringify().
   */
  toJSON(): JsonBlockData {
    return { json: this.json }
  }

  /**
   * Creates a JsonBlock instance from JsonBlockData.
   *
   * @param data - JsonBlockData to deserialize
   * @returns JsonBlock instance
   */
  static fromJSON(data: JsonBlockData): JsonBlock {
    return new JsonBlock(data)
  }
}

/**
 * Reason why the model stopped generating content.
 *
 * - `cancelled` - Agent invocation was cancelled via `agent.cancel()`
 * - `contentFiltered` - Content was filtered by safety mechanisms
 * - `endTurn` - Natural end of the model's turn
 * - `guardrailIntervened` - A guardrail policy stopped generation
 * - `checkpoint` - Agent paused at a cycle boundary for durable execution (experimental; see experimental checkpoint module)
 * - `interrupt` - Agent execution was interrupted for human input
 * - `maxTokens` - The model provider's per-call token cap was reached
 * - `limitOutputTokens` - Agent loop stopped because `InvokeOptions.limits.outputTokens` was reached
 * - `limitStructuredOutputAttempts` - Agent loop stopped because `InvokeOptions.limits.structuredOutputAttempts` was reached
 * - `limitTotalTokens` - Agent loop stopped because `InvokeOptions.limits.totalTokens` was reached
 * - `limitTurns` - Agent loop stopped because `InvokeOptions.limits.turns` was reached
 * - `pauseTurn` - Model paused a long-running turn; the response should be sent back to continue
 * - `refusal` - A streaming classifier intervened to handle a potential policy violation
 * - `stopSequence` - A stop sequence was encountered
 * - `toolUse` - Model wants to use a tool
 * - `modelContextWindowExceeded` - The response filled the model's context window
 */
export type StopReason =
  | 'cancelled'
  | 'checkpoint'
  | 'contentFiltered'
  | 'endTurn'
  | 'guardrailIntervened'
  | 'interrupt'
  | 'maxTokens'
  | 'limitOutputTokens'
  | 'limitStructuredOutputAttempts'
  | 'limitTotalTokens'
  | 'limitTurns'
  | 'pauseTurn'
  | 'refusal'
  | 'stopSequence'
  | 'toolUse'
  | 'modelContextWindowExceeded'
  | (string & {}) // Allow any string while preserving autocomplete for known values

/**
 * Stop reasons for a call that stopped because a limit ({@link InvokeOptions.limits}) was reached.
 *
 * @internal
 */
export const LIMIT_STOP_REASONS = new Set<StopReason>([
  'limitTurns',
  'limitTotalTokens',
  'limitOutputTokens',
  'limitStructuredOutputAttempts',
])

/**
 * Explains that a nested call stopped because a limit (its own or the request's) was reached, so its answer is incomplete.
 *
 * @param agentName - Name of the agent that stopped
 * @param stopReason - The limit stop reason it returned
 * @returns The message to surface in place of the agent's answer
 * @internal
 */
export function limitStopMessage(agentName: string, stopReason: StopReason): string {
  return `Agent '${agentName}' stopped early (${stopReason}): a limit on this call was reached, so its answer is incomplete`
}

/**
 * System prompt for guiding model behavior.
 * Can be a simple string or an array of content blocks for advanced caching.
 *
 * @example
 * ```typescript
 * // Simple string
 * const prompt: SystemPrompt = 'You are a helpful assistant'
 *
 * // Array with cache points for advanced caching
 * const prompt: SystemPrompt = [
 *   { textBlock: new TextBlock('You are a helpful assistant') },
 *   { textBlock: new TextBlock(largeContextDocument) },
 *   { cachePointBlock: new CachePointBlock({ cacheType: 'default' }) }
 * ]
 * ```
 */
export type SystemPrompt = string | SystemContentBlock[]

/**
 * Data representation of a system prompt.
 * Can be a simple string or an array of system content block data for advanced caching.
 *
 * This is the data interface counterpart to SystemPrompt, following the "Data" pattern.
 */
export type SystemPromptData = string | SystemContentBlockData[]

/**
 * Converts SystemPromptData to SystemPrompt by converting data blocks to class instances.
 * If already in SystemPrompt format (class instances), returns as-is.
 *
 * @param data - System prompt data to convert
 * @returns SystemPrompt with class-based content blocks
 */
export function systemPromptFromData(data: SystemPromptData | SystemPrompt): SystemPrompt {
  if (typeof data === 'string') {
    return data
  }

  // Convert data format to class instances
  return data.map((block) => {
    if ('type' in block) {
      return block
    } else if ('cachePoint' in block) {
      return new CachePointBlock(block.cachePoint)
    } else if ('guardContent' in block) {
      return new GuardContentBlock(block.guardContent)
    } else if ('text' in block) {
      return new TextBlock(block.text)
    } else {
      throw new Error('Unknown SystemContentBlockData type')
    }
  })
}

/**
 * Converts a SystemPrompt to its data representation for serialization.
 *
 * @param prompt - System prompt to convert (string or content block array)
 * @returns SystemPromptData suitable for JSON serialization
 */
export function systemPromptToData(prompt: SystemPrompt): SystemPromptData {
  if (typeof prompt === 'string') {
    return prompt
  }
  // Convert content blocks to their data representation
  return prompt.map((block: SystemContentBlock) => block.toJSON()) as SystemContentBlockData[]
}

/**
 * Creates a deep copy of a SystemPrompt by round-tripping through serialization.
 */
export function cloneSystemPrompt(prompt: SystemPrompt): SystemPrompt {
  return systemPromptFromData(systemPromptToData(prompt))
}

/**
 * A block of content within a system prompt.
 * Supports text content, cache points, and guard content for prompt caching and guardrail evaluation.
 *
 * This is a discriminated union where the object key determines the block format.
 */
export type SystemContentBlockData =
  TextBlockData | { cachePoint: CachePointBlockData } | { guardContent: GuardContentBlockData }

export type SystemContentBlock = TextBlock | CachePointBlock | GuardContentBlock

/**
 * Qualifier for guard content.
 * Specifies how the content should be evaluated by guardrails.
 *
 * - `grounding_source` - Content to check for grounding/factuality
 * - `query` - User query to evaluate
 * - `guard_content` - General content for guardrail evaluation
 */
export type GuardQualifier = 'grounding_source' | 'query' | 'guard_content'

/**
 * Image format for guard content.
 * Only formats supported by Bedrock guardrails.
 */
export type GuardImageFormat = 'png' | 'jpeg'

/**
 * Source for guard content image.
 * Only supports raw bytes.
 */
export type GuardImageSource = { bytes: Uint8Array }

/**
 * Text content to be evaluated by guardrails.
 */
export interface GuardContentText {
  /**
   * Qualifiers that specify how this content should be evaluated.
   */
  qualifiers: GuardQualifier[]

  /**
   * The text content to be evaluated.
   */
  text: string
}

/**
 * Image content to be evaluated by guardrails.
 */
export interface GuardContentImage {
  /**
   * Image format.
   */
  format: GuardImageFormat

  /**
   * Image source (bytes only).
   */
  source: GuardImageSource
}

/**
 * Data for a guard content block.
 * Can contain either text or image content for guardrail evaluation.
 */
export interface GuardContentBlockData {
  /**
   * Text content with evaluation qualifiers.
   */
  text?: GuardContentText

  /**
   * Image content with evaluation qualifiers.
   */
  image?: GuardContentImage
}

/**
 * Guard content block for guardrail evaluation.
 * Marks content that should be evaluated by guardrails for safety, grounding, or other policies.
 * Can be used in both message content and system prompts.
 */
export class GuardContentBlock
  implements GuardContentBlockData, JSONSerializable<{ guardContent: Serialized<GuardContentBlockData> }>
{
  /**
   * Discriminator for guard content.
   */
  readonly type = 'guardContentBlock' as const

  /**
   * Text content with evaluation qualifiers.
   */
  readonly text?: GuardContentText

  /**
   * Image content with evaluation qualifiers.
   */
  readonly image?: GuardContentImage

  constructor(data: GuardContentBlockData) {
    if (!data.text && !data.image) {
      throw new Error('GuardContentBlock must have either text or image content')
    }
    if (data.text && data.image) {
      throw new Error('GuardContentBlock cannot have both text and image content')
    }
    if (data.text) {
      this.text = data.text
    }
    if (data.image) {
      this.image = data.image
    }
  }

  /**
   * Serializes the GuardContentBlock to a JSON-compatible ContentBlockData object.
   * Called automatically by JSON.stringify().
   * Uint8Array image bytes are encoded as base64 string.
   */
  toJSON(): { guardContent: Serialized<GuardContentBlockData> } {
    const data: Serialized<GuardContentBlockData> = {}
    if (this.text) {
      data.text = this.text
    }
    if (this.image) {
      data.image = {
        format: this.image.format,
        source: { bytes: encodeBase64(this.image.source.bytes) },
      }
    }
    return { guardContent: data }
  }

  /**
   * Creates a GuardContentBlock instance from its wrapped data format.
   * Base64-encoded image bytes are decoded back to Uint8Array.
   *
   * @param data - Wrapped GuardContentBlockData to deserialize (accepts both string and Uint8Array for image bytes)
   * @returns GuardContentBlock instance
   */
  static fromJSON(data: { guardContent: MaybeSerializedInput<GuardContentBlockData> }): GuardContentBlock {
    const guardContent = data.guardContent
    const result: GuardContentBlockData = {}
    if (guardContent.text) {
      result.text = guardContent.text
    }
    if (guardContent.image) {
      const bytes = guardContent.image.source.bytes
      result.image = {
        format: guardContent.image.format,
        source: {
          bytes: typeof bytes === 'string' ? decodeBase64(bytes) : bytes,
        },
      }
    }
    return new GuardContentBlock(result)
  }
}

/**
 * Data for an injected block.
 */
export interface InjectedBlockData {
  /**
   * Text the app adds to the user turn.
   */
  text: string

  /**
   * Name of the component that added the text, such as a `ContextInjector`'s name.
   */
  source: string
}

/**
 * Text the app adds to a user turn, such as a reminder, kept apart from the user's own words so readers of
 * `agent.messages` can skip it. `ContextInjector` writes its text as injected blocks. It belongs in a user message,
 * after the existing content; in any other message it is left out.
 *
 * When the model takes temporary messages (`modelInfo.capabilities.temporaryMessages`), the provider sends it as
 * a system message the model reads only until the next user message, which the model ranks above the user. Every
 * other model receives only the latest user message's injected text, as plain text. Keep content from outside the
 * conversation, such as tool output or retrieved documents, out of it.
 *
 * The text is kept under `injected`, the same shape as the saved data, so an InjectedBlock is never read as a
 * {@link TextBlock}.
 *
 * @example
 * ```typescript
 * const message = new Message({
 *   role: 'user',
 *   content: [new TextBlock('Refactor the tokenizer.'), new InjectedBlock({ text: 'cwd: /repo', source: 'env' })],
 * })
 * ```
 */
export class InjectedBlock implements JSONSerializable<{ injected: InjectedBlockData }> {
  /**
   * Discriminator for injected content.
   */
  readonly type = 'injectedBlock' as const

  /**
   * The injected data: the text the app adds to the user turn and the component that added it.
   */
  readonly injected: InjectedBlockData

  constructor(data: InjectedBlockData) {
    this.injected = { text: data.text, source: data.source }
  }

  /**
   * Serializes the InjectedBlock to a JSON-compatible ContentBlockData object.
   * Called automatically by JSON.stringify().
   */
  toJSON(): { injected: InjectedBlockData } {
    return { injected: { text: this.injected.text, source: this.injected.source } }
  }

  /**
   * Creates an InjectedBlock instance from its wrapped data format.
   *
   * @param data - Wrapped InjectedBlockData to deserialize
   * @returns InjectedBlock instance
   */
  static fromJSON(data: { injected: InjectedBlockData }): InjectedBlock {
    return new InjectedBlock(data.injected)
  }
}

/**
 * Content block of a type this SDK version does not recognize, kept when restoring data a newer version saved.
 * Holds the raw data so it serializes back unchanged. Model providers skip it.
 */
export class UnknownBlock implements JSONSerializable<Record<string, unknown>> {
  /**
   * Discriminator for unrecognized content.
   */
  readonly type = 'unknownBlock' as const

  /**
   * The raw content block data.
   */
  readonly data: Record<string, unknown>

  constructor(data: Record<string, unknown>) {
    this.data = data
  }

  /**
   * Returns the raw content block data unchanged.
   * Called automatically by JSON.stringify().
   */
  toJSON(): Record<string, unknown> {
    return this.data
  }

  /**
   * Creates an UnknownBlock instance from raw content block data.
   *
   * @param data - Raw content block data
   * @returns UnknownBlock instance
   */
  static fromJSON(data: Record<string, unknown>): UnknownBlock {
    return new UnknownBlock(data)
  }
}

/**
 * Converts ContentBlockData to a ContentBlock instance.
 * Handles all content block types including text, tool use/result, reasoning, cache points, guard content, injected, and media blocks.
 *
 * @param data - The content block data to convert
 * @returns A ContentBlock instance of the appropriate type
 * @throws Error if the content block type is unknown
 */
export function contentBlockFromData(data: ContentBlockData): ContentBlock {
  return parseContentBlock(data, rejectUnknown)
}

/**
 * Converts content block data the SDK saved earlier, such as in a snapshot, to a ContentBlock instance.
 * Unlike {@link contentBlockFromData}, data of a type this version does not recognize becomes an
 * {@link UnknownBlock}, also inside a tool result, so data saved by a newer version still loads.
 *
 * @param data - The saved content block data
 * @param options - `warn: false` skips the warning, for a block that was already loaded once
 * @returns A ContentBlock instance of the appropriate type
 * @internal
 */
export function contentBlockFromSavedData(data: ContentBlockData, options: { warn?: boolean } = {}): ContentBlock {
  return parseContentBlock(data, keepUnknown(options))
}

/**
 * What a parser does with data of a type this version does not recognize, at any depth: caller input throws, and
 * data the SDK saved becomes an {@link UnknownBlock}.
 */
type OnUnknown = (data: object, kind: string) => UnknownBlock

const rejectUnknown: OnUnknown = (_data, kind) => {
  throw new Error(`Unknown ${kind} type`)
}

function keepUnknown(options: { warn?: boolean } = {}): OnUnknown {
  return (data) => {
    if (options.warn !== false) {
      logger.warn(
        `block_keys=<${Object.keys(data).join(',')}> | unrecognized content block type | keeping it in history and leaving it out of model requests | if a newer sdk version saved it, upgrade to use it`
      )
    }
    return UnknownBlock.fromJSON(data as Record<string, unknown>)
  }
}

function parseContentBlock(data: ContentBlockData, onUnknown: OnUnknown): ContentBlock {
  // An instance records its offload in its own fields, not under `offloaded`, so converting it would strip them.
  if (data instanceof OffloadedBlock) return data
  if ('text' in data) {
    return recordsOffload(data) ? OffloadedBlock.fromJSON(data) : new TextBlock(data.text)
  } else if ('toolUse' in data) {
    return new ToolUseBlock(data.toolUse)
  } else if ('toolResult' in data) {
    return toolResultBlockFromData(data, onUnknown)
  } else if ('reasoning' in data) {
    return ReasoningBlock.fromJSON(data)
  } else if ('cachePoint' in data) {
    return CachePointBlock.fromJSON(data)
  } else if ('guardContent' in data) {
    return GuardContentBlock.fromJSON(data)
  } else if ('audio' in data) {
    return AudioBlock.fromJSON(data)
  } else if ('image' in data) {
    return ImageBlock.fromJSON(data)
  } else if ('video' in data) {
    return VideoBlock.fromJSON(data)
  } else if ('document' in data) {
    return DocumentBlock.fromJSON(data)
  } else if ('citations' in data) {
    return CitationsBlock.fromJSON(data)
  } else if ('injected' in data) {
    return InjectedBlock.fromJSON(data)
  } else if ('summary' in data) {
    return SummaryBlock.fromJSON(data)
  } else if ('serverTool' in data) {
    return ServerToolBlock.fromJSON(data)
  }
  return onUnknown(data, 'ContentBlockData')
}
