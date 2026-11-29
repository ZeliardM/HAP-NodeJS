/**
 * What the Home app does with a recording, written again without the publisher's
 * code, so a test can check the publisher's output against it.
 *
 * Kept independent: a test that decrypts our sealing with our own
 * sealing module proves only that the module agrees with itself. Every function
 * here takes a different route to the same rule:
 *
 * - HKDF is RFC 5869 spelled out with `createHmac`, not `hkdfSync`;
 * - AES-GCM is WebCrypto, not `createCipheriv`;
 * - a Key ID and a key URI are parsed the way the Home app parses them, with the
 *   refusals it makes;
 * - the playlists are read with an RFC 8216 attribute-list reader written here.
 *
 * The rules are the ones iOS and tvOS 27 apply when they play a recording: the
 * key schedule, the Key ID layout, the `hksv3:<hex>.key` URI, the session-data
 * JSON keys and the two ISO 8601 forms accepted for the recording's time.
 */

import { Buffer } from 'node:buffer'
import { createHmac, webcrypto } from 'node:crypto'

export const HOME_APP_RATCHET_INFO = 'HomeKit 1.0 Ratchet'
export const HOME_APP_CONTENT_INFO = 'HomeKit 1.0 CMAF Content'

/**
 * RFC 5869 with SHA-256 and an empty salt, which HMAC treats as a zero key.
 */
export function rfc5869(ikm: Buffer, info: string, length: number): Buffer {
  const prk = createHmac('sha256', Buffer.alloc(32)).update(ikm).digest()
  const blocks: Buffer[] = []
  let previous = Buffer.alloc(0)
  for (let counter = 1; Buffer.concat(blocks).length < length; counter += 1) {
    previous = createHmac('sha256', prk)
      .update(Buffer.concat([
        previous,
        Buffer.from(info, 'utf8'),
        Buffer.from([counter]),
      ]))
      .digest()
    blocks.push(previous)
  }
  return Buffer.concat(blocks).subarray(0, length)
}

export interface HomeAppKeyId {
  readonly keyNumber: bigint
  readonly kind: 'content' | 'main'
  readonly ratchet: number
}

/**
 * A Key ID from its hex string, as the Home app reads one: hex digits only, both
 * cases accepted, split into its three fields, and kinds 2 and 3 refused.
 */
export function homeAppParseKeyId(text: string): HomeAppKeyId {
  if (!/^[0-9a-f]{1,16}$/iu.test(text)) {
    throw new Error(`KeyID string number is not a hexadecimal value: ${text}`)
  }
  const id = BigInt(`0x${text}`)
  const kind = (id >> 14n) & 3n
  if (kind !== 0n && kind !== 1n) {
    throw new Error('KeyID string key type is not a valid key kind.')
  }
  return {
    keyNumber: id >> 16n,
    kind: kind === 1n
      ? 'content'
      : 'main',
    ratchet: Number(id & 0x3FFFn),
  }
}

/**
 * A key URI as the Home app reads one: `hksv3:` and `.key` both required.
 */
export function homeAppParseKeyUri(uri: string): HomeAppKeyId {
  if (!uri.startsWith('hksv3:')) {
    throw new Error(`KeyURI string does not have the hksv3: prefix, string: ${uri}`)
  }
  if (!uri.endsWith('.key')) {
    throw new Error(`KeyURI string does not have the .key suffix, string: ${uri}`)
  }
  return homeAppParseKeyId(uri.slice('hksv3:'.length, -'.key'.length))
}

/**
 * The key the Home app derives from a Camera Key for a Key ID.
 */
export function homeAppDeriveKey(cameraKey: Buffer, id: HomeAppKeyId): Buffer {
  let key = cameraKey
  for (let round = 0; round < id.ratchet; round += 1) {
    key = rfc5869(key, HOME_APP_RATCHET_INFO, key.length)
  }
  return id.kind === 'content'
    ? rfc5869(key, HOME_APP_CONTENT_INFO, key.length)
    : key
}

/**
 * AES-256-GCM open with WebCrypto: 16-byte IV, 16-byte tag, no additional data.
 */
export async function homeAppOpen(key: Buffer, iv: Buffer, ciphertext: Buffer, tag: Buffer): Promise<Buffer> {
  // WebCrypto takes views over a plain ArrayBuffer, so each is copied into one
  const imported = await webcrypto.subtle.importKey('raw', Uint8Array.from(key), { name: 'AES-GCM' }, false, ['decrypt'])
  const clear = await webcrypto.subtle.decrypt(
    {
      iv: Uint8Array.from(iv),
      name: 'AES-GCM',
      tagLength: 128,
    },
    imported,
    Uint8Array.from(Buffer.concat([ciphertext, tag])),
  )
  return Buffer.from(clear)
}

/**
 * A sealed object as the HLS engine reads it: IV first, tag last.
 */
export async function homeAppOpenSegment(key: Buffer, sealed: Buffer): Promise<Buffer> {
  if (sealed.length < 32) {
    throw new Error(`Encrypted segment data was less than 32 bytes long: ${String(sealed.length)}`)
  }
  return homeAppOpen(key, sealed.subarray(0, 16), sealed.subarray(16, -16), sealed.subarray(-16))
}

export interface HomeAppEncryptedValue {
  readonly ciphertext: Buffer
  readonly iv: Buffer
  readonly kid: string
  readonly method: string
  readonly tag: Buffer
}

/**
 * An `EXT-X-SESSION-DATA` value whose `DATA-ID` begins `com.apple.encrypted-`:
 * base64, then JSON with exactly the Home app's five keys.
 */
export function homeAppDecodeEncryptedValue(value: string): HomeAppEncryptedValue {
  const json = JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as Record<string, unknown>
  const keys = Object.keys(json).sort()
  if (keys.join(',') !== 'ciphertext,iv,kid,method,tag') {
    throw new Error(`the encrypted value's keys are ${keys.join(',')}, not ciphertext,iv,kid,method,tag`)
  }
  const text = (name: string): string => {
    const field = json[name]
    if (typeof field !== 'string') {
      throw new TypeError(`the encrypted value's ${name} is not a string`)
    }
    return field
  }
  return {
    ciphertext: Buffer.from(text('ciphertext'), 'base64'),
    iv: Buffer.from(text('iv'), 'base64'),
    kid: text('kid'),
    method: text('method'),
    tag: Buffer.from(text('tag'), 'base64'),
  }
}

/**
 * The recording's time, read the way the Home app reads it: ISO 8601 internet
 * date-time with fractional seconds, or failing that without them.
 */
export function homeAppParseTimestamp(text: string): Date {
  const withFraction = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+(?:Z|[+-]\d{2}:\d{2})$/u
  const withoutFraction = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/u
  if (!withFraction.test(text) && !withoutFraction.test(text)) {
    throw new Error(`Cannot decode ${text} as an ISO8601 date.`)
  }
  return new Date(text)
}

export interface HlsTag {
  readonly attributes: ReadonlyMap<string, string>
  readonly name: string
  readonly value: string
}

/**
 * One playlist's tags and URI lines, in order.
 */
export function readPlaylist(text: string): { readonly lines: readonly (HlsTag | string)[] } {
  const lines: (HlsTag | string)[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd()
    if (line === '') {
      continue
    }
    if (!line.startsWith('#EXT')) {
      if (line.startsWith('#')) {
        continue
      }
      lines.push(line)
      continue
    }
    const colon = line.indexOf(':')
    const name = colon < 0
      ? line.slice(1)
      : line.slice(1, colon)
    const value = colon < 0
      ? ''
      : line.slice(colon + 1)
    lines.push({
      attributes: readAttributes(value),
      name,
      value,
    })
  }
  return { lines }
}

/**
 * RFC 8216 §4.2's attribute list: `NAME=value` pairs separated by commas, where a
 * quoted string may itself contain commas. Quotes are removed from the values.
 */
function readAttributes(value: string): ReadonlyMap<string, string> {
  const attributes = new Map<string, string>()
  const pattern = /([A-Z0-9-]+)=("[^"]*"|[^,]*)(?:,|$)/gu
  for (const match of value.matchAll(pattern)) {
    const [, key, raw] = match
    if (key === undefined || raw === undefined) {
      continue
    }
    attributes.set(key, raw.startsWith('"')
      ? raw.slice(1, -1)
      : raw)
  }
  return attributes
}
