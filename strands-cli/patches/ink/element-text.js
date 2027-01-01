import Output from './output.js'
import renderNodeToOutput from './render-node-to-output.js'

/**
 * The rows a mounted element paints, from the layout Ink already computed. Styles stay in as escape sequences. The child
 * `without` is left out.
 */
export default function elementText(element, without) {
  const { yogaNode } = element
  if (!yogaNode) return ''
  const output = new Output({ width: yogaNode.getComputedWidth(), height: yogaNode.getComputedHeight() })
  const nodes = without ? element.childNodes.filter((child) => child !== without) : [element]
  const [offsetX, offsetY] = without ? [0, 0] : [-yogaNode.getComputedLeft(), -yogaNode.getComputedTop()]
  for (const node of nodes) renderNodeToOutput(node, output, { offsetX, offsetY, skipStaticElements: true })
  return output.get().output
}
