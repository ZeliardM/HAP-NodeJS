import type { ModernRecordingEvent, ModernRecordingOptions } from './ModernCameraOptions.js'
import type { ModernRecordingState } from './ModernRecordingManagement.js'

import { Buffer } from 'node:buffer'
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, verify } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { captureRecordingDebug, issueCertificate, openssl, ScriptedCamera } from '../../../test-utils/modernRecording.js'
import { Characteristic } from '../../Characteristic.js'
import { HAPStatus } from '../../HAPServer.js'
import { Service } from '../../Service.js'
import { ModernBufferEventType, ModernBufferUploadCommand, ModernCMAFError } from './ModernCameraOptions.js'
import {
  BufferEventCommandType,
  CameraBufferEventType,
  decodeBufferEventResponse,
  decodeBufferUploadResponse,
  decodeCameraKeyID,
  decodeClientCertificateStatus,
  decodeClientCSRResponse,
  encodeBufferEventCommand,
  encodeBufferUploadCommand,
  encodeCameraKey,
  encodeClientCertificate,
  encodeClientCSRRequest,
  encodePublishingPoint,
} from './ModernCameraTLV.js'
import { keyIDOf } from './ModernRecordingCrypto.js'
import { destinationOf } from './ModernRecordingIdentity.js'
import { ModernRecordingManagement, validateModernRecordingState } from './ModernRecordingManagement.js'

import '../../definitions/index.js'

const MAX = 0xFFFFFFFFFFFFFFFFn
const SENSOR = '1f8b31d0-6f2e-4a0e-9d9a-2b8e5f6c1a44'
const point = {
  url: 'https://example.invalid/recording/',
  serverCACertificates: [
    Buffer.from('synthetic-server-ca'),
  ],
}
const pointWire = encodePublishingPoint(point).toString('base64')

describe('modernRecordingManagement', () => {
  let camera: ScriptedCamera
  let options: ModernRecordingOptions
  let management: ModernRecordingManagement
  let saves: { immediate: boolean }[]
  let lines: string[]
  let debugOutput: ReturnType<typeof captureRecordingDebug>

  beforeEach(() => {
    camera = new ScriptedCamera()
    debugOutput = captureRecordingDebug()
    lines = debugOutput.lines
    options = {
      media: { delegate: camera },
      onFactoryReset: vi.fn(),
      userAgent: () => ({
        firmwareVersion: '1.0',
        model: 'Camera',
        software: 'HAP-NodeJS-test-1.0',
        vendor: 'Synthetic',
      }),
    }
    management = new ModernRecordingManagement(options, () => true, async () => Buffer.from('image'), { sensorUUID: SENSOR, name: 'Camera' })
    saves = []
    management.setupStateChangeDelegate(() => {
      saves.push({ immediate: false })
    })
    management.setupStateSaveDelegate(() => {
      saves.push({ immediate: true })
    })
  })

  afterEach(() => {
    management.destroy()
    debugOutput.restore()
  })

  /**
   * HAP's own event reports, which no camera can make.
   */
  const report = (event: ModernRecordingEvent): void => (management as unknown as { report: (event: ModernRecordingEvent) => void }).report(event)

  const characteristic = {
    point: () => management.bufferManagementService.getCharacteristic(Characteristic.CameraRecordingPublishingPoint),
    key: () => management.keyManagementService.getCharacteristic(Characteristic.CameraKey),
    keyID: () => management.keyManagementService.getCharacteristic(Characteristic.CameraKeyID),
    csr: () => management.clientCertificateService.getCharacteristic(Characteristic.CameraClientCSR),
    certificate: () => management.clientCertificateService.getCharacteristic(Characteristic.CameraClientCertificate),
    status: () => management.clientCertificateService.getCharacteristic(Characteristic.CameraClientCertificateStatus),
    upload: () => management.bufferManagementService.getCharacteristic(Characteristic.BufferUploadCommand),
  }
  /**
   * What this camera has said about its client certificate, without debug's prefix.
   */
  const certificateLines = (): string[] => lines
    .filter(line => /client certificate/.test(line))
    .map(line => line.replace(/^.*HAP-NodeJS:ModernCamera:Recording \[Camera\] /, ''))
  const needsUpdate = async () => decodeClientCertificateStatus(Buffer.from(await characteristic.status().handleGetRequest() as string, 'base64'))

  it('should begin inactive and ask for a certificate, with no Camera Key to name', async () => {
    expect(management.serialize()).toEqual({ recordingActive: false, recordingAudioActive: false, nextEventSequence: '1' })
    for (const type of [Characteristic.BufferUploadCommand, Characteristic.BufferEventCommand]) {
      await expect(management.bufferManagementService.getCharacteristic(type).handleGetRequest()).resolves.toBe('')
    }
    await expect(characteristic.csr().handleGetRequest()).resolves.toBe('')
    await expect(characteristic.keyID().handleGetRequest()).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(await needsUpdate()).toBe(true)
  })

  it('should name the camera in its debug output by its imaging sensor, else by the sensor\'s UUID', async () => {
    await needsUpdate()
    expect(lines.join('\n')).toMatch(/HAP-NodeJS:ModernCamera:Recording \[Camera\] The camera needs a client certificate: it holds none/)
    const unnamed = new ModernRecordingManagement(options, () => true, async () => Buffer.from('image'), { sensorUUID: SENSOR })
    try {
      await unnamed.clientCertificateService.getCharacteristic(Characteristic.CameraClientCertificateStatus).handleGetRequest()
      expect(lines.join('\n')).toContain(`[${SENSOR}] The camera needs a client certificate: it holds none`)
    } finally {
      unnamed.destroy()
    }
  })

  it('should say nothing about its certificate until a hub asks', async () => {
    expect(certificateLines()).toEqual([])
    expect(await needsUpdate()).toBe(true)
    expect(await needsUpdate()).toBe(true)
    expect(certificateLines()).toEqual(['The camera needs a client certificate: it holds none'])
  })

  it('should store a Camera Key before acknowledging it and name it by its cmaf Key ID', async () => {
    const key = {
      key: Buffer.alloc(32, 7),
      keyNumber: 9n,
    }
    await characteristic.key().handleSetRequest(encodeCameraKey(key).toString('base64'))
    expect(saves).toContainEqual({ immediate: true })
    expect(decodeCameraKeyID(Buffer.from(await characteristic.keyID().handleGetRequest() as string, 'base64'))).toBe(keyIDOf(9n, 'content'))
    expect(management.serialize().cameraKey).toEqual({
      keyNumber: '9',
      key: key.key.toString('base64'),
    })
    await expect(characteristic.key().handleSetRequest(encodeCameraKey({
      key: Buffer.alloc(31),
      keyNumber: 1n,
    }).toString('base64')))
      .rejects
      .toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    await expect(characteristic.key().handleSetRequest('')).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
    expect(management.serialize().cameraKey?.keyNumber).toBe('9')
  })

  it('should keep the previous Camera Key when a new one cannot be saved', async () => {
    const kept = {
      key: Buffer.alloc(32, 7),
      keyNumber: 9n,
    }
    await characteristic.key().handleSetRequest(encodeCameraKey(kept).toString('base64'))
    const changes: { immediate: boolean }[] = []
    management.setupStateChangeDelegate(() => {
      changes.push({ immediate: false })
    })
    management.setupStateSaveDelegate(() => {
      changes.push({ immediate: true })
      throw new Error('could not write the controller file')
    })

    await expect(characteristic.key().handleSetRequest(encodeCameraKey({
      key: Buffer.alloc(32, 8),
      keyNumber: 10n,
    }).toString('base64')))
      .rejects
      .toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(management.serialize().cameraKey).toEqual({
      keyNumber: '9',
      key: kept.key.toString('base64'),
    })
    expect(decodeCameraKeyID(Buffer.from(await characteristic.keyID().handleGetRequest() as string, 'base64'))).toBe(keyIDOf(9n, 'content'))
    // the storage keeps what it had, so nothing more is asked of it
    expect(changes).toEqual([
      { immediate: true },
    ])
  })

  it('should keep the previous publishing point and its numbering when a new one cannot be saved', async () => {
    management.deserialize({
      recordingActive: false,
      recordingAudioActive: false,
      publishingPoint: pointWire,
      nextEventSequence: '1',
      uploadSessions: {
        destination: destinationOf(point.url),
        last: '12',
      },
    })
    const changes: { immediate: boolean }[] = []
    management.setupStateChangeDelegate(() => {
      changes.push({ immediate: false })
    })
    management.setupStateSaveDelegate(() => {
      changes.push({ immediate: true })
      throw new Error('could not write the controller file')
    })

    const other = encodePublishingPoint({ ...point, url: 'https://elsewhere.invalid/recording/' }).toString('base64')
    await expect(characteristic.point().handleSetRequest(other)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(management.serialize()).toMatchObject({
      publishingPoint: pointWire,
      uploadSessions: {
        destination: destinationOf(point.url),
        last: '12',
      },
    })
    expect(await characteristic.point().handleGetRequest()).toBe(pointWire)
    expect(changes).toEqual([
      { immediate: true },
    ])
  })

  it('should answer a certificate request with its own P-256 key, a raw r||s nonce signature, and keep the key', async () => {
    const nonce = randomBytes(32)
    const response = await characteristic.csr().handleSetRequest(encodeClientCSRRequest(nonce).toString('base64'))
    const { csr, nonceSignature } = decodeClientCSRResponse(Buffer.from(response as string, 'base64'))
    expect(csr.length).toBeGreaterThan(64)
    expect(nonceSignature).toHaveLength(64)
    const privateKey = createPrivateKey(management.serialize().privateKey!)
    expect(verify('sha256', nonce, {
      dsaEncoding: 'ieee-p1363',
      key: createPublicKey(privateKey),
    }, nonceSignature)).toBe(true)
    expect(saves).toContainEqual({ immediate: true })
    expect(await characteristic.csr().handleGetRequest()).toBe(response)
    expect(await needsUpdate()).toBe(true)
  })

  describe.skipIf(openssl === undefined)('the certificate the hub issues', () => {
    async function requestCSR(): Promise<Buffer> {
      const response = await characteristic.csr().handleSetRequest(encodeClientCSRRequest(randomBytes(32)).toString('base64'))
      return decodeClientCSRResponse(Buffer.from(response as string, 'base64')).csr
    }

    it('should keep a certificate for its own request\'s key, and stop asking', async () => {
      const issued = issueCertificate(await requestCSR())
      const wire = encodeClientCertificate(issued).toString('base64')
      await characteristic.certificate().handleSetRequest(wire)
      expect(await characteristic.certificate().handleGetRequest()).toBe(wire)
      expect(await needsUpdate()).toBe(false)
      expect(lines.join('\n')).toMatch(/Client certificate accepted; certificate /)
    })

    it('should keep the previous certificate request key when a new one cannot be saved', async () => {
      await characteristic.certificate().handleSetRequest(encodeClientCertificate(issueCertificate(await requestCSR())).toString('base64'))
      const privateKey = management.serialize().privateKey
      management.setupStateChangeDelegate(() => undefined)
      management.setupStateSaveDelegate(() => {
        throw new Error('could not write the controller file')
      })

      await expect(characteristic.csr().handleSetRequest(encodeClientCSRRequest(randomBytes(32)).toString('base64')))
        .rejects
        .toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(management.serialize().privateKey).toBe(privateKey)
      expect(await needsUpdate()).toBe(false)
    })

    it('should keep its certificate when a replacement or its clearing cannot be saved', async () => {
      const csr = await requestCSR()
      const wire = encodeClientCertificate(issueCertificate(csr)).toString('base64')
      await characteristic.certificate().handleSetRequest(wire)
      management.setupStateChangeDelegate(() => undefined)
      management.setupStateSaveDelegate(() => {
        throw new Error('could not write the controller file')
      })

      await expect(characteristic.certificate().handleSetRequest(encodeClientCertificate(issueCertificate(csr)).toString('base64')))
        .rejects
        .toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(await characteristic.certificate().handleGetRequest()).toBe(wire)
      await expect(characteristic.certificate().handleSetRequest('')).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(await characteristic.certificate().handleGetRequest()).toBe(wire)
      expect(await needsUpdate()).toBe(false)
    })

    it('should refuse a certificate for another key, and keep asking', async () => {
      const csr = await requestCSR()
      await requestCSR()
      await expect(characteristic.certificate().handleSetRequest(encodeClientCertificate(issueCertificate(csr)).toString('base64')))
        .rejects
        .toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      expect(await characteristic.certificate().handleGetRequest()).toBe('')
      expect(await needsUpdate()).toBe(true)
      expect(lines.join('\n')).toMatch(/Client certificate refused: the client certificate is for another key/)
    })

    it('should ask again for a certificate that expires within a week', async () => {
      const wire = encodeClientCertificate(issueCertificate(await requestCSR(), 3)).toString('base64')
      await characteristic.certificate().handleSetRequest(wire)
      // kept for uploads until the renewal arrives, and still asking for one
      expect(await characteristic.certificate().handleGetRequest()).toBe(wire)
      expect(await needsUpdate()).toBe(true)
    })

    it('should answer only once its key is in place, when restored first and imported after', async () => {
      await characteristic.certificate().handleSetRequest(encodeClientCertificate(issueCertificate(await requestCSR())).toString('base64'))
      const { privateKey, ...restored } = management.serialize()
      const moved = new ModernRecordingManagement(options, () => true, async () => Buffer.from('image'), { sensorUUID: SENSOR, name: 'Camera' })
      moved.setupStateChangeDelegate(() => undefined)
      moved.setupStateSaveDelegate(() => undefined)
      lines.length = 0
      try {
        moved.deserialize(restored)
        expect(moved.restoreRecordingIdentity({
          privateKey: createPrivateKey(privateKey!),
        }).privateKey).toBe(true)
        expect(certificateLines()).toEqual(['The camera has a usable client certificate'])
      } finally {
        moved.destroy()
      }
    })

    it('should forget a cleared certificate, and ask for one again', async () => {
      await characteristic.certificate().handleSetRequest(encodeClientCertificate(issueCertificate(await requestCSR())).toString('base64'))
      expect(await needsUpdate()).toBe(false)
      await characteristic.certificate().handleSetRequest('')
      expect(await characteristic.certificate().handleGetRequest()).toBe('')
      expect(management.serialize()).not.toHaveProperty('clientCertificate')
      expect(await needsUpdate()).toBe(true)
    })
  })

  it('should keep upload-session numbering across a replay or CA change, and restart it for another URL', async () => {
    await characteristic.point().handleSetRequest(pointWire)
    expect(await characteristic.point().handleGetRequest()).toBe(pointWire)
    const numbered = {
      ...management.serialize(),
      uploadSessions: {
        destination: destinationOf(point.url),
        last: '41',
      },
    }
    management.deserialize(numbered as ModernRecordingState)
    await characteristic.point().handleSetRequest(pointWire)
    await characteristic.point().handleSetRequest(encodePublishingPoint({
      ...point,
      serverCACertificates: [
        Buffer.from('other-ca'),
      ],
    }).toString('base64'))
    expect(management.serialize().uploadSessions).toEqual({
      destination: destinationOf(point.url),
      last: '41',
    })
    await characteristic.point().handleSetRequest(encodePublishingPoint({ ...point, url: 'https://example.invalid/other/' }).toString('base64'))
    expect(management.serialize().uploadSessions).toEqual({
      destination: destinationOf('https://example.invalid/other/'),
      last: '0',
    })
    await characteristic.point().handleSetRequest('')
    expect(management.serialize()).not.toHaveProperty('publishingPoint')
    expect(management.serialize()).not.toHaveProperty('uploadSessions')
    await expect(characteristic.point().handleSetRequest(encodePublishingPoint({ ...point, url: 'http://example.invalid/' }).toString('base64')))
      .rejects
      .toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
    expect(lines.join('\n')).not.toContain('/recording/')
  })

  it('should refuse an upload an unprovisioned camera cannot publish, without claiming media or a number', async () => {
    await management.recordingManagementService.getCharacteristic(Characteristic.Active).handleSetRequest(true)
    await expect(characteristic.upload().handleSetRequest(encodeBufferUploadCommand({ sessionID: 1n, command: ModernBufferUploadCommand.START }).toString('base64')))
      .rejects
      .toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(camera.opened).toEqual([])
    expect(await characteristic.upload().handleGetRequest()).toBe('')
    expect(lines.join('\n')).toMatch(/refused: not provisioned: no publishing point, no certificate request key, no client certificate, no Camera Key/)
    await expect(characteristic.upload().handleSetRequest(Buffer.from([1, 1, 1]).toString('base64'))).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
  })

  it('should answer a Stop for an upload it does not hold with clip 0', async () => {
    const response = await characteristic.upload().handleSetRequest(encodeBufferUploadCommand({ sessionID: 5n, command: ModernBufferUploadCommand.STOP }).toString('base64'))
    expect(decodeBufferUploadResponse(Buffer.from(response as string, 'base64'))).toBe(0n)
    expect(lines.join('\n')).toMatch(/no such upload, answered clip 0/)
  })

  it('should keep metadata bounded, query inclusively in order and acknowledge inclusively without using Limit as a deletion count', async () => {
    const motion = new Service.MotionSensor('', '')
    management.observeMotion(motion)
    for (let index = 0; index < 66; index++) {
      motion.updateCharacteristic(Characteristic.MotionDetected, index % 2 === 0)
    }
    const events = management.bufferManagementService.getCharacteristic(Characteristic.BufferEventCommand)
    const query = async (sequence: bigint, limit?: bigint) => decodeBufferEventResponse(Buffer.from(await events.handleSetRequest(
      encodeBufferEventCommand({ command: BufferEventCommandType.QUERY, sequenceNumber: sequence, limit }).toString('base64'),
    ) as string, 'base64'))
    const retained = await query(0n, MAX)
    expect(retained).toHaveLength(64)
    expect(retained.map(event => event.sequenceNumber)).toEqual(Array.from({ length: 64 }, (_value, index) => BigInt(index + 3)))
    expect((await query(5n, 2n)).map(event => event.sequenceNumber)).toEqual([5n, 6n])
    expect(await query(65n, 0n)).toHaveLength(2)
    const ack = await events.handleSetRequest(encodeBufferEventCommand({ command: BufferEventCommandType.ACKNOWLEDGE,
      sequenceNumber: 64n, limit: 1n }).toString('base64'))
    expect(decodeBufferEventResponse(Buffer.from(ack as string, 'base64'))).toEqual([])
    expect((await query(0n)).map(event => event.sequenceNumber)).toEqual([65n, 66n])
  })

  it('should queue a motion event for each change of the Motion Sensor it observes, until destroyed', async () => {
    const motion = new Service.MotionSensor('', '')
    management.observeMotion(motion)
    motion.updateCharacteristic(Characteristic.MotionDetected, true)
    motion.updateCharacteristic(Characteristic.MotionDetected, true)
    motion.updateCharacteristic(Characteristic.MotionDetected, false)
    const result = await management.bufferManagementService.getCharacteristic(Characteristic.BufferEventCommand).handleSetRequest(
      encodeBufferEventCommand({ command: BufferEventCommandType.QUERY, sequenceNumber: 0n }).toString('base64'),
    )
    expect(decodeBufferEventResponse(Buffer.from(result as string, 'base64')).map(event => event.motion?.active)).toEqual([true, false])
    management.destroy()
    motion.updateCharacteristic(Characteristic.MotionDetected, true)
    expect(management.serialize().nextEventSequence).toBe('3')
  })

  it('should validate all four event variants before advancing sequence', async () => {
    report({ type: ModernBufferEventType.SESSION_START, cmafSessionID: MAX })
    report({ type: ModernBufferEventType.SESSION_STOP, cmafSessionID: MAX - 1n })
    report({ type: ModernBufferEventType.MOTION, active: false })
    report({ type: ModernBufferEventType.ERROR, cmafSessionID: MAX - 2n, error: ModernCMAFError.TIMEOUT })
    expect(() => report({ type: ModernBufferEventType.ERROR, cmafSessionID: 1n, error: 27 as ModernCMAFError })).toThrow()
    expect(() => report({ type: ModernBufferEventType.SESSION_START, cmafSessionID: MAX + 1n })).toThrow()
    expect(management.serialize().nextEventSequence).toBe('5')
    const result = await management.bufferManagementService.getCharacteristic(Characteristic.BufferEventCommand).handleSetRequest(
      encodeBufferEventCommand({ command: BufferEventCommandType.QUERY, sequenceNumber: 0n }).toString('base64'),
    )
    expect(decodeBufferEventResponse(Buffer.from(result as string, 'base64'))).toEqual([
      {
        sequenceNumber: 1n,
        type: CameraBufferEventType.CMAF_SESSION_START,
        cmafSessionStart: { cmafSessionID: MAX },
      },
      {
        sequenceNumber: 2n,
        type: CameraBufferEventType.CMAF_SESSION_STOP,
        cmafSessionStop: { cmafSessionID: MAX - 1n },
      },
      {
        sequenceNumber: 3n,
        type: CameraBufferEventType.MOTION,
        motion: { active: false },
      },
      {
        sequenceNumber: 4n,
        type: CameraBufferEventType.CMAF_ERROR,
        cmafError: { cmafSessionID: MAX - 2n, error: ModernCMAFError.TIMEOUT },
      },
    ])
  })

  it('should keep the exact uint64 counter on restart, notify its low 32 bits and stop before a sequence is reused', async () => {
    management.deserialize({
      recordingActive: false,
      recordingAudioActive: false,
      nextEventSequence: MAX.toString(),
    })
    report({ type: ModernBufferEventType.MOTION, active: true })
    expect(await management.bufferManagementService.getCharacteristic(Characteristic.BufferEventSequenceNumber).handleGetRequest()).toBe(0xFFFFFFFF)
    expect(management.serialize().nextEventSequence).toBe((MAX + 1n).toString())
    expect(() => report({ type: ModernBufferEventType.MOTION, active: false })).toThrow(RangeError)
    management.deserialize(management.serialize())
    expect(() => report({ type: ModernBufferEventType.MOTION, active: true })).toThrow(RangeError)
  })

  it('should restore identity and readback, then tell the camera only what the home allows', async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const state: ModernRecordingState = {
      recordingActive: true,
      recordingAudioActive: true,
      publishingPoint: pointWire,
      nextEventSequence: '4294967297',
      cameraKey: {
        keyNumber: '3',
        key: Buffer.alloc(32, 1).toString('base64'),
      },
      privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      uploadSessions: {
        destination: destinationOf(point.url),
        last: '12',
      },
    }
    management.deserialize(state)
    expect(management.serialize()).toEqual(state)
    expect(camera.active).toEqual([true])
    expect(camera.audio).toEqual([true])
    expect(decodeCameraKeyID(Buffer.from(await characteristic.keyID().handleGetRequest() as string, 'base64'))).toBe(keyIDOf(3n, 'content'))
    expect(await needsUpdate()).toBe(true)
    expect(await management.bufferManagementService.getCharacteristic(Characteristic.BufferEventSequenceNumber).handleGetRequest()).toBe(0)
    expect(options.onFactoryReset).not.toHaveBeenCalled()
  })

  it.each([
    undefined,
    {},
    { recordingActive: true, recordingAudioActive: false, nextEventSequence: '0' },
    {
      recordingActive: false,
      recordingAudioActive: true,
      nextEventSequence: (MAX + 2n).toString(),
    },
    {
      recordingActive: true,
      recordingAudioActive: false,
      nextEventSequence: '1',
      publishingPoint: '',
    },
    {
      recordingActive: true,
      recordingAudioActive: false,
      nextEventSequence: '1',
      clientCertificate: 'AQEA',
    },
    {
      recordingActive: true,
      recordingAudioActive: false,
      nextEventSequence: '1',
      cameraKey: { keyNumber: '1', key: 'AAAA' },
    },
    {
      recordingActive: true,
      recordingAudioActive: false,
      nextEventSequence: '1',
      privateKey: 'not a key',
    },
    {
      recordingActive: true,
      recordingAudioActive: false,
      nextEventSequence: '1',
      uploadSessions: { destination: null, last: '3' },
    },
  ])('should reject malformed state before replay: %p', (state) => {
    expect(() => validateModernRecordingState(state)).toThrow()
    expect(() => management.deserialize(state as ModernRecordingState)).toThrow()
    expect(camera.active).toEqual([])
  })

  it('should refuse a provisioning write still queued when the camera is reset', async () => {
    const write = characteristic.point().handleSetRequest(pointWire)
    management.handleFactoryReset()
    await expect(write).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(management.serialize()).not.toHaveProperty('publishingPoint')
    expect(await characteristic.point().handleGetRequest()).toBe('')
  })

  it('should refuse a provisioning write that was waiting on its uploads when the camera is reset', async () => {
    await characteristic.point().handleSetRequest(pointWire)
    const pending: (() => void)[] = []
    const uploads = (management as unknown as { uploads: { cancelAll: () => Promise<void> } }).uploads
    uploads.cancelAll = async () => new Promise<void>(resolve => pending.push(resolve))
    const other = encodePublishingPoint({ ...point, url: 'https://elsewhere.invalid/recording/' }).toString('base64')
    const write = characteristic.point().handleSetRequest(other)
    await new Promise(resolve => setImmediate(resolve))
    management.handleFactoryReset()
    for (const resolve of pending) {
      resolve()
    }
    await expect(write).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(management.serialize()).not.toHaveProperty('publishingPoint')
    expect(await characteristic.point().handleGetRequest()).toBe('')
  })

  it('should forget the identity, numbering and readback on reset, with one inactive notification for recording and its audio', async () => {
    management.deserialize({
      recordingActive: true,
      recordingAudioActive: true,
      publishingPoint: pointWire,
      nextEventSequence: '9',
      cameraKey: {
        keyNumber: '3',
        key: Buffer.alloc(32, 1).toString('base64'),
      },
      uploadSessions: {
        destination: destinationOf(point.url),
        last: '12',
      },
    })
    report({ type: ModernBufferEventType.MOTION, active: true })
    camera.active.length = 0
    camera.audio.length = 0
    management.handleFactoryReset()
    expect(management.serialize()).toEqual({ recordingActive: false, recordingAudioActive: false, nextEventSequence: '1' })
    expect(saves.at(-1)).toEqual({ immediate: true })
    expect(camera.active).toEqual([false])
    expect(camera.audio).toEqual([false])
    expect(options.onFactoryReset).not.toHaveBeenCalled()
    await expect(characteristic.keyID().handleGetRequest()).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(await needsUpdate()).toBe(true)
  })

  it('should complete a reset its storage cannot save yet', () => {
    management.setupStateChangeDelegate(() => undefined)
    management.setupStateSaveDelegate(() => {
      throw new Error('Cannot save controllerData before the stored data was loaded!')
    })
    expect(() => management.handleFactoryReset()).not.toThrow()
    expect(camera.active).toEqual([false])
    expect(lines.join('\n')).toMatch(/The reset could not be saved: Cannot save controllerData before the stored data was loaded!/)
  })

  it('should keep imported numbering pending until the hub sets a publishing point, and save the rest at once', async () => {
    const destination = destinationOf(point.url)
    const source = {
      cameraKey: {
        key: Buffer.alloc(32, 9),
        keyNumber: 8n,
      },
      uploadSessions: { destination, last: 42n },
    }
    expect(management.restoreRecordingIdentity(source)).toEqual({
      cameraKey: true,
      privateKey: false,
      stored: false,
      uploadSessions: false,
    })
    expect(management.serialize().cameraKey?.keyNumber).toBe('8')

    await characteristic.point().handleSetRequest(pointWire)
    expect(management.restoreRecordingIdentity(source)).toMatchObject({ cameraKey: false, stored: true, uploadSessions: true })
    expect(management.serialize().uploadSessions).toEqual({ destination, last: '42' })
  })

  it('should adopt an imported identity for the parts it lacks, numbering only forward on the same publishing point', async () => {
    await characteristic.point().handleSetRequest(pointWire)
    await characteristic.key().handleSetRequest(encodeCameraKey({
      key: Buffer.alloc(32, 2),
      keyNumber: 4n,
    }).toString('base64'))
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const adopted = management.restoreRecordingIdentity({
      cameraKey: {
        key: Buffer.alloc(32, 9),
        keyNumber: 8n,
      },
      privateKey,
      uploadSessions: {
        destination: destinationOf(point.url),
        last: 57n,
      },
    })
    expect(adopted).toEqual({
      cameraKey: false,
      privateKey: true,
      stored: true,
      uploadSessions: true,
    })
    expect(management.serialize().cameraKey?.keyNumber).toBe('4')
    expect(management.serialize().uploadSessions).toEqual({
      destination: destinationOf(point.url),
      last: '57',
    })
    expect(management.restoreRecordingIdentity({
      uploadSessions: {
        destination: destinationOf(point.url),
        last: 3n,
      },
    }))
      .toEqual({
        cameraKey: false,
        privateKey: false,
        stored: true,
        uploadSessions: false,
      })
    expect(management.restoreRecordingIdentity({
      uploadSessions: {
        destination: destinationOf('https://elsewhere.invalid/'),
        last: 99n,
      },
    }).uploadSessions)
      .toBe(false)
    expect(lines.join('\n')).toMatch(/Adopted an imported recording identity: privateKey, uploadSessions/)
  })

  it('should say when an imported identity could not be stored yet', () => {
    management.setupStateChangeDelegate(() => undefined)
    management.setupStateSaveDelegate(() => {
      throw new Error('Cannot save controllerData before the stored data was loaded!')
    })
    expect(management.restoreRecordingIdentity({
      cameraKey: {
        key: Buffer.alloc(32, 9),
        keyNumber: 8n,
      },
    }))
      .toEqual({
        cameraKey: true,
        privateKey: false,
        stored: false,
        uploadSessions: false,
      })
  })

  it('should attempt storage again after a failed identity save and update the Key ID', () => {
    const save = vi.fn().mockImplementationOnce(() => {
      throw new Error('could not write the controller file')
    })
    management.setupStateChangeDelegate(() => undefined)
    management.setupStateSaveDelegate(save)
    const source = {
      cameraKey: {
        key: Buffer.alloc(32, 9),
        keyNumber: 8n,
      },
    }

    expect(management.restoreRecordingIdentity(source)).toMatchObject({ cameraKey: true, stored: false })
    expect(management.restoreRecordingIdentity(source)).toMatchObject({ cameraKey: false, stored: true })
    expect(save).toHaveBeenCalledTimes(2)
    expect(decodeCameraKeyID(Buffer.from(characteristic.keyID().value as string, 'base64'))).toBe(keyIDOf(8n, 'content'))
  })

  it('should leave the held identity alone when part of an import is invalid', () => {
    const source = {
      cameraKey: {
        key: Buffer.alloc(32, 9),
        keyNumber: 8n,
      },
      privateKey: 'invalid PEM',
    }

    expect(() => management.restoreRecordingIdentity(source)).toThrow()
    expect(management.serialize().cameraKey).toBeUndefined()
    expect(saves).toEqual([])
  })
})
