/**
 * The certificate request and nonce signature a home hub asks a modern camera
 * for, checked with code that is not the module's.
 *
 * The raw-versus-DER case matters most. The hub reads the nonce
 * signature as a fixed 64-byte `r || s` and never issues a certificate for a DER
 * one, so this test must be able to tell the two apart: the same signature,
 * DER-encoded, has to fail the check the raw one passes.
 *
 * The request is read back with a DER reader written here, its self-signature
 * verified with the public key found inside it, and — where OpenSSL is installed
 * — handed to `openssl req -verify` as a second opinion.
 */

import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createPublicKey, randomBytes, verify } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { clientCSR, generateClientKey, signNonce } from './ModernRecordingIdentity.js'

const openssl: string | undefined = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' })
    return 'openssl'
  } catch {
    return undefined
  }
})()

interface Tlv {
  readonly end: number
  readonly start: number
  readonly tag: number
  readonly whole: Buffer
}

/**
 * One DER element at `offset`, with its content bounds and its full encoding.
 */
function readTlv(data: Buffer, offset: number): Tlv {
  const tag = data[offset] ?? -1
  let length = data[offset + 1] ?? 0
  let start = offset + 2
  if (length >= 0x80) {
    const count = length & 0x7F
    length = 0
    for (let index = 0; index < count; index += 1) {
      length = (length * 256) + (data[start + index] ?? 0)
    }
    start += count
  }
  return {
    end: start + length,
    start,
    tag,
    whole: data.subarray(offset, start + length),
  }
}

function children(data: Buffer, parent: Tlv): Tlv[] {
  const found: Tlv[] = []
  for (let offset = parent.start; offset < parent.end;) {
    const child = readTlv(data, offset)
    found.push(child)
    offset = child.end
  }
  return found
}

/**
 * The same `r || s` as a DER `SEQUENCE { INTEGER r, INTEGER s }`.
 */
function rawToDer(raw: Buffer): Buffer {
  const integer = (value: Buffer): Buffer => {
    let trimmed = value
    while (trimmed.length > 1 && trimmed[0] === 0 && ((trimmed[1] ?? 0) & 0x80) === 0) {
      trimmed = trimmed.subarray(1)
    }
    const body = ((trimmed[0] ?? 0) & 0x80) === 0
      ? trimmed
      : Buffer.concat([
          Buffer.from([0]),
          trimmed,
        ])
    return Buffer.concat([
      Buffer.from([0x02, body.length]),
      body,
    ])
  }
  const body = Buffer.concat([
    integer(raw.subarray(0, 32)),
    integer(raw.subarray(32)),
  ])
  return Buffer.concat([
    Buffer.from([0x30, body.length]),
    body,
  ])
}

describe('signNonce', () => {
  it('should be 64 bytes of raw r || s over the nonce, by the request\'s own key', () => {
    const key = generateClientKey()
    const nonce = randomBytes(32)
    const signature = signNonce(key, nonce)
    expect(signature.length).toBe(64)
    expect(verify('sha256', nonce, {
      dsaEncoding: 'ieee-p1363',
      key: createPublicKey(key),
    }, signature)).toBe(true)
  })

  it('should be told apart from the same signature in DER, which the hub refuses', () => {
    const key = generateClientKey()
    const nonce = randomBytes(32)
    const raw = signNonce(key, nonce)
    const der = rawToDer(raw)
    const publicKey = createPublicKey(key)
    // the DER form is a valid signature — just not in the form the hub reads
    expect(verify('sha256', nonce, { dsaEncoding: 'der', key: publicKey }, der)).toBe(true)
    let rawCheck: boolean
    try {
      rawCheck = verify('sha256', nonce, { dsaEncoding: 'ieee-p1363', key: publicKey }, der)
    } catch {
      rawCheck = false
    }
    expect(rawCheck).toBe(false)
  })

  it('should not verify over anything but the nonce', () => {
    const key = generateClientKey()
    const signature = signNonce(key, randomBytes(32))
    expect(verify('sha256', randomBytes(32), {
      dsaEncoding: 'ieee-p1363',
      key: createPublicKey(key),
    }, signature)).toBe(false)
  })
})

describe('clientCSR', () => {
  const key = generateClientKey()
  const csr = clientCSR(key, 'Camera 3F2A')

  it('should be a PKCS#10 request signed with ecdsa-with-SHA256 by the key it carries', () => {
    const outer = readTlv(csr, 0)
    expect(outer.tag).toBe(0x30)
    expect(outer.end).toBe(csr.length)
    const [info, algorithm, signature] = children(csr, outer)
    expect(info && algorithm && signature).toBeTruthy()
    expect(algorithm.whole.toString('hex')).toBe('300a06082a8648ce3d040302')
    expect(signature.tag).toBe(0x03)
    expect(csr[signature.start], 'a signature BIT STRING has no unused bits').toBe(0)

    const [version, subject, publicKeyInfo, attributes] = children(csr, info)
    expect(version && subject && publicKeyInfo && attributes).toBeTruthy()
    expect(version.whole.toString('hex')).toBe('020100')
    expect(attributes.whole.toString('hex')).toBe('a000')
    expect(subject.whole.toString('latin1')).toMatch(/Camera 3F2A/u)

    const carried = createPublicKey({ format: 'der', key: publicKeyInfo.whole, type: 'spki' })
    expect(carried.export({ format: 'der', type: 'spki' })).toStrictEqual(createPublicKey(key).export({ format: 'der', type: 'spki' }))
    expect(carried.asymmetricKeyDetails?.namedCurve).toBe('prime256v1')
    expect(verify('sha256', info.whole, carried, csr.subarray(signature.start + 1, signature.end))).toBe(true)
  })

  it.skipIf(openssl === undefined)('is accepted by openssl req -verify', () => {
    const output = execFileSync(openssl as string, [
      'req',
      '-inform',
      'DER',
      '-verify',
      '-noout',
    ], {
      input: csr,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).toString('utf8')
    // OpenSSL 3 prints the verdict to stderr on success, so a clean exit is the check
    expect(typeof output).toBe('string')
  })
})
