import type { Mocked } from 'vitest'

import type { CharacteristicSetCallback } from '../../Characteristic.js'
import type { HAPConnection } from '../../util/eventedhttp.js'
import type {
  ModernImagingSensor,
  ModernOperationCallback,
  ModernPrepareStreamCallback,
  ModernPrepareStreamResponse,
  ModernResultCallback,
  ModernRTPStreamingDelegate,
  ModernWebRTCOffer,
  ModernWebRTCStreamingDelegate,
} from './ModernCameraOptions.js'

import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Characteristic, CharacteristicEventTypes } from '../../Characteristic.js'
import { HAPStatus } from '../../HAPServer.js'
import { HAPConnectionEvent } from '../../util/eventedhttp.js'
import * as tlv from '../../util/tlv.js'
import * as uuid from '../../util/uuid.js'
import { SRTPCryptoSuites, StreamRequestTypes } from '../RTPStreamManagement.js'
import {
  decodeReofferResponse,
  decodeRTPStreamingControlResponse,
  decodeSolicitOfferResponse,
  decodeWebRTCSessionStatusResponse,
  encodeProvideAnswer,
  encodeReoffer,
  encodeRTPStreamingControl,
  encodeRTPStreamingControlResponse,
  encodeSolicitOffer,
  encodeUpdateSession,
  encodeWebRTCStreamingControl,
  RTPStreamingCommand,
  RTPStreamingStatus,
} from './ModernCameraTLV.js'
import { ModernRTPStreamManagement } from './ModernRTPStreamManagement.js'
import { ModernWebRTCManagement } from './ModernWebRTCManagement.js'

import '../../definitions/index.js'

const sensor: ModernImagingSensor = {
  sensorUUID: '11111111-1111-4111-8111-111111111111',
  dimensions: { width: 1920, height: 1080 },
  sensorType: 1,
  sensorIntent: 1,
  videoStreamCapabilities: [],
  rtp: {
    video: {
      codec: 2,
      pt: 99,
      tiers: [
        {
          tierID: 1,
          quality: 2,
          width: 1920,
          height: 1080,
          fps: 30,
          targetAverageBitrateKbps: 2000,
        },
        {
          tierID: 2,
          quality: 3,
          width: 1280,
          height: 720,
          fps: 24,
          targetAverageBitrateKbps: 1000,
        },
      ],
    },
    audio: {
      codec: 3,
      pt: 110,
      tiers: [
        {
          tierID: 3,
          targetAverageBitrateBps: 24000,
          sample_rate: 48,
          bit_depth: 16,
          packet_time: 20,
          channel: 1,
        },
      ],
    },
  },
  webrtc: undefined!,
}
sensor.webrtc = sensor.rtp
const sessionID = '22222222-2222-4222-8222-222222222222'
const otherID = '33333333-3333-4333-8333-333333333333'
const endpoints: ModernPrepareStreamResponse = {
  video: {
    port: 6000,
    ssrc: 10,
    srtp_key: Buffer.alloc(16, 1),
    srtp_salt: Buffer.alloc(14, 2),
  },
  audio: {
    port: 6001,
    ssrc: 20,
    srtp_key: Buffer.alloc(16, 3),
    srtp_salt: Buffer.alloc(14, 4),
  },
}

function connection(): HAPConnection {
  return Object.assign(new EventEmitter(), {
    localAddress: '127.0.0.1',
    getLocalAddress: () => '127.0.0.1',
  }) as unknown as HAPConnection
}

function setup(id = sessionID): string {
  const srtp = tlv.encode(1, 0, 2, Buffer.alloc(16), 3, Buffer.alloc(14))
  return tlv.encode(1, uuid.write(id),
    3, tlv.encode(1, 0, 2, '127.0.0.1', 3, tlv.writeUInt16(5000), 4, tlv.writeUInt16(5001)),
    4, srtp, 5, srtp).toString('base64')
}

function start(id = sessionID, videoTier = 1): string {
  return encodeRTPStreamingControl({
    sessionID: id,
    command: RTPStreamingCommand.START,
    videoTier,
    videoSSRC: 0x12345678,
    audioTier: 3,
    audioSSRC: 0,
  }).toString('base64')
}
function end(id = sessionID): string {
  return encodeRTPStreamingControl({ sessionID: id, command: RTPStreamingCommand.END }).toString('base64')
}

function malformedSetup(field: 'uuid' | 'repeated' | 'version' | 'port' | 'suite' | 'salt' | 'truncated'): string {
  const original = Buffer.from(setup(), 'base64')
  if (field === 'truncated') {
    return original.subarray(0, -1).toString('base64')
  }
  const parsed = tlv.decode(original)
  if (field === 'uuid') {
    parsed[1] = Buffer.alloc(15)
  }
  if (field === 'repeated') {
    return tlv.encode(1, [
      uuid.write(sessionID),
      uuid.write(otherID),
    ], 3, parsed[3], 4, parsed[4], 5, parsed[5]).toString('base64')
  }
  if (field === 'version' || field === 'port') {
    parsed[3] = tlv.encode(1, field === 'version'
      ? Buffer.from([2])
      : Buffer.from([0]), 2, '127.0.0.1',
    3, field === 'port'
      ? Buffer.alloc(1)
      : tlv.writeUInt16(5000), 4, tlv.writeUInt16(5001))
  }
  if (field === 'suite') {
    parsed[4] = tlv.encode(1, 2, 2, Buffer.alloc(16), 3, Buffer.alloc(14))
  }
  if (field === 'salt') {
    parsed[5] = tlv.encode(1, 0, 2, Buffer.alloc(16))
  }
  return tlv.encode(1, parsed[1], 3, parsed[3], 4, parsed[4], 5, parsed[5]).toString('base64')
}

describe('modernRTPStreamManagement', () => {
  let delegate: Mocked<ModernRTPStreamingDelegate>
  let manager: ModernRTPStreamManagement
  let permitted: boolean

  beforeEach(() => {
    permitted = true
    delegate = {
      prepareStream: vi.fn((_request, callback) => callback(undefined, endpoints)),
      handleStreamRequest: vi.fn((_request, callback) => callback()),
    }
    manager = new ModernRTPStreamManagement(sensor, {
      supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
      cameraStreamCount: 2,
    }, delegate, () => permitted)
  })

  afterEach(() => manager.destroy())

  const setupCharacteristic = () => manager.service.getCharacteristic(Characteristic.SetupEndpoints)
  const controlCharacteristic = () => manager.service.getCharacteristic(Characteristic.RTPStreamingControl)
  const readSetup = async (hap?: HAPConnection) => tlv.decode(Buffer.from(await setupCharacteristic().handleGetRequest(hap) as string, 'base64'))
  const writeControl = async (value: string) => decodeRTPStreamingControlResponse(
    Buffer.from(await controlCharacteristic().handleSetRequest(value) as string, 'base64'))

  it('should start with R17 Setup ERROR and an empty modern control response', async () => {
    expect((await readSetup())[2][0]).toBe(2)
    expect(await controlCharacteristic().handleGetRequest()).toBe('')
    expect(controlCharacteristic().value).toBe('')
    expect(setupCharacteristic().value).toBe(tlv.encode(2, 2).toString('base64'))
    expect(manager.service.getCharacteristic(Characteristic.SensorUUID).value).toBe(uuid.write(sensor.sensorUUID).toString('base64'))
  })

  it('should parse malformed Setup before reserving capacity or adding a close listener', async () => {
    const hap = connection()
    await expect(setupCharacteristic().handleSetRequest(tlv.encode(1, uuid.write(sessionID)).toString('base64'), hap))
      .rejects
      .toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
    expect(hap.listenerCount(HAPConnectionEvent.CLOSED)).toBe(0)
    expect(delegate.prepareStream).not.toHaveBeenCalled()
    await setupCharacteristic().handleSetRequest(setup(), hap)
    expect(delegate.prepareStream).toHaveBeenCalledTimes(1)
    expect(hap.listenerCount(HAPConnectionEvent.CLOSED)).toBe(1)
  })

  it('should pass the endpoints on as written and answer Setup with the delegate\'s SSRCs and keys', async () => {
    const hap = connection()
    await setupCharacteristic().handleSetRequest(setup(), hap)
    expect(delegate.prepareStream.mock.calls[0][0]).toEqual({
      sessionID,
      sensorUUID: sensor.sensorUUID,
      sourceAddress: '127.0.0.1',
      targetAddress: '127.0.0.1',
      addressVersion: 'ipv4',
      video: {
        port: 5000,
        srtpCryptoSuite: 0,
        srtp_key: Buffer.alloc(16),
        srtp_salt: Buffer.alloc(14),
      },
      audio: {
        port: 5001,
        srtpCryptoSuite: 0,
        srtp_key: Buffer.alloc(16),
        srtp_salt: Buffer.alloc(14),
      },
    })
    const response = await readSetup(hap)
    expect(response[6].readUInt32LE(0)).toBe(10)
    expect(tlv.decode(response[4])[2]).toEqual(endpoints.video.srtp_key)
    expect(tlv.decode(response[5])[3]).toEqual(endpoints.audio.srtp_salt)
  })

  it('should keep Setup Endpoints success and Busy responses with the requesting connection', async () => {
    const first = connection()
    const second = connection()
    const third = connection()
    const busyID = uuid.generate('busy setup')
    await setupCharacteristic().handleSetRequest(setup(), first)
    await setupCharacteristic().handleSetRequest(setup(otherID), second)
    await setupCharacteristic().handleSetRequest(setup(busyID), third)

    const busy = await readSetup(third)
    expect(busy[2][0]).toBe(1)
    expect(uuid.unparse(busy[1])).toBe(busyID)
    expect(uuid.unparse((await readSetup(first))[1])).toBe(sessionID)
    expect(uuid.unparse((await readSetup(second))[1])).toBe(otherID)
    expect((await readSetup())[2][0]).toBe(2)

    first.emit(HAPConnectionEvent.CLOSED)
    expect((await readSetup(first))[2][0]).toBe(2)
    expect(uuid.unparse((await readSetup(second))[1])).toBe(otherID)
  })

  it('should use the requesting connection for Setup Endpoints in a cached accessory response', async () => {
    const characteristic = setupCharacteristic()
    characteristic.iid = 1
    const owner = connection()
    const other = connection()
    const errorResponse = tlv.encode(2, 2).toString('base64')
    await characteristic.handleSetRequest(setup(), owner)
    expect((await characteristic.toHAP(other, false)).value).toBe(errorResponse)

    const response = await characteristic.handleGetRequest(owner)
    expect((await characteristic.toHAP(other, false)).value).toBe(errorResponse)
    expect((await characteristic.toHAP(owner, false)).value).toBe(response)
  })

  it('should keep the latest Setup response when one connection finishes its writes out of order', async () => {
    const hap = connection()
    let prepared!: ModernPrepareStreamCallback
    delegate.prepareStream.mockImplementationOnce((_request, callback) => {
      prepared = callback
    })
    const pending = setupCharacteristic().handleSetRequest(setup(), hap)
    await setupCharacteristic().handleSetRequest(setup(otherID), hap)

    prepared(undefined, endpoints)
    await pending
    expect(uuid.unparse((await readSetup(hap))[1])).toBe(otherID)

    manager.forceStopStreamingSession(sessionID)
    expect(uuid.unparse((await readSetup(hap))[1])).toBe(otherID)
  })

  it.each([
    'uuid',
    'repeated',
    'version',
    'port',
    'suite',
    'salt',
    'truncated',
  ] as const)(
    'should reject malformed Setup %s before reservation', async (field) => {
      const hap = connection()
      await expect(setupCharacteristic().handleSetRequest(malformedSetup(field), hap)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      expect(hap.listenerCount(HAPConnectionEvent.CLOSED)).toBe(0)
      expect(delegate.prepareStream).not.toHaveBeenCalled()
      await setupCharacteristic().handleSetRequest(setup(), hap)
      await setupCharacteristic().handleSetRequest(setup(otherID), hap)
      expect(delegate.prepareStream).toHaveBeenCalledTimes(2)
    })

  it.each([
    { ...endpoints, audio: undefined },
    {
      ...endpoints,
      video: { ...endpoints.video, srtp_key: undefined },
    },
    {
      ...endpoints,
      audio: { ...endpoints.audio, port: -1 },
    },
    { ...endpoints, addressOverride: '::1' },
  ])('should handle invalid asynchronous prepared results with a normal error and logical release %#', async (invalid) => {
    delegate.prepareStream.mockImplementationOnce((_request, callback) => {
      queueMicrotask(() => callback(undefined, invalid as ModernPrepareStreamResponse))
    })
    const hap = connection()
    await expect(setupCharacteristic().handleSetRequest(setup(), hap)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(hap.listenerCount(HAPConnectionEvent.CLOSED)).toBe(0)
    expect(delegate.handleStreamRequest).not.toHaveBeenCalled()
    expect((await readSetup(hap))[2][0]).toBe(2)
    await setupCharacteristic().handleSetRequest(setup(), hap)
  })

  it('should resolve initial and repeated Start into complete START and RECONFIGURE selections', async () => {
    await setupCharacteristic().handleSetRequest(setup(), connection())
    expect((await writeControl(start())).status).toBe(RTPStreamingStatus.SUCCESS)
    expect(delegate.handleStreamRequest.mock.calls[0][0]).toEqual({
      sessionID,
      sensorUUID: sensor.sensorUUID,
      type: StreamRequestTypes.START,
      video: {
        ...sensor.rtp.video.tiers[0],
        codec: 2,
        pt: 99,
        ssrc: 0x12345678,
      },
      audio: {
        ...sensor.rtp.audio.tiers[0],
        codec: 3,
        pt: 110,
        ssrc: 0,
      },
    })
    expect((await writeControl(start(sessionID, 2))).status).toBe(RTPStreamingStatus.SUCCESS)
    expect(delegate.handleStreamRequest.mock.calls[1][0]).toEqual({
      sessionID,
      sensorUUID: sensor.sensorUUID,
      type: StreamRequestTypes.RECONFIGURE,
      video: {
        ...sensor.rtp.video.tiers[1],
        codec: 2,
        pt: 99,
        ssrc: 0x12345678,
      },
      audio: {
        ...sensor.rtp.audio.tiers[0],
        codec: 3,
        pt: 110,
        ssrc: 0,
      },
    })
    expect(await controlCharacteristic().handleGetRequest()).toBe(encodeRTPStreamingControlResponse(sessionID, 0).toString('base64'))
  })

  it('should not add a pending-Start Busy lock or impose callback completion order', async () => {
    await setupCharacteristic().handleSetRequest(setup(), connection())
    const completions: Array<(error?: Error) => void> = []
    delegate.handleStreamRequest.mockImplementation((_request, callback) => completions.push(callback))
    const first = writeControl(start())
    const second = writeControl(start(sessionID, 2))
    expect(completions).toHaveLength(2)
    expect(delegate.handleStreamRequest.mock.calls.map(([request]) => request.type))
      .toEqual([StreamRequestTypes.START, StreamRequestTypes.START])
    completions[1]()
    expect((await second).status).toBe(0)
    completions[0]()
    expect((await first).status).toBe(0)
  })

  it('should invalidate an errored session without a second STOP or a sibling session cleanup', async () => {
    await setupCharacteristic().handleSetRequest(setup(), connection())
    await setupCharacteristic().handleSetRequest(setup(otherID), connection())
    delegate.handleStreamRequest.mockImplementationOnce((_request, callback) => callback(new Error('media failure')))
    expect((await writeControl(start())).status).toBe(RTPStreamingStatus.ERROR)
    expect((await writeControl(start())).status).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
    expect((await writeControl(start(otherID))).status).toBe(RTPStreamingStatus.SUCCESS)
    expect(delegate.handleStreamRequest.mock.calls.map(([request]) => request.type)).toEqual(['start', 'start'])
  })

  it('should fail undeclared tier resolution without delegation and release that session', async () => {
    await setupCharacteristic().handleSetRequest(setup(), connection())
    expect((await writeControl(start(sessionID, 99))).status).toBe(RTPStreamingStatus.ERROR)
    expect(delegate.handleStreamRequest).not.toHaveBeenCalled()
    expect((await writeControl(start())).status).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
  })

  it('should release an admitted End before STOP completion and preserve No Such Stream', async () => {
    await setupCharacteristic().handleSetRequest(setup(), connection())
    let stopped!: (error?: Error) => void
    delegate.handleStreamRequest.mockImplementationOnce((_request, callback) => {
      stopped = callback
    })
    const pendingEnd = writeControl(end())
    expect((await writeControl(start())).status).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
    stopped()
    expect((await pendingEnd).status).toBe(RTPStreamingStatus.NO_SUCH_STREAM)
  })

  it('should report an error for a failed END after the session is released', async () => {
    await setupCharacteristic().handleSetRequest(setup(), connection())
    await writeControl(start())
    delegate.handleStreamRequest.mockImplementationOnce((_request, callback) => callback(new Error('stop failed')))
    expect((await writeControl(end())).status).toBe(RTPStreamingStatus.ERROR)
    expect((await writeControl(end())).status).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
  })

  it('should retain established media across switch changes but reject Start and End', async () => {
    const hap = connection()
    await setupCharacteristic().handleSetRequest(setup(), hap)
    await writeControl(start())
    permitted = false
    manager.refreshStatus()
    expect(manager.service.getCharacteristic(Characteristic.StatusActive).value).toBe(false)
    expect(delegate.handleStreamRequest).toHaveBeenCalledTimes(1)
    await expect(writeControl(start())).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
    await expect(writeControl(end())).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
    hap.emit(HAPConnectionEvent.CLOSED)
    expect(delegate.handleStreamRequest.mock.calls[1][0].type).toBe(StreamRequestTypes.STOP)
  })

  it('should admit by its own Streaming Enabled, and leave stopping a running stream to the delegate', async () => {
    await setupCharacteristic().handleSetRequest(setup(), connection())
    await writeControl(start())
    manager.service.updateCharacteristic(Characteristic.StreamingEnabled, false)
    expect(manager.service.getCharacteristic(Characteristic.StatusActive).value).toBe(false)
    expect(delegate.handleStreamRequest).toHaveBeenCalledTimes(1)
    await expect(writeControl(end())).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
    manager.forceStopStreamingSession(sessionID)
    expect(delegate.handleStreamRequest).toHaveBeenCalledTimes(1)
  })

  it('should stop a session when the connection that set it up closes, not a later one that controlled it', async () => {
    const origin = connection()
    const later = connection()
    await setupCharacteristic().handleSetRequest(setup(), origin)
    await controlCharacteristic().handleSetRequest(start(), later)
    later.emit(HAPConnectionEvent.CLOSED)
    expect(delegate.handleStreamRequest).toHaveBeenCalledTimes(1)
    origin.emit(HAPConnectionEvent.CLOSED)
    expect(delegate.handleStreamRequest.mock.calls[1][0].type).toBe(StreamRequestTypes.STOP)
  })

  it('should ignore a delegate\'s late prepare callback after the connection closed', async () => {
    let prepared!: ModernPrepareStreamCallback
    delegate.prepareStream.mockImplementationOnce((_request, callback) => {
      prepared = callback
    })
    const hap = connection()
    const pending = setupCharacteristic().handleSetRequest(setup(), hap)
    await Promise.resolve()
    hap.emit(HAPConnectionEvent.CLOSED)
    expect(delegate.handleStreamRequest.mock.calls[0][0].type).toBe(StreamRequestTypes.STOP)
    prepared(undefined, endpoints)
    await pending
    expect((await readSetup(hap))[2][0]).toBe(2)
    expect((await writeControl(start())).status).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
  })

  it('should keep a replacement session when the previous setup with the same ID fails late', async () => {
    const hap = connection()
    let prepared!: ModernPrepareStreamCallback
    delegate.prepareStream.mockImplementationOnce((_request, callback) => {
      prepared = callback
    })
    const pending = setupCharacteristic().handleSetRequest(setup(), hap)
    const failed = expect(pending).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    await Promise.resolve()
    manager.forceStopStreamingSession(sessionID)
    await setupCharacteristic().handleSetRequest(setup(), hap)

    prepared(new Error('old setup failed'))
    await failed
    expect(hap.listenerCount(HAPConnectionEvent.CLOSED)).toBe(1)
    expect((await readSetup(hap))[2][0]).toBe(0)
    expect((await writeControl(start())).status).toBe(RTPStreamingStatus.SUCCESS)
  })

  it('should forget a force-stopped session without calling the delegate, and save streaming enabled', async () => {
    await setupCharacteristic().handleSetRequest(setup(), connection())
    manager.forceStopStreamingSession(sessionID)
    expect(delegate.handleStreamRequest).not.toHaveBeenCalled()
    expect((await writeControl(start())).status).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
    manager.deserialize({ streamingEnabled: false })
    expect(manager.serialize()).toEqual({ streamingEnabled: false })
    manager.handleFactoryReset()
    expect(manager.serialize()).toEqual({ streamingEnabled: true })
    expect(await controlCharacteristic().handleGetRequest()).toBe('')
    expect(controlCharacteristic().value).toBe('')
    expect(setupCharacteristic().value).toBe(tlv.encode(2, 2).toString('base64'))
  })
})

describe('modernWebRTCManagement', () => {
  let delegate: Mocked<ModernWebRTCStreamingDelegate>
  let manager: ModernWebRTCManagement
  let permitted: boolean

  beforeEach(() => {
    permitted = true
    delegate = {
      handleOfferRequest: vi.fn((_request, callback) => callback(undefined, { sdpOffer: 'v=0\r\n' })),
      handleAnswerRequest: vi.fn((_request, callback) => callback()),
      handleReofferRequest: vi.fn((_request, callback) => callback(undefined, { sdpAnswer: 'v=0\r\n' })),
      handleSessionUpdateRequest: vi.fn((_request, callback) => callback()),
      handleEndRequest: vi.fn((_request, callback) => callback()),
    }
    manager = new ModernWebRTCManagement(sensor, { maxSessions: 2 }, delegate, () => permitted)
  })

  afterEach(() => manager.destroy())

  const characteristic = (type: typeof Characteristic.WebRTCSolicitOffer) => manager.service.getCharacteristic(type)
  const count = () => manager.service.getCharacteristic(Characteristic.WebRTCNumberOfActiveSessions).value
  const solicit = async (hap = connection(), sframeEnabled = false) => decodeSolicitOfferResponse(Buffer.from(
    await characteristic(Characteristic.WebRTCSolicitOffer).handleSetRequest(
      encodeSolicitOffer({ sframeEnabled }).toString('base64'), hap) as string, 'base64'))
  const answer = async (id: string) => decodeWebRTCSessionStatusResponse(Buffer.from(
    await characteristic(Characteristic.WebRTCProvideAnswer).handleSetRequest(encodeProvideAnswer({
      sessionID: id, sdpAnswer: 'v=0\r\n', additionalCandidates: [],
    }).toString('base64')) as string, 'base64'))
  const endWebRTC = async (id: string) => decodeWebRTCSessionStatusResponse(Buffer.from(
    await characteristic(Characteristic.WebRTCStreamingControl).handleSetRequest(encodeWebRTCStreamingControl({
      sessionID: id, command: 1,
    }).toString('base64')) as string, 'base64'))
  const update = async (id: string) => decodeWebRTCSessionStatusResponse(Buffer.from(
    await characteristic(Characteristic.WebRTCUpdateSession).handleSetRequest(encodeUpdateSession({
      sessionID: id,
      receiveKeysToAdd: [
        {
          key: Buffer.from('received key'),
          kid: 0xFEDCBA9876543210n,
        },
      ],
      receiveKIDsToRemove: [0xFFFFFFFFFFFFFFFFn],
    }).toString('base64')) as string, 'base64'))
  const reoffer = async (id: string, sframeEnabled = false) => decodeReofferResponse(Buffer.from(
    await characteristic(Characteristic.WebRTCReoffer).handleSetRequest(encodeReoffer({
      sessionID: id,
      sdpOffer: 'v=0\r\n',
      options: { sframeEnabled },
    }).toString('base64')) as string, 'base64'))
  const writeWithCallback = (type: typeof Characteristic.WebRTCSolicitOffer, value: string, responded: () => void) =>
    new Promise<string>((resolve, reject) => {
      const callback: CharacteristicSetCallback = (error, response) => {
        if (error) {
          reject(error)
        } else {
          responded()
          resolve(response as string)
        }
      }
      characteristic(type).emit(CharacteristicEventTypes.SET, value, callback, undefined)
    })

  it('should start with zero established sessions and empty per-command response readback', async () => {
    expect(count()).toBe(0)
    for (const type of [
      Characteristic.WebRTCSolicitOffer,
      Characteristic.WebRTCProvideAnswer,
      Characteristic.WebRTCStreamingControl,
      Characteristic.WebRTCReoffer,
      Characteristic.WebRTCUpdateSession,
    ]) {
      expect(await characteristic(type).handleGetRequest()).toBe('')
      expect(characteristic(type).value).toBe('')
    }
    expect(manager.service.testCharacteristic(Characteristic.StatusActive)).toBe(false)
  })

  it('should answer a read of a WebRTC response with the reader\'s own, also in a cached accessory response', async () => {
    const owner = connection()
    const other = connection()
    const key = {
      key: Buffer.alloc(32, 9),
      kid: 2n,
    }
    delegate.handleOfferRequest.mockImplementationOnce((_request, callback) => callback(undefined, {
      sdpOffer: 'v=0\r\n', sframeConfiguration: key,
    }))
    const solicitOffer = characteristic(Characteristic.WebRTCSolicitOffer)
    solicitOffer.iid = 1
    const offer = await solicitOffer.handleSetRequest(encodeSolicitOffer({ sframeEnabled: true }).toString('base64'), owner) as string
    expect(decodeSolicitOfferResponse(Buffer.from(offer, 'base64')).sframeConfiguration).toEqual(key)

    expect(await solicitOffer.handleGetRequest(other)).toBe('')
    expect((await solicitOffer.toHAP(other, false)).value).toBe('')
    expect(await solicitOffer.handleGetRequest(owner)).toBe(offer)
    expect((await solicitOffer.toHAP(owner, false)).value).toBe(offer)

    const provideAnswer = characteristic(Characteristic.WebRTCProvideAnswer)
    const status = await provideAnswer.handleSetRequest(encodeProvideAnswer({
      sessionID: uuid.generate('no such session'),
      sdpAnswer: 'v=0\r\n',
      additionalCandidates: [],
    }).toString('base64'), owner) as string
    expect(await provideAnswer.handleGetRequest(other)).toBe('')
    expect(await provideAnswer.handleGetRequest(owner)).toBe(status)
  })

  it('should send an empty solicitation to the delegate and return its SFrame configuration', async () => {
    const hap = connection()
    const key = {
      key: Buffer.alloc(32, 7),
      kid: 1n,
    }
    delegate.handleOfferRequest.mockImplementationOnce((_request, callback) => callback(undefined, {
      sdpOffer: 'v=0\r\n', sframeConfiguration: key,
    }))
    const response = await characteristic(Characteristic.WebRTCSolicitOffer).handleSetRequest('', hap) as string
    const offer = decodeSolicitOfferResponse(Buffer.from(response, 'base64'))
    expect(offer.status).toBe(0)
    expect(uuid.isValid(offer.sessionID!)).toBe(true)
    expect(offer.sdpOffer).toBe('v=0\r\n')
    expect(offer.sframeConfiguration).toEqual(key)
    expect(delegate.handleOfferRequest).toHaveBeenCalledTimes(1)
    expect(delegate.handleOfferRequest.mock.calls[0][0]).toEqual({
      sessionID: offer.sessionID,
      sensorUUID: sensor.sensorUUID,
      options: { sframeEnabled: false },
    })
    expect(await characteristic(Characteristic.WebRTCSolicitOffer).handleGetRequest(hap)).toBe(response)
    expect(hap.listenerCount(HAPConnectionEvent.CLOSED)).toBe(1)
    expect(count()).toBe(0)
    expect((await answer(offer.sessionID!)).status).toBe(0)
    expect(count()).toBe(1)
    hap.emit(HAPConnectionEvent.CLOSED)
    expect(count()).toBe(0)
    expect(hap.listenerCount(HAPConnectionEvent.CLOSED)).toBe(0)
    expect(delegate.handleEndRequest).toHaveBeenCalledTimes(1)
  })

  it('should apply privacy admission to an empty solicitation before reserving or delegating', async () => {
    const hap = connection()
    permitted = false
    const response = await characteristic(Characteristic.WebRTCSolicitOffer).handleSetRequest('', hap) as string
    expect(decodeSolicitOfferResponse(Buffer.from(response, 'base64')).status).toBe(1)
    expect(delegate.handleOfferRequest).not.toHaveBeenCalled()
    expect(hap.listenerCount(HAPConnectionEvent.CLOSED)).toBe(0)
    expect(count()).toBe(0)
  })

  it.each([
    Buffer.from([2, 1, 0]),
    Buffer.from([1, 0]),
    Buffer.from([1, 3, 1, 1, 2]),
    Buffer.from([1, 4, 1, 2, 0, 0]),
    Buffer.from([1, 5, 1]),
  ])('should reject malformed nonempty solicitations before reserving or delegating %#', async (request) => {
    const hap = connection()
    await expect(characteristic(Characteristic.WebRTCSolicitOffer).handleSetRequest(request.toString('base64'), hap))
      .rejects
      .toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
    expect(delegate.handleOfferRequest).not.toHaveBeenCalled()
    expect(hap.listenerCount(HAPConnectionEvent.CLOSED)).toBe(0)
    expect(count()).toBe(0)
    expect((await solicit(hap)).status).toBe(0)
  })

  it('should reserve pending/offered peers against capacity but count only established transport', async () => {
    const callbacks: Array<ModernResultCallback<ModernWebRTCOffer>> = []
    delegate.handleOfferRequest.mockImplementation((_request, callback) => callbacks.push(callback))
    const first = solicit()
    const second = solicit()
    await Promise.resolve()
    expect(count()).toBe(0)
    expect((await solicit()).status).toBe(2)
    expect(delegate.handleOfferRequest).toHaveBeenCalledTimes(2)
    callbacks[0](undefined, { sdpOffer: 'v=0' })
    callbacks[1](undefined, { sdpOffer: 'v=0' })
    const offered = await first
    await second
    expect(count()).toBe(0)
    await answer(offered.sessionID!)
    expect(count()).toBe(1)
  })

  it('should return Privacy Mode Active for a disallowed offer without reserving or delegating', async () => {
    permitted = false
    expect((await solicit()).status).toBe(1)
    expect(delegate.handleOfferRequest).not.toHaveBeenCalled()
    expect(count()).toBe(0)
  })

  it('should deliver early receive-key updates losslessly before Answer', async () => {
    const offer = await solicit()
    expect((await update(offer.sessionID!)).status).toBe(0)
    expect(delegate.handleSessionUpdateRequest.mock.calls[0][0]).toEqual({
      sessionID: offer.sessionID,
      sensorUUID: sensor.sensorUUID,
      receiveKeysToAdd: [
        {
          key: Buffer.from('received key'),
          kid: 0xFEDCBA9876543210n,
        },
      ],
      receiveKIDsToRemove: [0xFFFFFFFFFFFFFFFFn],
    })
    expect(delegate.handleAnswerRequest).not.toHaveBeenCalled()
    expect(count()).toBe(0)
  })

  it('should wait for the single establishment-complete Answer callback and respond before the count notification', async () => {
    const offer = await solicit()
    let established!: ModernOperationCallback
    delegate.handleAnswerRequest.mockImplementationOnce((_request, callback) => {
      established = callback
    })
    const order: string[] = []
    manager.service.getCharacteristic(Characteristic.WebRTCNumberOfActiveSessions)
      .on('change', () => order.push('count'))
    const pending = writeWithCallback(Characteristic.WebRTCProvideAnswer, encodeProvideAnswer({
      sessionID: offer.sessionID!, sdpAnswer: 'v=0', additionalCandidates: [],
    }).toString('base64'), () => order.push('response'))
    expect(count()).toBe(0)
    established()
    expect(decodeWebRTCSessionStatusResponse(Buffer.from(await pending, 'base64')).status).toBe(0)
    expect(order).toEqual(['response', 'count'])
    expect(count()).toBe(1)
    await answer(offer.sessionID!)
    expect(count()).toBe(1)
  })

  it('should preserve absent ICE associations and m-line index zero', async () => {
    delegate.handleOfferRequest.mockImplementationOnce((_request, callback) => callback(undefined, {
      sdpOffer: 'v=0',
      additionalCandidates: [
        { candidate: 'candidate:1' },
        { candidate: 'candidate:2', sdpMLineIndex: 0 },
      ],
    }))
    const offer = await solicit()
    expect(offer.additionalCandidates).toEqual([
      { candidate: 'candidate:1', sdpMid: undefined, sdpMLineIndex: undefined },
      { candidate: 'candidate:2', sdpMid: undefined, sdpMLineIndex: 0 },
    ])
    await characteristic(Characteristic.WebRTCProvideAnswer).handleSetRequest(encodeProvideAnswer({
      sessionID: offer.sessionID!,
      sdpAnswer: 'v=0',
      additionalCandidates: [
        { candidate: 'candidate:3', sdpMLineIndex: 0 },
      ],
    }).toString('base64'))
    expect(delegate.handleAnswerRequest.mock.calls[0][0].additionalCandidates[0].sdpMLineIndex).toBe(0)
  })

  it.each([
    undefined,
    { sdpOffer: '' },
    { sdpOffer: 'v=0' },
    {
      sdpOffer: 'v=0',
      sframeConfiguration: {
        key: Buffer.from('key'),
        kid: -1n,
      },
    },
  ])('should reject structurally incomplete offer/SFrame results and release ownership %#', async (result) => {
    delegate.handleOfferRequest.mockImplementationOnce((_request, callback) => callback(undefined, result))
    expect((await solicit(connection(), true)).status).toBe(2)
    expect(delegate.handleEndRequest).not.toHaveBeenCalled()
    expect((await solicit()).status).toBe(0)
  })

  it('should pass SFrame output and successful renegotiation without another count increment', async () => {
    const key = {
      key: Buffer.from('key'),
      kid: 0xFFFFFFFFFFFFFFFFn,
    }
    delegate.handleOfferRequest.mockImplementationOnce((_request, callback) => callback(undefined, { sdpOffer: 'v=0', sframeConfiguration: key }))
    const offer = await solicit(connection(), true)
    expect(offer.sframeConfiguration).toEqual(key)
    await answer(offer.sessionID!)
    delegate.handleReofferRequest.mockImplementationOnce((_request, callback) => callback(undefined, { sdpAnswer: 'v=0', sframeConfiguration: key }))
    expect((await reoffer(offer.sessionID!, true)).sframeConfiguration).toEqual(key)
    expect(count()).toBe(1)
    expect((await update(offer.sessionID!)).status).toBe(0)
    expect(count()).toBe(1)
  })

  it('should not invent a pending-Answer Busy lock for early key/reoffer requests', async () => {
    const offer = await solicit()
    let established!: ModernOperationCallback
    delegate.handleAnswerRequest.mockImplementationOnce((_request, callback) => {
      established = callback
    })
    const pending = answer(offer.sessionID!)
    expect((await update(offer.sessionID!)).status).toBe(0)
    expect((await reoffer(offer.sessionID!)).status).toBe(0)
    established()
    await pending
  })

  it('should release End capacity immediately and respond before the count update after a failed teardown', async () => {
    const offer = await solicit()
    await answer(offer.sessionID!)
    let stopped!: ModernOperationCallback
    delegate.handleEndRequest.mockImplementationOnce((_request, callback) => {
      stopped = callback
    })
    const order: string[] = []
    manager.service.getCharacteristic(Characteristic.WebRTCNumberOfActiveSessions).on('change', () => order.push('count'))
    const pending = writeWithCallback(Characteristic.WebRTCStreamingControl, encodeWebRTCStreamingControl({
      sessionID: offer.sessionID!, command: 1,
    }).toString('base64'), () => order.push('response'))
    expect((await update(offer.sessionID!)).status).toBe(1)
    expect((await solicit()).status).toBe(0)
    stopped(new Error('teardown failed'))
    expect(decodeWebRTCSessionStatusResponse(Buffer.from(await pending, 'base64')).status).toBe(3)
    expect(order).toEqual(['response', 'count'])
    expect(count()).toBe(0)
  })

  it('should end offered peers without decrementing an established count', async () => {
    const established = await solicit()
    await answer(established.sessionID!)
    const offered = await solicit()
    expect((await endWebRTC(offered.sessionID!)).status).toBe(0)
    expect(count()).toBe(1)
  })

  it.each(['handleAnswerRequest', 'handleReofferRequest', 'handleSessionUpdateRequest'] as const)(
    'should invalidate callback failure from %s without another End', async (method) => {
      const offer = await solicit()
      await answer(offer.sessionID!)
      delegate[method].mockImplementationOnce((_request, callback) => callback(new Error('provider failed')))
      const request = { handleAnswerRequest: answer, handleReofferRequest: reoffer, handleSessionUpdateRequest: update }[method]
      expect((await request(offer.sessionID!)).status).toBe(3)
      expect(count()).toBe(0)
      expect(delegate.handleEndRequest).not.toHaveBeenCalled()
      expect((await update(offer.sessionID!)).status).toBe(1)
    })

  it('should reject every external established-session control while disabled without stopping media', async () => {
    const origin = connection()
    const offer = await solicit(origin)
    await answer(offer.sessionID!)
    permitted = false
    for (const operation of [answer, reoffer, update, endWebRTC]) {
      await expect(operation(offer.sessionID!)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
    }
    expect(delegate.handleEndRequest).not.toHaveBeenCalled()
    expect(count()).toBe(1)
    origin.emit(HAPConnectionEvent.CLOSED)
    expect(delegate.handleEndRequest).toHaveBeenCalledTimes(1)
    expect(count()).toBe(0)
  })

  it('should tie a WebRTC session to the connection that started it, and only forget one the delegate stopped', async () => {
    const origin = connection()
    const later = connection()
    const offer = await solicit(origin)
    await characteristic(Characteristic.WebRTCProvideAnswer).handleSetRequest(encodeProvideAnswer({
      sessionID: offer.sessionID!, sdpAnswer: 'v=0', additionalCandidates: [],
    }).toString('base64'), later)
    later.emit(HAPConnectionEvent.CLOSED)
    expect(count()).toBe(1)
    manager.forceStopStreamingSession(offer.sessionID!)
    expect(count()).toBe(0)
    expect(delegate.handleEndRequest).not.toHaveBeenCalled()
    origin.emit(HAPConnectionEvent.CLOSED)
    expect(delegate.handleEndRequest).not.toHaveBeenCalled()
  })

  it('should complete a pending offer after its connection closed without keeping the session', async () => {
    let offered!: ModernResultCallback<ModernWebRTCOffer>
    delegate.handleOfferRequest.mockImplementationOnce((_request, callback) => {
      offered = callback
    })
    const hap = connection()
    const pending = solicit(hap)
    await Promise.resolve()
    hap.emit(HAPConnectionEvent.CLOSED)
    offered(undefined, { sdpOffer: 'v=0' })
    const response = await pending
    expect(response.status).toBe(0)
    expect((await answer(response.sessionID!)).status).toBe(1)
    expect(count()).toBe(0)
  })

  it('should clear runtime responses/count on reset while restoring enable preferences independently', async () => {
    const offer = await solicit()
    await answer(offer.sessionID!)
    manager.deserialize({ streamingEnabled: false })
    expect(manager.serialize()).toEqual({ streamingEnabled: false })
    manager.handleFactoryReset()
    expect(manager.serialize()).toEqual({ streamingEnabled: true })
    expect(count()).toBe(0)
    expect(await characteristic(Characteristic.WebRTCSolicitOffer).handleGetRequest()).toBe('')
    expect(await characteristic(Characteristic.WebRTCProvideAnswer).handleGetRequest()).toBe('')
    expect(characteristic(Characteristic.WebRTCSolicitOffer).value).toBe('')
    expect(characteristic(Characteristic.WebRTCProvideAnswer).value).toBe('')
  })
})
