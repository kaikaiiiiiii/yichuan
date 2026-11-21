/**
 * SHA-256 helpers (package / upload integrity, IMPLEMENTATION.md §3).
 * Small enough that the standard library is the whole implementation.
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

/** Hex SHA-256 of a file's bytes. Streams so multi-GB files are fine. */
export function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(file)
    stream.on('error', reject)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/** Hex SHA-256 of a UTF-8 string. */
export function sha256String(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Hex SHA-256 of a buffer. */
export function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}
