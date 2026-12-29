/**
 * Builders for A2A parts that work on either `@a2a-js/sdk` major. Importing this file loads the
 * protocol of the installed major, so the builders and the adapters are ready when a test starts.
 */

import { loadProtocol, protocol } from '../compat.js'

await loadProtocol()

/** The installed major, for the few tests that read the wire. */
export const major = protocol().major

/** A file part carrying bytes. */
export function rawPart(bytes: Uint8Array, mediaType: string, filename = ''): unknown {
  return protocol().filePart({ bytes, mimeType: mediaType, ...(filename !== '' && { name: filename }) })
}

/** A file part carrying a URL. */
export function urlPart(uri: string, mediaType = '', filename = ''): unknown {
  return protocol().filePart({
    uri,
    ...(mediaType !== '' && { mimeType: mediaType }),
    ...(filename !== '' && { name: filename }),
  })
}
