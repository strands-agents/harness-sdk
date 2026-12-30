import { Buffer } from 'node:buffer'
import { parentPort, workerData } from 'node:worker_threads'

import jpeg from 'jpeg-js'
import { PNG } from 'pngjs'

import type { Thumbnail, ThumbnailRequest } from './thumbnail.js'

const MAX_MEGAPIXELS = 50

interface Bitmap {
  width: number
  height: number
  data: Uint8Array
}

function decode({ bytes, format }: ThumbnailRequest): Bitmap {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (format === 'jpeg') {
    return jpeg.decode(buffer, { useTArray: true, maxResolutionInMP: MAX_MEGAPIXELS, maxMemoryUsageInMB: 1024 })
  }
  // The header holds the size, so an oversized image is refused before its pixels are allocated.
  if (buffer.readUInt32BE(16) * buffer.readUInt32BE(20) > MAX_MEGAPIXELS * 1_000_000) {
    throw new Error('Image is too large to preview.')
  }
  return PNG.sync.read(buffer)
}

/** Shrinks to fit by averaging the source pixels under each output pixel, weighted by their opacity. */
function shrink(image: Bitmap, maxWidth: number, maxHeight: number): Thumbnail {
  const scale = Math.min(1, maxWidth / image.width, maxHeight / image.height)
  const width = Math.max(1, Math.round(image.width * scale))
  const height = Math.max(1, Math.round(image.height * scale))
  const pixels = Array.from({ length: width * height }, (_, index) =>
    averageColor(
      image,
      [index % width, (index % width) + 1].map((x) => Math.floor((x * image.width) / width)),
      [Math.floor(index / width), Math.floor(index / width) + 1].map((y) => Math.floor((y * image.height) / height))
    )
  )
  return { width, height, pixels }
}

function averageColor({ data, width }: Bitmap, [left, right]: number[], [top, bottom]: number[]): string | undefined {
  const sum = [0, 0, 0]
  let opacity = 0
  for (let y = top!; y < bottom!; y++) {
    for (let x = left!; x < right!; x++) {
      const offset = (y * width + x) * 4
      const alpha = data[offset + 3]!
      opacity += alpha
      for (let channel = 0; channel < 3; channel++) sum[channel]! += data[offset + channel]! * alpha
    }
  }
  if (opacity < ((right! - left!) * (bottom! - top!) * 255) / 2) return undefined
  return `#${sum
    .map((value) =>
      Math.round(value / opacity)
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`
}

const request = workerData as ThumbnailRequest
parentPort!.postMessage(shrink(decode(request), request.maxWidth, request.maxHeight))
