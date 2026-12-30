import { Buffer } from 'node:buffer'

import { PNG } from 'pngjs'
import { expect, it } from 'vitest'

import { loadThumbnail, type Thumbnail } from '../../src/ui/thumbnail.js'

it('has no thumbnail for a damaged image, and still loads the next one', async () => {
  const load = (bytes: Uint8Array): Promise<Thumbnail | undefined> =>
    loadThumbnail({ bytes, format: 'png', maxWidth: 24, maxHeight: 10 })
  const image = new PNG({ width: 1, height: 1 })
  image.data = Buffer.from([255, 0, 0, 255])
  const good = PNG.sync.write(image)
  expect(await Promise.all([load(good.subarray(0, 20)), load(good)])).toEqual([
    undefined,
    { width: 1, height: 1, pixels: ['#ff0000'] },
  ])
})
