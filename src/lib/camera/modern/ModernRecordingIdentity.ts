/**
 * A modern camera's recording identity, made of the Camera Key the home hub wrote,
 * the key its certificate request was made for, and its upload-session numbering.
 * The issued certificate and the publishing point are kept as their accepted
 * wire values beside it.
 *
 * Kept in the controller's stored state, as pairing secrets are, and never
 * logged. A Camera Key and each reserved session number are saved before the
 * request that changed them is answered, because a lost key leaves later recordings
 * unreadable and a reused number collides with a published session.
 */

import type { KeyObject } from 'node:crypto'

import { Buffer } from 'node:buffer'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, X509Certificate } from 'node:crypto'

import { CAMERA_KEY_BYTES, KEY_NUMBER_LIMIT, keyIDOf } from './ModernRecordingCrypto.js'

const UINT64_MAX = (1n << 64n) - 1n

/**
 * How long before its expiry a certificate is renewed. A week leaves the hub many chances to answer.
 */
export const CERTIFICATE_RENEW_MS = 7 * 24 * 60 * 60 * 1000

/**
 * A Camera Key as HAP keeps it.
 *
 * @group Camera
 */
export interface ModernCameraKeyRecord {
  /**
   * The key the home hub wrote.
   */
  readonly key: Buffer
  /**
   * The number the home hub gave it, which the recordings' Key IDs carry.
   */
  readonly keyNumber: bigint
}

/**
 * Upload-session numbering for one publishing point, identified by a digest of its URL.
 *
 * @group Camera
 */
export interface ModernUploadSessions {
  /**
   * The SHA-256 of the publishing URL, in hex, or `null` when no publishing point is set.
   */
  readonly destination: string | null
  /**
   * The last number reserved, or 0 when none has been.
   */
  readonly last: bigint
}

/**
 * The recording identity as the camera's stored state keeps it.
 *
 * @group Camera
 */
export interface ModernRecordingIdentityState {
  cameraKey?: { keyNumber: string, key: string }
  /**
   * PKCS#8 PEM.
   */
  privateKey?: string
  uploadSessions?: { destination: string | null, last: string }
}

/**
 * A camera's recording identity as held elsewhere, such as by another host or
 * implementation, for {@link ModernRecordingManagement.restoreRecordingIdentity}.
 *
 * @group Camera
 */
export interface ModernRecordingIdentity {
  /**
   * The Camera Key the home hub wrote.
   */
  cameraKey?: ModernCameraKeyRecord
  /**
   * The certificate request key, as a key object or PKCS#8 PEM.
   */
  privateKey?: KeyObject | string
  /**
   * The upload-session numbering, for the publishing point it was counted on.
   */
  uploadSessions?: ModernUploadSessions
}

/**
 * What an import took. A part this identity already held is not replaced.
 *
 * @group Camera
 */
export interface ModernRecordingIdentityResult {
  /**
   * Whether the Camera Key was adopted.
   */
  cameraKey: boolean
  /**
   * Whether the certificate request key was adopted.
   */
  privateKey: boolean
  /**
   * Whether the numbering was adopted.
   */
  uploadSessions: boolean
  /**
   * Whether the import is done with, its parts saved. False when the save failed, or while
   * upload-session numbering waits for the hub to set a publishing point: repeat the import
   * then. An empty import has nothing to save.
   */
  stored: boolean
}

/**
 * @private
 */
export function validateModernRecordingIdentityState(state: ModernRecordingIdentityState): void {
  if (state.cameraKey !== undefined) {
    const { keyNumber, key } = state.cameraKey
    if (typeof keyNumber !== 'string' || !/^(?:0|[1-9]\d*)$/.test(keyNumber) || BigInt(keyNumber) >= KEY_NUMBER_LIMIT
      || typeof key !== 'string' || Buffer.from(key, 'base64').length !== CAMERA_KEY_BYTES) {
      throw new Error('Invalid saved Camera Key')
    }
  }
  if (state.privateKey !== undefined) {
    if (typeof state.privateKey !== 'string') {
      throw new TypeError('Invalid saved certificate request key')
    }
    createPrivateKey(state.privateKey)
  }
  if (state.uploadSessions !== undefined) {
    const { destination, last } = state.uploadSessions
    if (!(destination === null || (typeof destination === 'string' && /^[a-f0-9]{64}$/.test(destination)))
      || typeof last !== 'string' || !/^(?:0|[1-9]\d{0,19})$/.test(last) || BigInt(last) > UINT64_MAX
      || (destination === null && last !== '0')) {
      throw new Error('Invalid saved upload session numbering')
    }
  }
}

/**
 * The digest a publishing URL is remembered by. The URL is compared verbatim and never stored.
 */
export function destinationOf(url: string | undefined): string | null {
  return url === undefined
    ? null
    : createHash('sha256').update(url).digest('hex')
}

/**
 * @private
 */
export class ModernRecordingIdentityManagement {
  cameraKey?: ModernCameraKeyRecord
  privateKey?: KeyObject
  uploadSessions: ModernUploadSessions = { destination: null, last: 0n }

  /**
   * @param save - Saves the controller's state before it returns, and throws when it cannot.
   */
  constructor(private readonly save: () => void) {}

  /**
   * The Key ID the Home app looks the content key up by, when a Camera Key is held.
   */
  get keyID(): bigint | undefined {
    return this.cameraKey === undefined
      ? undefined
      : keyIDOf(this.cameraKey.keyNumber, 'content')
  }

  applyCameraKey(write: ModernCameraKeyRecord): bigint {
    if (write.key.length !== CAMERA_KEY_BYTES || write.keyNumber < 0n || write.keyNumber >= KEY_NUMBER_LIMIT) {
      throw new Error('The Camera Key is not a 32-byte key with a 48-bit key number')
    }
    const previous = this.cameraKey
    const cameraKey = {
      key: Buffer.from(write.key),
      keyNumber: write.keyNumber,
    }
    this.cameraKey = cameraKey
    this.commit(() => {
      cameraKey.key.fill(0)
      this.cameraKey = previous
    })
    return this.keyID!
  }

  /**
   * A new certificate request key, its PKCS#10 request and the nonce signature,
   * checked as the hub checks it before it is sent. The certificate held until now
   * stays beside the new key until the hub issues one for it, and an upload in between
   * fails locally, as Node refuses a mismatched key and certificate.
   */
  createCSR(nonce: Buffer, commonName: string): { csr: Buffer, nonceSignature: Buffer } {
    const privateKey = generateClientKey()
    const csr = clientCSR(privateKey, commonName)
    const nonceSignature = signNonce(privateKey, nonce)
    const verified = verify('sha256', nonce, {
      dsaEncoding: 'ieee-p1363',
      key: createPublicKey(privateKey),
    }, nonceSignature)
    if (!verified) {
      throw new Error('The nonce signature failed its own check')
    }
    const previous = this.privateKey
    this.privateKey = privateKey
    this.commit(() => {
      this.privateKey = previous
    })
    return { csr, nonceSignature }
  }

  /**
   * Why a certificate is unusable, either because it is not for the held key or because the CA sent with it did not issue it.
   */
  certificateRefusal(clientCertificate: Buffer, ca: Buffer): string | undefined {
    let certificate: X509Certificate
    let authority: X509Certificate
    try {
      certificate = new X509Certificate(clientCertificate)
      authority = new X509Certificate(ca)
    } catch {
      return 'the client certificate or CA does not parse'
    }
    if (this.privateKey === undefined || !spki(createPublicKey(this.privateKey)).equals(spki(certificate.publicKey))) {
      return 'the client certificate is for another key'
    }
    if (!certificate.checkIssued(authority) || !certificate.verify(authority.publicKey)) {
      return 'the client certificate was not issued by its CA'
    }
    return undefined
  }

  /**
   * Why the camera needs a new certificate, or `undefined` when the held one is usable.
   */
  certificateProblem(clientCertificate: Buffer | undefined, now: number): string | undefined {
    if (this.privateKey === undefined || clientCertificate === undefined) {
      return 'it holds none'
    }
    let certificate: X509Certificate
    try {
      certificate = new X509Certificate(clientCertificate)
    } catch {
      return 'the one it holds does not parse'
    }
    if (!spki(createPublicKey(this.privateKey)).equals(spki(certificate.publicKey))) {
      return 'the one it holds is for another key'
    }
    const remainingMs = Date.parse(certificate.validTo) - now
    if (!(remainingMs > CERTIFICATE_RENEW_MS)) {
      return remainingMs > 0
        ? `the one it holds expires ${certificate.validTo}`
        : `the one it holds expired ${certificate.validTo}`
    }
    return undefined
  }

  /**
   * A replay or CA replacement keeps numbering, and only a changed or cleared URL resets it.
   * The caller saves the change.
   */
  setDestination(url: string | undefined): void {
    const destination = destinationOf(url)
    if (destination !== this.uploadSessions.destination) {
      this.uploadSessions = { destination, last: 0n }
    }
  }

  /**
   * The next upload-session number for this publishing point, stored before it is returned.
   */
  reserve(url: string): bigint {
    if (destinationOf(url) !== this.uploadSessions.destination) {
      throw new Error('The publishing destination changed before the session reservation')
    }
    if (this.uploadSessions.last === UINT64_MAX) {
      throw new Error('The upload session counter is exhausted')
    }
    const next = this.uploadSessions.last + 1n
    this.uploadSessions = { ...this.uploadSessions, last: next }
    this.save()
    return next
  }

  /**
   * Adopts each part held elsewhere that this identity lacks, stored before it returns.
   */
  adopt(source: ModernRecordingIdentity, currentURL: string | undefined): ModernRecordingIdentityResult {
    let cameraKey: ModernCameraKeyRecord | undefined
    if (source.cameraKey !== undefined && this.cameraKey === undefined) {
      const { key, keyNumber } = source.cameraKey
      if (key.length !== CAMERA_KEY_BYTES || keyNumber < 0n || keyNumber >= KEY_NUMBER_LIMIT) {
        throw new Error('The imported Camera Key is not a 32-byte key with a 48-bit key number')
      }
      cameraKey = {
        key: Buffer.from(key),
        keyNumber,
      }
    }
    let privateKey: KeyObject | undefined
    if (source.privateKey !== undefined && this.privateKey === undefined) {
      privateKey = typeof source.privateKey === 'string'
        ? createPrivateKey(source.privateKey)
        : source.privateKey
      if (privateKey.type !== 'private') {
        throw new TypeError('The imported certificate request key must be a private key')
      }
    }
    // only numbering for the publishing point in use, and only forward, since a lower
    // number would let a session be reused
    const sessions = source.uploadSessions
    let uploadSessions: ModernUploadSessions | undefined
    if (sessions !== undefined && sessions.destination !== null && sessions.destination === destinationOf(currentURL)
      && sessions.destination === this.uploadSessions.destination && sessions.last > this.uploadSessions.last
      && sessions.last <= UINT64_MAX) {
      uploadSessions = { destination: sessions.destination, last: sessions.last }
    }

    this.cameraKey = cameraKey ?? this.cameraKey
    this.privateKey = privateKey ?? this.privateKey
    this.uploadSessions = uploadSessions ?? this.uploadSessions

    // A part already held can come from an import that could not save, so a nonempty
    // import always saves. Numbering offered before the hub has set a publishing point
    // cannot be matched to one yet; the caller keeps it and offers it again.
    const hasSource = source.cameraKey !== undefined || source.privateKey !== undefined || sessions !== undefined
    const saved = !hasSource || this.trySave()
    const awaitingPoint = sessions !== undefined && sessions.destination !== null && currentURL === undefined
    return {
      cameraKey: cameraKey !== undefined,
      privateKey: privateKey !== undefined,
      stored: saved && !awaitingPoint,
      uploadSessions: uploadSessions !== undefined,
    }
  }

  /**
   * Saves a change before the request that made it is answered. A change that cannot
   * be saved is undone, as the storage keeps what it had, so a refused request leaves
   * the camera as it was.
   */
  private commit(undo: () => void): void {
    try {
      this.save()
    } catch (error) {
      undo()
      throw error
    }
  }

  /**
   * Whether the save succeeded. A failed one leaves the import to be repeated, as
   * one made before the accessory's storage has loaded is.
   */
  private trySave(): boolean {
    try {
      this.save()
      return true
    } catch {
      return false
    }
  }

  reset(): void {
    this.cameraKey?.key.fill(0)
    this.cameraKey = undefined
    this.privateKey = undefined
    this.uploadSessions = { destination: null, last: 0n }
  }

  serialize(): ModernRecordingIdentityState {
    return {
      ...(this.cameraKey === undefined
        ? {}
        : {
            cameraKey: {
              keyNumber: this.cameraKey.keyNumber.toString(),
              key: this.cameraKey.key.toString('base64'),
            },
          }),
      ...(this.privateKey === undefined
        ? {}
        : {
            privateKey: this.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
          }),
      // nothing to remember before a publishing point is set
      ...(this.uploadSessions.destination === null
        ? {}
        : {
            uploadSessions: {
              destination: this.uploadSessions.destination,
              last: this.uploadSessions.last.toString(),
            },
          }),
    }
  }

  deserialize(state: ModernRecordingIdentityState): void {
    validateModernRecordingIdentityState(state)
    this.cameraKey = state.cameraKey === undefined
      ? undefined
      : {
          key: Buffer.from(state.cameraKey.key, 'base64'),
          keyNumber: BigInt(state.cameraKey.keyNumber),
        }
    this.privateKey = state.privateKey === undefined
      ? undefined
      : createPrivateKey(state.privateKey)
    this.uploadSessions = state.uploadSessions === undefined
      ? { destination: null, last: 0n }
      : {
          destination: state.uploadSessions.destination,
          last: BigInt(state.uploadSessions.last),
        }
  }
}

function spki(key: KeyObject): Buffer {
  return Buffer.from(key.export({ format: 'der', type: 'spki' }))
}

/**
 * The certificate request a home hub asks a modern camera for before it issues
 * the client certificate recordings are uploaded with. It is a PKCS#10 request
 * (RFC 2986) for a P-256 key, and that key's signature over the hub's nonce.
 *
 * The nonce signature is raw `r || s`, 64 bytes, not DER. The hub reads a
 * fixed-width signature and refuses a DER one, and then issues no certificate. The
 * request's own signature is the ordinary DER form.
 */

/**
 * `id-at-commonName`, 2.5.4.3.
 */
const OID_COMMON_NAME = Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03])

/**
 * `ecdsa-with-SHA256`, 1.2.840.10045.4.3.2. Its parameters are absent, not NULL.
 */
const OID_ECDSA_SHA256 = Buffer.from([
  0x06,
  0x08,
  0x2A,
  0x86,
  0x48,
  0xCE,
  0x3D,
  0x04,
  0x03,
  0x02,
])

/**
 * A new P-256 private key. The hub issues certificates for P-256 alone.
 */
export function generateClientKey(): KeyObject {
  return generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
}

/**
 * A DER PKCS#10 request for `privateKey`, with one common name in its subject
 * and no attributes.
 */
export function clientCSR(privateKey: KeyObject, commonName: string): Buffer {
  const publicKey = createPublicKey(privateKey).export({ format: 'der', type: 'spki' })
  const subject = der(0x30, der(0x31, der(0x30, OID_COMMON_NAME, der(0x0C, Buffer.from(commonName, 'utf8')))))
  // version 0, subject, the public key, and an empty attribute set as [0]
  const info = der(0x30, der(0x02, Buffer.from([0x00])), subject, publicKey, der(0xA0))
  const signature = sign('sha256', info, privateKey)
  // a BIT STRING's first byte counts unused bits, and a signature has none
  return der(0x30, info, der(0x30, OID_ECDSA_SHA256), der(0x03, Buffer.from([0x00]), signature))
}

/**
 * The nonce signed with SHA-256 by `privateKey`, as raw `r || s`.
 */
export function signNonce(privateKey: KeyObject, nonce: Buffer): Buffer {
  return sign('sha256', nonce, { dsaEncoding: 'ieee-p1363', key: privateKey })
}

function der(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content)
  return Buffer.concat([
    Buffer.from([tag]),
    derLength(body.length),
    body,
  ])
}

function derLength(length: number): Buffer {
  if (length < 0x80) {
    return Buffer.from([length])
  }
  const bytes: number[] = []
  for (let value = length; value > 0; value = Math.floor(value / 256)) {
    bytes.unshift(value % 256)
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}
