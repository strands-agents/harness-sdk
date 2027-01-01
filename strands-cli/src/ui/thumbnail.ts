import { useEffect, useState } from 'react'
import { URL } from 'node:url'
import { Worker } from 'node:worker_threads'

export interface ThumbnailRequest {
  bytes: Uint8Array
  format: string
  maxWidth: number
  maxHeight: number
}

export interface Thumbnail {
  width: number
  height: number
  /** Row by row, as hex colors; undefined where the image is mostly transparent. */
  pixels: readonly (string | undefined)[]
}

const DECODE_TIMEOUT_MS = 15_000
const thumbnails = new WeakMap<Uint8Array, Thumbnail>()
const requested = new WeakMap<Uint8Array, Promise<Thumbnail | undefined>>()
let queue: Promise<unknown> = Promise.resolve()

/** The images shrunk to fit, each once it is decoded; undefined for a format or file that cannot be decoded. */
export function useThumbnails(requests: readonly (ThumbnailRequest | undefined)[]): (Thumbnail | undefined)[] {
  const [, redraw] = useState({})
  useEffect(() => {
    let active = true
    for (const request of requests) {
      if (!request || thumbnails.has(request.bytes)) continue
      void loadThumbnail(request).then((thumbnail) => {
        if (active && thumbnail) redraw({})
      })
    }
    return (): void => {
      active = false
    }
  })
  return requests.map((request) => request && thumbnails.get(request.bytes))
}

export function loadThumbnail(request: ThumbnailRequest): Promise<Thumbnail | undefined> {
  const existing = requested.get(request.bytes)
  if (existing) return existing
  // One at a time: a large photo takes hundreds of megabytes to decode.
  const loading = queue.then(async () => {
    const thumbnail = await decodeInWorker(request).catch(() => undefined)
    if (thumbnail) thumbnails.set(request.bytes, thumbnail)
    return thumbnail
  })
  queue = loading
  requested.set(request.bytes, loading)
  return loading
}

async function decodeInWorker(request: ThumbnailRequest): Promise<Thumbnail | undefined> {
  if (request.format !== 'png' && request.format !== 'jpeg') return undefined
  const source = import.meta.url.endsWith('.ts')
  const worker = new Worker(new URL(source ? './thumbnail-worker.ts' : './thumbnail-worker.js', import.meta.url), {
    workerData: request,
    execArgv: source ? ['--import', import.meta.resolve('tsx')] : [],
    stdout: true,
    stderr: true,
  })
  worker.unref()
  const timeout = setTimeout(() => void worker.terminate(), DECODE_TIMEOUT_MS)
  timeout.unref()
  try {
    return await new Promise<Thumbnail | undefined>((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', () => resolve(undefined))
    })
  } finally {
    clearTimeout(timeout)
    void worker.terminate()
  }
}
