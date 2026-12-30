import measureText from './measure-text.js'
import squashTextNodes from './squash-text-nodes.js'
import wrapText from './wrap-text.js'

// Every frame lays out the text of every mounted node, on screen or not. It is kept on the node, so it goes with it.

const measured = (text) => ({ text, size: measureText(text) })

/** The text of an `ink-text` node with the styles of the text nested in it, and its size. */
export const nodeText = (node) => (node.measuredText ??= measured(squashTextNodes(node)))

/** The same when it has only `maxWidth` columns. */
export const wrappedNodeText = (node, maxWidth, textWrap) => {
  const natural = nodeText(node)
  if (natural.size.width <= maxWidth) return natural
  if (node.wrappedText?.maxWidth !== maxWidth || node.wrappedText.textWrap !== textWrap) {
    node.wrappedText = { maxWidth, textWrap, ...measured(wrapText(natural.text, maxWidth, textWrap)) }
  }
  return node.wrappedText
}

/** Runs for every change inside a text node, which Ink also reports to Yoga for a new measurement. */
export const forgetText = (node) => {
  let owner = node
  while (owner && owner.nodeName !== 'ink-text') owner = owner.parentNode
  if (!owner) return
  owner.measuredText = undefined
  owner.wrappedText = undefined
}
