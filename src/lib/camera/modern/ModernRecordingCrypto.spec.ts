/**
 * Key schedule, Key IDs and sealing, checked with code that shares nothing with
 * the module: HKDF spelled out with HMAC, AES-GCM through WebCrypto, and key URIs
 * parsed as the Home app parses them (`test-utils/modernHomeApp.ts`). A mistake made
 * the same way when sealing and opening would pass a round-trip; these catch it.
 */

import { Buffer } from 'node:buffer'
import { randomBytes, webcrypto } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  homeAppDecodeEncryptedValue,
  homeAppDeriveKey,
  homeAppOpen,
  homeAppOpenSegment,
  homeAppParseKeyId,
  homeAppParseKeyUri,
  homeAppParseTimestamp,
  rfc5869,
} from '../../../test-utils/modernHomeApp.js'
import {
  CAMERA_KEY_BYTES,
  contentKeyOf,
  KEY_NUMBER_LIMIT,
  keyIDOf,
  keyIDString,
  keyUriOf,
  openWhole,
  RATCHET_LIMIT,
  sealSessionValue,
  sealWhole,
} from './ModernRecordingCrypto.js'

const CAMERA_KEY = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex')

describe('the key schedule and the Key ID', () => {
  it('should derive the content key as one RFC 5869 round with the CMAF info', () => {
    const expected = rfc5869(CAMERA_KEY, 'HomeKit 1.0 CMAF Content', 32)
    expect(contentKeyOf(CAMERA_KEY)).toStrictEqual(expected)
  })

  it('should ratchet before the content round, each round with the ratchet info', () => {
    let ratcheted: Buffer = CAMERA_KEY
    for (let round = 0; round < 3; round += 1) {
      ratcheted = rfc5869(ratcheted, 'HomeKit 1.0 Ratchet', 32)
    }
    expect(contentKeyOf(CAMERA_KEY, 3)).toStrictEqual(rfc5869(ratcheted, 'HomeKit 1.0 CMAF Content', 32))
  })

  it('should match what the Home app derives from the Key ID the playlist names', () => {
    const keyID = keyIDOf(7n, 'content', 2)
    const homeAppKey = homeAppDeriveKey(CAMERA_KEY, homeAppParseKeyUri(keyUriOf(keyID)))
    expect(contentKeyOf(CAMERA_KEY, 2)).toStrictEqual(homeAppKey)
  })

  it('should lay the Key ID out as key number, kind and ratchet', () => {
    // key number 1, CMAF, ratchet 0: 1 << 16 | 1 << 14
    expect(keyIDOf(1n, 'content')).toBe(0x14000n)
    expect(keyIDOf(1n, 'main')).toBe(0x10000n)
    expect(keyIDOf(0xABCDn, 'content', 0x2A)).toBe((0xABCDn << 16n) | (1n << 14n) | 0x2An)
    expect(homeAppParseKeyId(keyIDString(keyIDOf(0xABCDn, 'content', 0x2A)))).toStrictEqual({
      keyNumber: 0xABCDn,
      kind: 'content',
      ratchet: 0x2A,
    })
  })

  it('should write the Key ID as the Home app formats one, and the URI with both of its ends', () => {
    const keyID = keyIDOf(0xBEEFn, 'content')
    expect(keyIDString(keyID)).toBe('BEEF4000')
    expect(keyUriOf(keyID)).toBe('hksv3:BEEF4000.key')
    expect(homeAppParseKeyUri(keyUriOf(keyID))).toStrictEqual({ keyNumber: 0xBEEFn, kind: 'content', ratchet: 0 })
  })

  it('should be refused by the Home app without the prefix or the suffix, which is why both are written', () => {
    expect(() => homeAppParseKeyUri(keyIDString(keyIDOf(1n, 'content')))).toThrow(/hksv3: prefix/u)
    expect(() => homeAppParseKeyUri(`hksv3:${keyIDString(keyIDOf(1n, 'content'))}`)).toThrow(/\.key suffix/u)
  })

  it('should refuse a key number or ratchet the Key ID cannot hold', () => {
    expect(keyIDOf(KEY_NUMBER_LIMIT - 1n, 'content') >> 16n).toBe(KEY_NUMBER_LIMIT - 1n)
    expect(() => keyIDOf(KEY_NUMBER_LIMIT, 'content')).toThrow(RangeError)
    expect(() => keyIDOf(-1n, 'content')).toThrow(RangeError)
    expect(() => keyIDOf(1n, 'content', RATCHET_LIMIT)).toThrow(RangeError)
    expect(() => contentKeyOf(CAMERA_KEY, RATCHET_LIMIT)).toThrow(RangeError)
  })

  it('should refuse a Camera Key that is not 32 bytes', () => {
    expect(CAMERA_KEY_BYTES).toBe(32)
    expect(() => contentKeyOf(Buffer.alloc(16))).toThrow(RangeError)
  })
})

describe('whole-object sealing', () => {
  const contentKey = contentKeyOf(CAMERA_KEY)

  it('should open with WebCrypto, taking the IV from the front and the tag from the back', async () => {
    const plaintext = randomBytes(4096)
    const sealed = sealWhole(contentKey, plaintext)
    expect(sealed.length).toBe(plaintext.length + 32)
    expect(await homeAppOpenSegment(contentKey, sealed)).toStrictEqual(plaintext)
  })

  it('should use no additional authenticated data', async () => {
    const plaintext = Buffer.from('an fMP4 segment')
    const sealed = sealWhole(contentKey, plaintext, Buffer.alloc(16, 7))
    // opening with an empty AAD succeeds; WebCrypto would reject a tag computed over any
    expect(await homeAppOpen(contentKey, sealed.subarray(0, 16), sealed.subarray(16, -16), sealed.subarray(-16))).toStrictEqual(plaintext)
  })

  it('should draw a fresh IV every call', () => {
    const first = sealWhole(contentKey, Buffer.from('same'))
    const second = sealWhole(contentKey, Buffer.from('same'))
    expect(first.subarray(0, 16)).not.toStrictEqual(second.subarray(0, 16))
  })

  it('should be rejected when a byte changes, so a damaged segment cannot play as noise', async () => {
    const sealed = Buffer.from(sealWhole(contentKey, randomBytes(64)))
    sealed[20] = (sealed[20] ?? 0) ^ 1
    await expect(homeAppOpenSegment(contentKey, sealed)).rejects.toThrow()
  })

  it('should refuse a key or IV of the wrong size', () => {
    expect(() => sealWhole(Buffer.alloc(16), Buffer.from('x'))).toThrow(RangeError)
    expect(() => sealWhole(contentKey, Buffer.from('x'), Buffer.alloc(12))).toThrow(RangeError)
  })

  it('should authenticate an envelope produced independently by WebCrypto before opening it', async () => {
    const iv = randomBytes(16)
    const plaintext = randomBytes(256)
    const key = await webcrypto.subtle.importKey('raw', new Uint8Array(contentKey), 'AES-GCM', false, ['encrypt'])
    const ciphertextAndTag = Buffer.from(await webcrypto.subtle.encrypt({ iv, name: 'AES-GCM', tagLength: 128 }, key, plaintext))
    const sealed = Buffer.concat([iv, ciphertextAndTag])
    expect(openWhole(contentKey, sealed)).toStrictEqual(plaintext)
    for (const offset of [0, 16, sealed.length - 1]) {
      const damaged = Buffer.from(sealed)
      damaged[offset] = (damaged[offset] ?? 0) ^ 1
      expect(() => openWhole(contentKey, damaged)).toThrow()
    }
    expect(() => openWhole(randomBytes(32), sealed)).toThrow()
    expect(() => openWhole(contentKey, sealed.subarray(0, 31))).toThrow(RangeError)
    expect(() => openWhole(Buffer.alloc(16), sealed)).toThrow(RangeError)
  })
})

describe('the encrypted timestamp', () => {
  const keyID = keyIDOf(42n, 'content')
  const contentKey = contentKeyOf(CAMERA_KEY)

  it('should decode as base64 JSON with exactly the Home app\'s five keys', () => {
    const value = homeAppDecodeEncryptedValue(sealSessionValue(contentKey, keyID, '2026-09-29T12:00:00.000Z'))
    expect(value.method).toBe('AES-256-GCM')
    expect(value.iv.length).toBe(16)
    expect(value.tag.length).toBe(16)
    expect(value.kid).toBe('2A4000')
  })

  it('should not be keyed by the Home app\'s property names, which the Home app cannot decode', () => {
    const json = Buffer.from(sealSessionValue(contentKey, keyID, 'x'), 'base64').toString('utf8')
    expect(json).not.toMatch(/initializationVector|keyIDString/u)
  })

  it('should open under the key its kid names, to a time the Home app accepts', async () => {
    const at = new Date('2026-09-29T14:03:07.250Z')
    const value = homeAppDecodeEncryptedValue(sealSessionValue(contentKey, keyID, at.toISOString()))
    const key = homeAppDeriveKey(CAMERA_KEY, homeAppParseKeyId(value.kid))
    const clear = await homeAppOpen(key, value.iv, value.ciphertext, value.tag)
    expect(homeAppParseTimestamp(clear.toString('utf8')).getTime()).toBe(at.getTime())
  })
})
