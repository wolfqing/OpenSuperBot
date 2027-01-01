import { isUtf8 } from 'node:buffer'

const STREAM_HEADER = Buffer.from('\x04\x0bstreamtyped', 'ascii')
const NS_STRING_MARKERS = [Buffer.from('NSMutableString', 'ascii'), Buffer.from('NSString', 'ascii')]
const PLUS_BYTE = 0x2b // '+' marker preceding length-prefixed UTF-8 payload in NSArchiver typedstream
const MAX_PREAMBLE_SCAN = 32
const MAX_STRING_BYTES = 1_000_000

/**
 * Decodes the primary string from an Apple `NSArchiver` `typedstream` `attributedBody` BLOB
 * (used by macOS Ventura+ `Messages.app` when `message.text` is NULL).
 *
 * Returns `null` safely on malformed, truncated, or unsupported buffers.
 */
export function decodeTypedStreamString(raw: Buffer | Uint8Array | null | undefined): string | null {
  if (!(raw instanceof Uint8Array)) return null
  const buf = Buffer.from(raw.buffer, raw.byteOffset, Math.min(raw.length, MAX_STRING_BYTES + 65_536))
  if (!buf.subarray(0, STREAM_HEADER.length).equals(STREAM_HEADER)) return null

  for (const marker of NS_STRING_MARKERS) {
    let searchFrom = 0
    while (searchFrom < buf.length) {
      const idx = buf.indexOf(marker, searchFrom)
      if (idx === -1) break
      const afterMarker = idx + marker.length
      const scanEnd = Math.min(buf.length, afterMarker + MAX_PREAMBLE_SCAN)
      const plusOffset = buf.subarray(afterMarker, scanEnd).indexOf(PLUS_BYTE)
      if (plusOffset !== -1 && afterMarker + plusOffset + 1 < buf.length) {
        const lenPos = afterMarker + plusOffset + 1
        const lenTag = buf[lenPos]!
        let byteLen = -1
        let textStart = -1

        if (lenTag < 0x80) {
          byteLen = lenTag
          textStart = lenPos + 1
        } else if (lenTag === 0x81 && lenPos + 3 <= buf.length) {
          byteLen = buf.readUInt16LE(lenPos + 1)
          textStart = lenPos + 3
        } else if (lenTag === 0x82 && lenPos + 5 <= buf.length) {
          byteLen = buf.readUInt32LE(lenPos + 1)
          textStart = lenPos + 5
        } else if (lenTag === 0x83 && lenPos + 9 <= buf.length) {
          const big = buf.readBigUInt64LE(lenPos + 1)
          if (big <= BigInt(MAX_STRING_BYTES)) {
            byteLen = Number(big)
            textStart = lenPos + 9
          }
        }

        if (byteLen >= 0 && byteLen <= MAX_STRING_BYTES && textStart >= 0 && textStart + byteLen <= buf.length) {
          const bytes = buf.subarray(textStart, textStart + byteLen)
          if (!isUtf8(bytes)) return null
          const decoded = bytes
            .toString('utf8')
            .replace(/\uFFFC/g, '')
            .replace(/\u0000+$/g, '')
            .trim()
          return decoded
        }
      }
      searchFrom = afterMarker
    }
  }
  return null
}

/**
 * Extracts message text from a `chat.db` row, falling back to macOS Ventura+ `attributedBody`
 * whenever `message.text` is NULL or empty.
 */
export function extractImessageText(
  text: string | null | undefined,
  attributedBody: Buffer | Uint8Array | null | undefined,
): string {
  const plain = typeof text === 'string' ? text.replace(/\uFFFC/g, '').trim() : ''
  if (plain) return plain
  const fromBlob = decodeTypedStreamString(attributedBody)
  return fromBlob ?? ''
}
