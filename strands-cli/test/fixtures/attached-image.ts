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

/** Two files with the same bytes and another name. */
export function attachedCopies(): ChatAttachment[] {
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46])
  return ['first', 'second'].map((name, index) => ({
    path: `/${name}.pdf`,
    name: `${name}.pdf`,
    size: bytes.length,
    kind: 'document',
    content: { document: { name, format: 'pdf', source: { bytes } } },
    marker: fileMarker(index + 1, `File #${index + 2}`),
  }))
}
