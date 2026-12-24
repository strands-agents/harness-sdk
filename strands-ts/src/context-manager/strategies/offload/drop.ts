/**
 * Drop strategy — removes matching content from the context window entirely.
 *
 * @internal
 */

import { logger } from '../../../logging/logger.js'
import { Message, ToolResultBlock } from '../../../types/messages.js'
import type { ContentBlock } from '../../../types/messages.js'
import type { LocalAgent } from '../../../types/agent.js'
import type { ContextState } from '../../types.js'
import { carriedRefs, formatDropped, formatDroppedMessages } from '../../placeholder.js'
import { placeholderFor, removeMessages } from '../../message-trimming.js'
import { BaseOffloadStrategy } from './base.js'
import type { OffloadConditions } from './conditions.js'
import { mediaKind, type OffloadTarget } from './target.js'

export class DropStrategy extends BaseOffloadStrategy {
  constructor(target: OffloadTarget, conditions?: OffloadConditions) {
    super('drop', target, conditions)
  }

  when(conditions: OffloadConditions = {}): DropStrategy {
    return new DropStrategy(this._target, conditions)
  }

  protected async _applyPerMessage(context: ContextState): Promise<boolean> {
    const { messages, agent } = context
    const text = placeholderFor(agent.model, formatDroppedMessages)
    return removeMessages(messages, await this._removableMessages(context), text, 'drop', context.archive)
  }

  protected async _replaceBlock(
    block: ContentBlock,
    tokens: number,
    message: Message,
    _agent: LocalAgent,
    archiveRef: string | undefined
  ): Promise<ContentBlock | null> {
    logger.debug(`trackingId=<${message.trackingId}>, block=<${block.type}> | dropped block from context window`)
    // Drop is the one method that replaces a tool result already holding a placeholder, so it carries that one's
    // references rather than burying them in the entry this content is archived under.
    const placeholder = this._placeholder(
      formatDropped(tokens, mediaKind(block)),
      archiveRef,
      tokens,
      carriedRefs([block])
    )
    return block instanceof ToolResultBlock ? block.with({ content: [placeholder] }) : placeholder
  }
}
