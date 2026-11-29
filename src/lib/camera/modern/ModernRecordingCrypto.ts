/**
 * Key derivation, Key IDs and sealing for HomeKit Secure Video recording uploads.
 *
 * These follow what iOS and tvOS derive and parse when they play a clip. A
 * mismatch is silent, and the clip never plays or has no date.
 *
 * - The Camera Key the hub writes is 32 bytes, named by a key number.
 * - Each ratchet round is HKDF-SHA256 with an empty salt and the info
 *   `HomeKit 1.0 Ratchet`, and the content key is one more round with the info
 *   `HomeKit 1.0 CMAF Content`. Every round yields 32 bytes.
 * - A Key ID is 64 bits: the key number in bits 63-16, the kind in bits 15-14
 *   (0 for the hub's key, 1 for a content key) and the ratchet count in
 *   bits 13-0. It is written in uppercase hexadecimal without padding, and as
 *   `hksv3:<hex>.key` in a playlist.
 * - Sealing is AES-256-GCM over the whole object, written as the 16-byte IV,
 *   the ciphertext, then the 16-byte tag, without additional data.
 */

import { Buffer } from 'node:buffer'
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'

/**
 * The length of the Camera Key and of every derived key, for AES-256.
 */
export const CAMERA_KEY_BYTES = 32

/**
 * A key number fills the Key ID's top 48 bits, so it must stay below this.
 */
export const KEY_NUMBER_LIMIT = 1n << 48n

/**
 * A ratchet count fills the Key ID's low 14 bits, so it must stay below this.
 */
export const RATCHET_LIMIT = 1 << 14

/**
 * The IV that opens every sealed object. 16 bytes, not GCM's usual 12.
 */
export const SEAL_IV_BYTES = 16

/**
 * The GCM tag that closes every sealed object.
 */
export const SEAL_TAG_BYTES = 16

/**
 * The HLS encryption method the Home app requires, and the only one it accepts.
 */
export const SEAL_METHOD = 'AES-256-GCM'

const RATCHET_INFO = 'HomeKit 1.0 Ratchet'
const CONTENT_INFO = 'HomeKit 1.0 CMAF Content'

/**
 * Bits 15-14 of a Key ID. Values 2 and 3 are refused by the Home app.
 */
const KEY_KINDS = { content: 1n, main: 0n } as const

/**
 * Which key a Key ID names, a recording's content key or the Camera Key itself.
 */
export type KeyKind = keyof typeof KEY_KINDS

/**
 * The Key ID the Home app looks a key up by. The key number must be the one the hub wrote.
 */
export function keyIDOf(keyNumber: bigint, kind: KeyKind, ratchet = 0): bigint {
  if (keyNumber < 0n || keyNumber >= KEY_NUMBER_LIMIT) {
    throw new RangeError(`Key number ${String(keyNumber)} does not fit the Key ID's 48 bits`)
  }
  if (!Number.isInteger(ratchet) || ratchet < 0 || ratchet >= RATCHET_LIMIT) {
    throw new RangeError(`Ratchet count ${String(ratchet)} does not fit the Key ID's 14 bits`)
  }
  return (keyNumber << 16n) | (KEY_KINDS[kind] << 14n) | BigInt(ratchet)
}

/**
 * A Key ID as the Home app formats one, in uppercase hexadecimal with no padding and no `0x`.
 */
export function keyIDString(keyID: bigint): string {
  return keyID.toString(16).toUpperCase()
}

/**
 * A Key ID as a playlist names it. The Home app rejects a URI without the prefix or suffix, and the whole playlist with it.
 */
export function keyUriOf(keyID: bigint): string {
  return `hksv3:${keyIDString(keyID)}.key`
}

/**
 * The content key a recording is sealed under, after `ratchet` ratchet rounds and then the content round.
 */
export function contentKeyOf(cameraKey: Buffer, ratchet = 0): Buffer {
  if (cameraKey.length !== CAMERA_KEY_BYTES) {
    throw new RangeError(`A Camera Key is ${String(CAMERA_KEY_BYTES)} bytes, and this one is ${String(cameraKey.length)}`)
  }
  if (!Number.isInteger(ratchet) || ratchet < 0 || ratchet >= RATCHET_LIMIT) {
    throw new RangeError(`Ratchet count ${String(ratchet)} does not fit the Key ID's 14 bits`)
  }
  let key = cameraKey
  for (let round = 0; round < ratchet; round += 1) {
    key = derive(key, RATCHET_INFO)
  }
  return derive(key, CONTENT_INFO)
}

/**
 * Seals an object as IV, ciphertext and tag, with a fresh IV: GCM must never reuse one under a key.
 */
export function sealWhole(contentKey: Buffer, plaintext: Buffer, iv: Buffer = randomBytes(SEAL_IV_BYTES)): Buffer {
  const { ciphertext, tag } = seal(contentKey, plaintext, iv)
  return Buffer.concat([iv, ciphertext, tag])
}

/**
 * Authenticates a saved whole object before exposing its plaintext in memory.
 */
export function openWhole(contentKey: Buffer, sealed: Buffer): Buffer {
  if (contentKey.length !== CAMERA_KEY_BYTES || sealed.length < SEAL_IV_BYTES + SEAL_TAG_BYTES) {
    throw new RangeError('Invalid whole-object key or envelope length')
  }
  const decipher = createDecipheriv('aes-256-gcm', contentKey, sealed.subarray(0, SEAL_IV_BYTES), { authTagLength: SEAL_TAG_BYTES })
  decipher.setAuthTag(sealed.subarray(-SEAL_TAG_BYTES))
  return Buffer.concat([
    decipher.update(sealed.subarray(SEAL_IV_BYTES, -SEAL_TAG_BYTES)),
    decipher.final(),
  ])
}

/**
 * An `EXT-X-SESSION-DATA` value for a `com.apple.encrypted-` data ID: the value
 * sealed, as JSON with the keys `method`, `iv`, `ciphertext`, `tag` and `kid`
 * (the bare Key ID), then base64. The Home app decodes no other keys.
 */
export function sealSessionValue(
  contentKey: Buffer,
  keyID: bigint,
  plaintext: string,
  iv: Buffer = randomBytes(SEAL_IV_BYTES),
): string {
  const { ciphertext, tag } = seal(contentKey, Buffer.from(plaintext, 'utf8'), iv)
  const value = {
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    kid: keyIDString(keyID),
    method: SEAL_METHOD,
    tag: tag.toString('base64'),
  }
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64')
}

function derive(key: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), info, key.length))
}

function seal(contentKey: Buffer, plaintext: Buffer, iv: Buffer): { ciphertext: Buffer, tag: Buffer } {
  if (contentKey.length !== CAMERA_KEY_BYTES) {
    throw new RangeError(`A content key is ${String(CAMERA_KEY_BYTES)} bytes, and this one is ${String(contentKey.length)}`)
  }
  if (iv.length !== SEAL_IV_BYTES) {
    throw new RangeError(`A sealing IV is ${String(SEAL_IV_BYTES)} bytes, and this one is ${String(iv.length)}`)
  }
  const cipher = createCipheriv('aes-256-gcm', contentKey, iv, { authTagLength: SEAL_TAG_BYTES })
  const ciphertext = Buffer.concat([
    cipher.update(plaintext),
    cipher.final(),
  ])
  return {
    ciphertext,
    tag: cipher.getAuthTag(),
  }
}
