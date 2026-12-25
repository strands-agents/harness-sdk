import type { JSONSerializable, Serialized } from './json.js'
import { omitUndefined } from './json.js'
import { TextBlock, type TextBlockData } from './messages.js'

/**
 * Citation types for document citation content blocks.
 *
 * Citations are returned by models when document citations are enabled.
 * They are output-only blocks that appear in conversation history.
 */

/**
 * Discriminated union of citation location types.
 * Each variant uses a `type` field to identify the location kind.
 */
export type CitationLocation =
  | {
      /**
       * Location referencing character positions within a document.
       */
      type: 'documentChar'

      /**
       * Index of the source document.
       */
      documentIndex: number

      /**
       * Start character position.
       */
      start: number

      /**
       * End character position.
       */
      end: number
    }
  | {
      /**
       * Location referencing page positions within a document.
       */
      type: 'documentPage'

      /**
       * Index of the source document.
       */
      documentIndex: number

      /**
       * Start page number.
       */
      start: number

      /**
       * End page number.
       */
      end: number
    }
  | {
      /**
       * Location referencing chunk positions within a document.
       */
      type: 'documentChunk'

      /**
       * Index of the source document.
       */
      documentIndex: number

      /**
       * Start chunk index.
       */
      start: number

      /**
       * End chunk index.
       */
      end: number
    }
  | {
      /**
       * Location referencing a search result.
       */
      type: 'searchResult'

      /**
       * Index of the search result.
       */
      searchResultIndex: number

      /**
       * Start position within the search result.
       */
      start: number

      /**
       * End position within the search result.
       */
      end: number
    }
  | {
      /**
       * Location referencing a web URL.
       */
      type: 'web'

      /**
       * The URL of the web source.
       */
      url: string

      /**
       * The domain of the web source.
       */
      domain?: string
    }

/**
 * Source content referenced by a citation.
 * Modeled as a union type for future extensibility.
 */
export type CitationSourceContent = { text: string }

/**
 * Generated content associated with a citation.
 * Modeled as a union type for future extensibility.
 */
export type CitationGeneratedContent = { text: string }

/**
 * A single citation linking generated content to a source location.
 */
export interface Citation {
  /**
   * The location of the cited source.
   */
  location: CitationLocation

  /**
   * The source identifier string.
   */
  source: string

  /**
   * The source content referenced by this citation.
   */
  sourceContent: CitationSourceContent[]

  /**
   * Title of the cited source.
   */
  title: string
}

/**
 * Data for a citations content block.
 */
export interface CitationsBlockData {
  /**
   * Array of citations linking generated content to source locations.
   */
  citations: Citation[]

  /**
   * The generated content associated with these citations.
   */
  content: CitationGeneratedContent[]
}

/**
 * Citations content block within a message.
 * Returned by models when document citations are enabled.
 * This is an output-only block — users do not construct these directly.
 */
export class CitationsBlock
  implements CitationsBlockData, JSONSerializable<{ citations: Serialized<CitationsBlockData> }>
{
  /**
   * Discriminator for citations content.
   */
  readonly type = 'citationsBlock' as const

  /**
   * Array of citations linking generated content to source locations.
   */
  readonly citations: Citation[]

  /**
   * The generated content associated with these citations.
   */
  readonly content: CitationGeneratedContent[]

  constructor(data: CitationsBlockData) {
    this.citations = data.citations
    this.content = data.content
  }

  /**
   * Serializes the CitationsBlock to a JSON-compatible ContentBlockData object.
   * Called automatically by JSON.stringify().
   */
  toJSON(): { citations: Serialized<CitationsBlockData> } {
    return {
      citations: {
        citations: this.citations,
        content: this.content,
      },
    }
  }

  /**
   * Creates a CitationsBlock instance from its wrapped data format.
   *
   * @param data - Wrapped CitationsBlockData to deserialize
   * @returns CitationsBlock instance
   */
  static fromJSON(data: { citations: Serialized<CitationsBlockData> }): CitationsBlock {
    return new CitationsBlock(data.citations)
  }
}

/**
 * Data for a search result block.
 */
export interface SearchResultBlockData {
  /**
   * The source URL or identifier of the content.
   */
  source: string

  /**
   * A descriptive title for the search result.
   */
  title: string

  /**
   * The text blocks of the search result.
   */
  content: TextBlockData[]

  /**
   * Citation configuration.
   */
  citations?: { enabled: boolean }
}

/**
 * A search result, such as a retrieved passage, that the model can cite. A tool result or a user message can hold it.
 *
 * Only `BedrockModel` sends search results; other providers omit them and log a warning. Bedrock rejects a tool result
 * that mixes them with other block types, and a conversation that enables citations on some search results but not on
 * others.
 *
 * @example
 * ```typescript
 * new SearchResultBlock({
 *   source: 'https://example.com/kb/returns',
 *   title: 'Return policy',
 *   content: [{ text: 'Opened items can be returned within 14 days.' }],
 *   citations: { enabled: true },
 * })
 * ```
 */
export class SearchResultBlock implements JSONSerializable<{ searchResult: SearchResultBlockData }> {
  /**
   * Discriminator for search result content.
   */
  readonly type = 'searchResultBlock' as const

  /**
   * The source URL or identifier of the content.
   */
  readonly source: string

  /**
   * A descriptive title for the search result.
   */
  readonly title: string

  /**
   * The text blocks of the search result.
   */
  readonly content: TextBlock[]

  /**
   * Citation configuration.
   */
  readonly citations?: { enabled: boolean }

  constructor(data: SearchResultBlockData) {
    this.source = data.source
    this.title = data.title
    this.content = data.content.map((block) => new TextBlock(block.text))
    if (data.citations !== undefined) {
      this.citations = { enabled: data.citations.enabled }
    }
  }

  /**
   * Serializes the SearchResultBlock to a JSON-compatible ContentBlockData object.
   * Called automatically by JSON.stringify().
   */
  toJSON(): { searchResult: SearchResultBlockData } {
    return {
      searchResult: omitUndefined({
        source: this.source,
        title: this.title,
        content: this.content.map((block) => block.toJSON()),
        citations: this.citations,
      }),
    }
  }

  /**
   * Creates a SearchResultBlock instance from its wrapped data format.
   *
   * @param data - Wrapped SearchResultBlockData to deserialize
   * @returns SearchResultBlock instance
   */
  static fromJSON(data: { searchResult: SearchResultBlockData }): SearchResultBlock {
    return new SearchResultBlock(data.searchResult)
  }
}
