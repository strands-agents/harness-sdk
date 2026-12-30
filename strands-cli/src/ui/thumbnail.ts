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

/** The image shrunk to fit, once decoded; stays undefined for a format or file that cannot be decoded. */
export function useThumbnail(request: ThumbnailRequest | undefined): Thumbnail | undefined {
  // A file read again keeps its picture until the new one is ready.
  const [latest, setLatest] = useState<Thumbnail>()
  const bytes = request?.bytes
  useEffect(() => {
    if (!request) return
    let active = true
    void loadThumbnail(request).then((thumbnail) => {
      if (active) setLatest(thumbnail)
    })
    return (): void => {
      active = false
    }
    // The bytes identify the image; the other fields follow from it.
  }, [bytes])
  return bytes && (thumbnails.get(bytes) ?? latest)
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
