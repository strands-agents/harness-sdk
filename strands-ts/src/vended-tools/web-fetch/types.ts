import type { Model } from '../../models/model.js'
import type { Sandbox } from '../../sandbox/base.js'

/**
 * Input parameters for the markdown mode web fetch tool.
 */
export interface WebFetchMarkdownInput {
  /** URL to fetch. Must be http:// or https://. */
  url: string
  /** Character offset into the extracted content to start from. Defaults to 0. */
  offset?: number
}

/**
 * Input parameters for the agentic mode web fetch tool.
 */
export interface WebFetchAgenticInput {
  /** URL to fetch. Must be http:// or https://. */
  url: string
  /** Question or instruction about the page content. Empty returns the page content itself. */
  prompt?: string
  /** Character offset into the extracted content to start from. Defaults to 0. */
  offset?: number
}

export const WEB_FETCH_DESCRIPTION_MARKDOWN =
  'Fetches an HTTP(S) URL and returns its content as clean markdown. ' +
  'HTML pages are converted to markdown with scripts, styles, and noise stripped; ' +
  'other content types are returned as-is. Long pages are returned one window at a time: ' +
  'a truncation marker reports the total length and the offset to pass to read the next window.'

export const WEB_FETCH_DESCRIPTION_AGENTIC =
  'Fetches an HTTP(S) URL. With a prompt, an analyst reads the page and returns only its answer, ' +
  'keeping the page out of your context. Without one, returns the page as markdown. ' +
  'Long pages are handled one window at a time: a truncation marker on the result reports ' +
  'the total length and the offset to pass for the next window.'

/**
 * Options for {@link makeWebFetch}.
 */
export interface MakeWebFetchOptions {
  /** Tool name shown to the model. Defaults to `'web_fetch'`. */
  name?: string
  /** Tool description shown to the model. Defaults to a mode-appropriate description. */
  description?: string
  /** Maximum response body size in bytes. Defaults to 5 MiB. */
  maxBytes?: number
  /**
   * Maximum characters of extracted content delivered to the model or analyst per call.
   * Longer content is truncated with a marker that reports the total length and the
   * `offset` to pass to read the next window. Defaults to 50,000.
   */
  maxContentChars?: number
  /**
   * Optional model for the analyst agent. Only used when `mode` is `'agentic'`.
   * Resolution order: `this model > agent.auxModel > agent.model` of the host agent.
   */
  model?: Model
  /** Extraction mode. Defaults to `'agentic'`. */
  mode?: 'markdown' | 'agentic'
  /**
   * When `true`, the request runs as `curl` through the host agent's sandbox and is confined only as
   * far as that sandbox is. A `Sandbox` instance is used in place of the agent's. Defaults to `false`:
   * global `fetch` from the agent process.
   */
  sandbox?: boolean | Sandbox
}
