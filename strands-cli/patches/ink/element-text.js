import Output from './output.js'
import renderNodeToOutput from './render-node-to-output.js'

/** The rows a mounted element paints, from the layout Ink already computed. Styles stay in as escape sequences. */
export default function elementText(element) {
  const { yogaNode } = element
  if (!yogaNode) return ''
  const output = new Output({ width: yogaNode.getComputedWidth(), height: yogaNode.getComputedHeight() })
  renderNodeToOutput(element, output, {
    offsetX: -yogaNode.getComputedLeft(),
    offsetY: -yogaNode.getComputedTop(),
    skipStaticElements: true,
  })
  return output.get().output
}
