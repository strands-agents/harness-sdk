import type { ChatAttachment } from '../../src/agent/types.js'
import { fileMarker } from '../../src/terminal/composer.js'

export function attachedImage(): ChatAttachment {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
  return {
    path: '/frog.png',
    name: 'frog.png',
    size: bytes.length,
    kind: 'image',
    content: { image: { format: 'png', source: { bytes } } },
    marker: fileMarker(0, 'Image #1'),
  }
}
