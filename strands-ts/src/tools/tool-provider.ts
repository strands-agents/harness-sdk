import type { Tool } from './tool.js'

/**
 * Supplies tools whose lifecycle is managed by the agents that consume them.
 *
 * An {@link Agent} given a provider in its `tools` list registers the consumer and loads the tools
 * during initialization, and removes the consumer during shutdown.
 *
 * Subclass with `extends`: the agent detects providers with `instanceof`, so a structural `implements` is not detected.
 */
export abstract class ToolProvider {
  /**
   * Loads and returns the tools in this provider.
   */
  abstract loadTools(): Promise<Tool[]>

  /**
   * Adds a consumer of this provider. May be async: the agent awaits it before calling {@link loadTools}. May be
   * called again with the same identifier (for example when agent initialization is retried after a failure), so
   * track consumers as a set.
   *
   * @param consumerId - Unique identifier for the consumer
   */
  abstract addConsumer(consumerId: string): void | Promise<void>

  /**
   * Removes a consumer of this provider. Must be idempotent: repeated calls with the same
   * identifier have no further effect. The provider may release resources once no consumers remain.
   *
   * @param consumerId - Unique identifier for the consumer
   */
  abstract removeConsumer(consumerId: string): void | Promise<void>
}
