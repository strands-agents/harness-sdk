/**
 * Offload strategies — reduce content in the context window.
 */

import type { TruncateConfig } from '../../methods/truncate.js'
import type { SummarizeConfig } from './summarize.js'
import type { OffloadStrategy } from './base.js'
import type { OffloadTarget } from './target.js'
import { DropStrategy } from './drop.js'
import { TruncateStrategy } from './truncate.js'
import { SummarizeStrategy } from './summarize.js'
import {
  DeferredToolLoadingStrategy,
  type DeferConfig,
  type DeferStrategy,
  type DeferTarget,
} from '../deferred-tool-loading.js'

import { GraphOffloadStrategy, type GraphOffloadConfig } from './graph.js'

export type { GraphOffloadConfig } from './graph.js'
export { EmergencyTruncateStrategy } from './base.js'
export type { OffloadStrategy } from './base.js'
export type { OffloadConditions } from './conditions.js'
export type { OffloadTarget } from './target.js'
export type {
  /** @experimental Deferred tool loading may change in future versions. */
  DeferConditions,
  /** @experimental Deferred tool loading may change in future versions. */
  DeferConfig,
  /** @experimental Deferred tool loading may change in future versions. */
  DeferStrategy,
  /** @experimental Deferred tool loading may change in future versions. */
  DeferTarget,
  /** @experimental Deferred tool loading may change in future versions. */
  ToolSearchMode,
} from '../deferred-tool-loading.js'

/**
 * Offload strategy namespace. Each method returns a strategy; call `.when()` on it to set when and on what it acts.
 *
 * - `Offload.drop(target)` — drop matching content from context window entirely
 * - `Offload.truncate(target, config)` — replace with a preview
 * - `Offload.summarize(target, config)` — replace with LLM-generated summary
 * - `Offload.defer(target)` — (Experimental) keep tools' input schemas out of the context until the model loads them
 */
interface OffloadNamespace {
  /** Drop matching content from context window entirely. Without `.when()` conditions, drops each block on arrival. */
  drop(target: OffloadTarget): OffloadStrategy

  /** Replace oversized content with a preview. Without `.when()` conditions, truncates each block on arrival. */
  truncate(target: OffloadTarget, config?: TruncateConfig): OffloadStrategy

  /** Replace content with an LLM-generated summary. Without `.when()` conditions, summarizes each block on arrival. */
  summarize(target: OffloadTarget, config?: SummarizeConfig): OffloadStrategy
  /**
   * Keep tools' input schemas out of the context until the model loads them with `load_tools`, or with
   * `config.search` set, until it searches for them. Without search, the model still sees each deferred tool's name
   * and description. With it, the model may see less: `search_tools` lists each tool's name and the first sentence of
   * its description, cut at 120 characters, or only names past 1% of the context window, and the provider's tool
   * search lists none. Without `.when()` conditions, defers at any tool count. One per agent, the
   * `deferredToolLoading` preset included.
   *
   * @throws Error when the target is neither `'toolSpecs'` nor a list of tool names, or the config is invalid
   * @experimental Deferred tool loading may change in future versions.
   */
  defer(target: DeferTarget, config?: DeferConfig): DeferStrategy

  /**
   * Under pressure, demote the context graph's tool result Cards to a description or a title, lowest score first,
   * until the request fits `config.target`. Fires at `contextUtilization` from `.when()` (85% when unset) and on
   * context overflow, and does nothing while the request fits. Needs `graph` in the `ContextManagerConfig`. With
   * `delivery: 'commit'` (the default) the results in `agent.messages` are rewritten once; with `'project'` each
   * model call gets a per-call view and `agent.messages` is left alone. Demoted content stays retrievable through
   * `retrieve_context`. Only tool results are demoted for now, not a turn's dialogue.
   *
   * @experimental
   */
  graph(config?: GraphOffloadConfig): OffloadStrategy
}

/**
 * Offload strategies — reduce content in the context window.
 *
 * Target `'*'` acts on whole messages; any other target acts on each block. `blockThreshold` measures whichever the
 * target acts on, and `contextUtilization` only gates when the strategy fires. Targets `'*'` and `'media'` need
 * conditions from `.when()`; any other target without them acts on each matching block as it arrives, before the model
 * reads it.
 *
 * `Offload.defer` is experimental and may change in future versions. It acts on tool specs instead, and either of its
 * conditions is enough; the other strategies apply all of their conditions together.
 *
 * @example
 * ```typescript
 * // Per-block, eager: truncate each tool result over 1500 tokens to a 750-token preview
 * Offload.truncate("toolResults", { previewTokens: 750 }).when({ blockThreshold: 1500 })
 * // Per-block, eager: truncate specific tools' results over 5% of the context window
 * Offload.truncate(["tool::bash", "tool::read_file"]).when({ blockThreshold: "5%" })
 * // Messages: summarize the oldest messages at 70% context utilization, keeping the newest 4
 * Offload.summarize("*").when({ contextUtilization: "70%", preserveRecent: 4 })
 * // Per-block, eager: with no conditions, drop each failed tool result as it arrives. Warns on init, since a
 * // strategy without conditions acts on content the model has not read yet
 * Offload.drop("toolResultErrors")
 * // Per-block, gated: at 80% context utilization, drop tool results outside the newest 5 messages that hold one
 * Offload.drop("toolResults").when({ contextUtilization: "80%", preserveRecent: 5 })
 * // Per-block, gated: at 80% context utilization, drop media outside the newest message that holds any
 * Offload.drop("media").when({ contextUtilization: "80%", preserveRecent: 1 })
 * // Messages: once the window is full, drop the oldest messages, keeping the newest 70%
 * Offload.drop("*").when({ contextUtilization: "100%", preserveRecent: "70%" })
 * // Messages: at 90% context utilization, summarize messages over 2000 tokens, keeping the newest 4
 * Offload.summarize("*").when({ contextUtilization: "90%", blockThreshold: 2000, preserveRecent: 4 })
 * // Tool specs, experimental: from 20 tools, or once their schemas reach 5% of the context window, defer every one
 * // but shell's. Checked on every call, so the same tools give the same tools list
 * Offload.defer(["!shell"]).when({ toolCount: 20, schemaTokens: "5%" })
 * // Tool specs: the same, and the model searches for them: with the provider's tool search where the model has one
 * // ('server' throws where it doesn't), or with search_tools ('client' on every model)
 * Offload.defer(["!shell"], { search: "auto" }).when({ toolCount: 20, schemaTokens: "5%" })
 * // Tool specs: search_tools on every model, ranking with your own search strategy (a ToolSearchStrategy) instead of keywords
 * Offload.defer(["!shell"], { search: "client", searchStrategy }).when({ toolCount: 20 })
 * ```
 */
export const Offload: OffloadNamespace = {
  drop(target: OffloadTarget): OffloadStrategy {
    return new DropStrategy(target)
  },

  truncate(target: OffloadTarget, config?: TruncateConfig): OffloadStrategy {
    return new TruncateStrategy(target, config)
  },

  summarize(target: OffloadTarget, config?: SummarizeConfig): OffloadStrategy {
    return new SummarizeStrategy(target, config)
  },
  defer(target: DeferTarget, config?: DeferConfig): DeferStrategy {
    return new DeferredToolLoadingStrategy(target, config)
  },
  graph(config?: GraphOffloadConfig): OffloadStrategy {
    return new GraphOffloadStrategy(config)
  },
}
