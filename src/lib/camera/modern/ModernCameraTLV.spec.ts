import { Buffer } from 'node:buffer'

import { describe, expect, it } from 'vitest'

import { modernAdvertisement, modernSensor } from '../../../test-utils/modernCamera.js'
import * as tlv from '../../util/tlv.js'
import {
  AudioTierBitDepth,
  AudioTierSampleRate,
  BufferEventCommandType,
  CAMERA_ZONES_DATA_VERSION,
  CameraBufferEventType,
  cameraZonesFromZoneData,
  decodeBufferActivityCommand,
  decodeBufferEventCommand,
  decodeBufferEventResponse,
  decodeBufferUploadCommand,
  decodeBufferUploadResponse,
  decodeCameraCapabilities,
  decodeCameraKey,
  decodeCameraKeyID,
  decodeCameraZones,
  decodeClientCertificate,
  decodeClientCertificateStatus,
  decodeClientCSRRequest,
  decodeClientCSRResponse,
  decodeContributingSensors,
  decodeProvideAnswer,
  decodePublishingPoint,
  decodeReoffer,
  decodeReofferResponse,
  decodeRTPStreamingControl,
  decodeRTPStreamingControlResponse,
  decodeSolicitOffer,
  decodeSolicitOfferResponse,
  decodeSupportedAudioStreamTiers,
  decodeSupportedVideoStreamTiers,
  decodeUpdateSession,
  decodeWebRTCSessionStatusResponse,
  decodeWebRTCStreamingControl,
  encodeBufferActivityCommand,
  encodeBufferEventCommand,
  encodeBufferEventResponse,
  encodeBufferUploadCommand,
  encodeBufferUploadResponse,
  encodeCameraCapabilities,
  encodeCameraKey,
  encodeCameraKeyID,
  encodeCameraZones,
  encodeClientCertificate,
  encodeClientCertificateStatus,
  encodeClientCSRRequest,
  encodeClientCSRResponse,
  encodeContributingSensors,
  encodeModernCameraCapabilities,
  encodeModernStreamAdvertisement,
  encodeProvideAnswer,
  encodePublishingPoint,
  encodeReoffer,
  encodeReofferResponse,
  encodeRTPStreamingControl,
  encodeRTPStreamingControlResponse,
  encodeSolicitOffer,
  encodeSolicitOfferResponse,
  encodeSupportedAudioStreamTiers,
  encodeSupportedVideoStreamTiers,
  encodeUpdateSession,
  encodeWebRTCSessionStatusResponse,
  encodeWebRTCStreamingControl,
  ModernAudioCodecType,
  ModernBufferActivity,
  ModernBufferStopAction,
  ModernBufferUploadCommand,
  ModernCMAFError,
  ModernSensorIntent,
  ModernSensorType,
  ModernVideoCodecType,
  ModernVideoQuality,
  ModernZoneApplicationMethod,
  RTPStreamingCommand,
  RTPStreamingStatus,
  validateCameraZones,
  WebRTCSolicitOfferStatus,
  WebRTCStreamingControlCommand,
  WebRTCStreamingStatus,
} from './ModernCameraTLV.js'

// every expectation below is against Apple's "HomeKit Secure Video Open Source
// Compatibility Guide" (Developer Preview, 2026-06-03), §4

const SESSION_UUID = '8ac4bfaa-8b0d-4c3f-9f31-0d2e1a9d7c55'
const SENSOR_UUID = '1f8b31d0-6f2e-4a0e-9d9a-2b8e5f6c1a44'

describe('supported Video Stream Tiers (§4.3)', () => {
  const value = {
    codec: ModernVideoCodecType.H265,
    payloadType: 99,
    tiers: [
      {
        identifier: 1,
        quality: ModernVideoQuality.HIGH,
        targetAverageBitrate: 2800,
        width: 2560,
        height: 1440,
        frameRate: 30,
      },
      {
        identifier: 2,
        quality: ModernVideoQuality.MEDIUM,
        targetAverageBitrate: 1700,
        width: 1920,
        height: 1080,
        frameRate: 30,
      },
      {
        identifier: 3,
        quality: ModernVideoQuality.LOW,
        targetAverageBitrate: 180,
        width: 640,
        height: 360,
        frameRate: 15,
      },
    ],
  }

  it('should round-trip a three tier advertisement', () => {
    expect(decodeSupportedVideoStreamTiers(encodeSupportedVideoStreamTiers(value))).toEqual(value)
  })

  it('should encode codec and payload type at the documented types', () => {
    const entries = tlv.decodeWithLists(encodeSupportedVideoStreamTiers(value))
    expect((entries[1] as Buffer).readUInt8(0)).toBe(ModernVideoCodecType.H265)
    expect((entries[2] as Buffer).readUInt8(0)).toBe(99)
    expect(Array.isArray(entries[3])).toBe(true)
    expect((entries[3] as Buffer[]).length).toBe(3)
  })

  it('should encode tier fields with the documented widths', () => {
    const single = encodeSupportedVideoStreamTiers({
      ...value,
      tiers: [value.tiers[0]],
    })
    const tier = tlv.decodeWithLists(tlv.decodeWithLists(single)[3] as Buffer)
    expect((tier[1] as Buffer).length).toBe(4) // identifier, uint32
    expect((tier[2] as Buffer).length).toBe(1) // quality, enum
    expect((tier[3] as Buffer).length).toBe(4) // target average bitrate, uint32
    expect((tier[4] as Buffer).length).toBe(2) // width, uint16
    expect((tier[5] as Buffer).length).toBe(2) // height, uint16
    expect((tier[6] as Buffer).length).toBe(1) // frame rate, uint8
  })

  it('should number H.264 as 1 and H.265 as 2, unlike CameraController\'s codec types', () => {
    expect(ModernVideoCodecType.H264).toBe(1)
    expect(ModernVideoCodecType.H265).toBe(2)
  })
})

describe('supported Audio Stream Tiers (§4.4)', () => {
  const value = {
    codec: ModernAudioCodecType.OPUS,
    payloadType: 110,
    tiers: [
      {
        identifier: 1,
        targetAverageBitrate: 24000,
        sampleRate: AudioTierSampleRate.KHZ_48,
        bitDepth: AudioTierBitDepth.BIT_16,
        packetTime: 20,
        numberOfChannels: 1,
      },
    ],
  }

  it('should round-trip the single allowed tier', () => {
    expect(decodeSupportedAudioStreamTiers(encodeSupportedAudioStreamTiers(value))).toEqual(value)
  })

  it('should number opus as codec 3', () => {
    expect(ModernAudioCodecType.OPUS).toBe(3)
  })
})

describe('camera Capabilities (§4.5)', () => {
  const value = {
    version: 1,
    sensors: [
      {
        sensorUUID: SENSOR_UUID,
        dimensions: { width: 2560, height: 1440 },
        sensorType: ModernSensorType.PRIMARY,
        sensorIntent: ModernSensorIntent.MAIN,
        videoStreamCapabilities: [
          {
            identifier: '3d8f1c22-0b47-4f61-8a55-91cc0d2b7e30',
            videoQuality: ModernVideoQuality.HIGH,
            width: 2560,
            height: 1440,
            framesPerSecond: 30,
            averageBitRate: 2800,
            peakBitRate: 3000,
          },
        ],
      },
    ],
  }

  it('should round-trip a single sensor', () => {
    expect(decodeCameraCapabilities(encodeCameraCapabilities(value))).toEqual(value)
  })

  it('should round-trip multiple sensors', () => {
    const multi = {
      version: 1,
      sensors: [
        value.sensors[0],
        {
          ...value.sensors[0],
          sensorUUID: '9b1e77aa-5c33-4d21-b0f6-77ac1e2d4488',
          sensorType: ModernSensorType.GENERIC,
          sensorIntent: ModernSensorIntent.PACKAGE,
        },
      ],
    }
    const decoded = decodeCameraCapabilities(encodeCameraCapabilities(multi))
    expect(decoded.sensors).toHaveLength(2)
    expect(decoded).toEqual(multi)
  })
})

describe('contributing Sensors (§4.6)', () => {
  it('should round-trip a sensor list', () => {
    const sensors = [SENSOR_UUID, '9b1e77aa-5c33-4d21-b0f6-77ac1e2d4488']
    expect(decodeContributingSensors(encodeContributingSensors(sensors))).toEqual(sensors)
  })

  it('should round-trip an empty list', () => {
    expect(decodeContributingSensors(encodeContributingSensors([]))).toEqual([])
  })
})

describe('camera Key and Key ID (§4.7, §4.8)', () => {
  it('should round-trip a key with a uint64 key number', () => {
    const value = {
      key: Buffer.alloc(32, 7),
      keyNumber: 18446744073709551615n,
    }
    expect(decodeCameraKey(encodeCameraKey(value))).toEqual(value)
  })

  it('should round-trip a key id beyond the safe integer range', () => {
    const keyID = 9007199254740993n // Number.MAX_SAFE_INTEGER + 2
    expect(decodeCameraKeyID(encodeCameraKeyID(keyID))).toBe(keyID)
  })
})

describe('buffer Upload Command (§4.9)', () => {
  it('should round-trip a StartAndStop command', () => {
    const value = {
      sessionID: 42n,
      command: ModernBufferUploadCommand.START_AND_STOP,
      start: 16800000000000000000n,
      stop: 16800000000000000001n,
      stopAction: ModernBufferStopAction.FINALIZE,
    }
    expect(decodeBufferUploadCommand(encodeBufferUploadCommand(value))).toEqual(value)
  })

  it('should omit absent optional fields', () => {
    const decoded = decodeBufferUploadCommand(encodeBufferUploadCommand({
      sessionID: 1n,
      command: ModernBufferUploadCommand.STOP,
    }))
    expect(decoded.start).toBeUndefined()
    expect(decoded.stop).toBeUndefined()
    expect(decoded.stopAction).toBeUndefined()
  })

  it('should round-trip the clip id response', () => {
    expect(decodeBufferUploadResponse(encodeBufferUploadResponse(987654321n))).toBe(987654321n)
  })
})

describe('buffer Activity Command (§4.10)', () => {
  it('should round-trip an NTP timestamped activity', () => {
    const value = {
      start: 16800000000000000000n,
      duration: 30000n,
      activity: ModernBufferActivity.SHOULD_RECORD,
    }
    expect(decodeBufferActivityCommand(encodeBufferActivityCommand(value))).toEqual(value)
  })

  // two writes in the form a tvOS 27 home hub sends: it encodes Duration in as
  // few bytes as the value needs, 2 for 1999 ms and 1 for 64 ms, so a fixed
  // 8-byte read rejects every one
  it('should decode the hub\'s writes, whose Duration is shorter than 8 bytes', () => {
    expect(decodeBufferActivityCommand(Buffer.from('010800000080563412ec0202cf07030101', 'hex'))).toEqual({
      start: 0xEC12345680000000n,
      duration: 1999n,
      activity: ModernBufferActivity.SHOULD_RECORD,
    })
    expect(decodeBufferActivityCommand(Buffer.from('010800000040563412ec020140030102', 'hex'))).toEqual({
      start: 0xEC12345640000000n,
      duration: 64n,
      activity: ModernBufferActivity.SHOULD_NOT_RECORD,
    })
  })
})

describe('uint64 fields of any width', () => {
  it('should read a short field as the little-endian value it holds', () => {
    const upload = Buffer.concat([
      tlv.encode(0x01, Buffer.from([0x39, 0x30])),
      tlv.encode(0x02, Buffer.from([ModernBufferUploadCommand.START])),
    ])
    expect(decodeBufferUploadCommand(upload).sessionID).toBe(12345n)
    expect(decodeBufferUploadResponse(tlv.encode(0x01, Buffer.from([
      0xFF,
      0xFF,
      0xFF,
      0xFF,
      0xFF,
      0xFF,
      0x7F,
    ])))).toBe(0x7FFFFFFFFFFFFFn)
    expect(decodeBufferUploadResponse(tlv.encode(0x01, Buffer.from([0x07])))).toBe(7n)
  })

  it('should read the largest value at the full width', () => {
    expect(decodeBufferUploadResponse(tlv.encode(0x01, Buffer.alloc(8, 0xFF)))).toBe(0xFFFFFFFFFFFFFFFFn)
  })

  it('should refuse an empty or over-long field', () => {
    expect(() => decodeBufferUploadResponse(tlv.encode(0x01, Buffer.alloc(0)))).toThrow(RangeError)
    expect(() => decodeBufferUploadResponse(tlv.encode(0x01, Buffer.alloc(9, 1)))).toThrow(RangeError)
  })
})

describe('buffer Event Command (§4.11)', () => {
  it('should round-trip a Query with a limit', () => {
    const value = { command: BufferEventCommandType.QUERY, sequenceNumber: 7n, limit: 10n }
    expect(decodeBufferEventCommand(encodeBufferEventCommand(value))).toEqual(value)
  })

  it('should round-trip an Acknowledge without a limit', () => {
    const decoded = decodeBufferEventCommand(encodeBufferEventCommand({
      command: BufferEventCommandType.ACKNOWLEDGE,
      sequenceNumber: 12n,
    }))
    expect(decoded.command).toBe(BufferEventCommandType.ACKNOWLEDGE)
    expect(decoded.limit).toBeUndefined()
  })

  it('should have exactly the four documented event types', () => {
    expect(CameraBufferEventType.CMAF_SESSION_START).toBe(1)
    expect(CameraBufferEventType.CMAF_SESSION_STOP).toBe(2)
    expect(CameraBufferEventType.MOTION).toBe(3)
    expect(CameraBufferEventType.CMAF_ERROR).toBe(4)
  })

  it('should round-trip each of the four event payloads', () => {
    const events = [
      {
        sequenceNumber: 1n,
        type: CameraBufferEventType.CMAF_SESSION_START,
        cmafSessionStart: { cmafSessionID: 500n },
      },
      {
        sequenceNumber: 2n,
        type: CameraBufferEventType.MOTION,
        motion: { active: true },
      },
      {
        sequenceNumber: 3n,
        type: CameraBufferEventType.CMAF_SESSION_STOP,
        cmafSessionStop: { cmafSessionID: 500n },
      },
      {
        sequenceNumber: 4n,
        type: CameraBufferEventType.CMAF_ERROR,
        cmafError: { cmafSessionID: 500n, error: ModernCMAFError.HTTP_CAMERA_ZONE_DOES_NOT_EXIST },
      },
    ]
    expect(decodeBufferEventResponse(encodeBufferEventResponse(events))).toEqual(events)
  })

  it('should round-trip an empty event response', () => {
    expect(decodeBufferEventResponse(encodeBufferEventResponse([]))).toEqual([])
  })

  it('should carry the documented CMAF error codes', () => {
    expect(ModernCMAFError.NONE).toBe(0)
    expect(ModernCMAFError.MAX_SESSION_TIME_EXCEEDED).toBe(8)
    expect(ModernCMAFError.HTTP_CAMERA_ZONE_DOES_NOT_EXIST).toBe(26)
  })
})

describe('camera Recording Publishing Point (§4.13)', () => {
  it('should round-trip a url with multiple CA certificates', () => {
    const value = {
      url: 'https://ingest.example.com/cmaf/publish/',
      serverCACertificates: [
        Buffer.alloc(64, 1),
        Buffer.alloc(48, 2),
      ],
    }
    expect(decodePublishingPoint(encodePublishingPoint(value))).toEqual(value)
  })

  it('should round-trip a certificate longer than a single tlv entry', () => {
    const value = {
      url: 'https://ingest.example.com/cmaf/publish/',
      serverCACertificates: [
        Buffer.alloc(700, 9),
      ],
    }
    expect(decodePublishingPoint(encodePublishingPoint(value))).toEqual(value)
  })
})

describe('camera Zones (§4.14)', () => {
  const zones = [
    {
      method: ModernZoneApplicationMethod.NORMAL,
      polygons: [
        {
          identifier: '6c1f9a3e-2d84-4b17-a0c9-5e7d3f8b1a26',
          vertices: [
            { x: 0, y: 0 },
            { x: 1920, y: 0 },
            { x: 1920, y: 1080 },
            { x: 0, y: 1080 },
          ],
        },
      ],
    },
  ]

  it('should round-trip version 2 zone data', () => {
    const decoded = decodeCameraZones(encodeCameraZones({ version: 2, zones }))
    expect(decoded.version).toBe(CAMERA_ZONES_DATA_VERSION)
    expect(decoded.zones).toEqual(zones)
  })

  it('should round-trip multiple polygons in one zone', () => {
    const multi = [
      {
        method: ModernZoneApplicationMethod.INVERTED,
        polygons: [
          zones[0].polygons[0],
          {
            identifier: 'b2d40f11-77ac-4e58-9c31-1de6a0b47f92',
            vertices: [
              { x: 10, y: 20 },
              { x: 30, y: 40 },
              { x: 50, y: 20 },
            ],
          },
        ],
      },
    ]
    expect(decodeCameraZones(encodeCameraZones({ version: 2, zones: multi })).zones).toEqual(multi)
  })

  it('should reject unsupported versions rather than preserving opaque geometry', () => {
    expect(() => decodeCameraZones(tlv.encode(1, 99, 2, Buffer.alloc(0)))).toThrow(/version|enumeration/)
    expect(() => cameraZonesFromZoneData(3, Buffer.alloc(0))).toThrow(/version/)
    expect(cameraZonesFromZoneData(2, Buffer.alloc(0))).toEqual({ version: 2, zones: [] })
  })
})

describe('rTP Streaming Control (§4.16)', () => {
  it('should round-trip a Start command with tiers and SSRCs', () => {
    const value = {
      sessionID: SESSION_UUID,
      command: RTPStreamingCommand.START as const,
      videoTier: 2,
      videoSSRC: 0x11223344,
      audioTier: 1,
      audioSSRC: 0x55667788,
    }
    expect(decodeRTPStreamingControl(encodeRTPStreamingControl(value))).toEqual(value)
  })

  it('should decode a Start command as a controller actually sends it', () => {
    const fromController = Buffer.from('ARBsBmZ/iipF/7Y1+7Ggr7LuAgECAwEBBAQBpPp7BQEBBgTwMAfQ', 'base64')

    expect(decodeRTPStreamingControl(fromController)).toEqual({
      sessionID: '6c06667f-8a2a-45ff-b635-fbb1a0afb2ee',
      command: RTPStreamingCommand.START as const,
      videoTier: 1,
      videoSSRC: 0x7BFAA401,
      audioTier: 1,
      audioSSRC: 0xD00730F0,
    })
  })

  it('should encode an End command without tier or SSRC fields', () => {
    const decoded = decodeRTPStreamingControl(encodeRTPStreamingControl({
      sessionID: SESSION_UUID,
      command: RTPStreamingCommand.END,
    }))
    expect(decoded.command).toBe(RTPStreamingCommand.END)
    expect(decoded.videoTier).toBeUndefined()
    expect(decoded.videoSSRC).toBeUndefined()
    expect(decoded.audioTier).toBeUndefined()
    expect(decoded.audioSSRC).toBeUndefined()
  })

  it('should round-trip the status response', () => {
    const encoded = encodeRTPStreamingControlResponse(SESSION_UUID, RTPStreamingStatus.NO_SUCH_STREAM)
    expect(decodeRTPStreamingControlResponse(encoded)).toEqual({
      sessionID: SESSION_UUID,
      status: RTPStreamingStatus.NO_SUCH_STREAM,
    })
  })

  it('should carry the documented command and status values', () => {
    expect(RTPStreamingCommand.END).toBe(1)
    expect(RTPStreamingCommand.START).toBe(2)
    expect(RTPStreamingStatus.SUCCESS).toBe(0)
    expect(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER).toBe(1)
    expect(RTPStreamingStatus.NO_SUCH_STREAM).toBe(2)
    expect(RTPStreamingStatus.BUSY).toBe(3)
    expect(RTPStreamingStatus.ERROR).toBe(4)
  })
})

describe('webRTC Solicit Offer (§4.17)', () => {
  it('should accept an empty solicitation as the default offer preference', () => {
    expect(decodeSolicitOffer(Buffer.alloc(0))).toEqual({ sframeEnabled: false })
  })

  it('should round-trip the offer options', () => {
    expect(decodeSolicitOffer(encodeSolicitOffer({ sframeEnabled: true }))).toEqual({ sframeEnabled: true })
    expect(decodeSolicitOffer(encodeSolicitOffer({ sframeEnabled: false }))).toEqual({ sframeEnabled: false })
  })

  it('should round-trip a success response with candidates and an SFrame configuration', () => {
    const response = {
      sessionID: SESSION_UUID,
      sdpOffer: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n',
      additionalCandidates: [
        { candidate: 'candidate:1 1 udp 2130706431 192.0.2.10 50000 typ host', sdpMid: '0', sdpMLineIndex: 0 },
        { candidate: 'candidate:2 1 udp 2130706431 192.0.2.10 50002 typ host' },
      ],
      status: WebRTCSolicitOfferStatus.SUCCESS,
      sframeConfiguration: {
        key: Buffer.alloc(16, 3),
        kid: 77n,
      },
    }
    expect(decodeSolicitOfferResponse(encodeSolicitOfferResponse(response))).toEqual(response)
  })

  it('should round-trip an SDP offer longer than a single tlv entry', () => {
    const sdpOffer = 'a='.padEnd(900, 'x')
    const decoded = decodeSolicitOfferResponse(encodeSolicitOfferResponse({
      sessionID: SESSION_UUID,
      sdpOffer,
      status: WebRTCSolicitOfferStatus.SUCCESS,
    }))
    expect(decoded.sdpOffer).toBe(sdpOffer)
  })

  it('should encode a privacy mode response with the status alone', () => {
    const decoded = decodeSolicitOfferResponse(encodeSolicitOfferResponse({ status: WebRTCSolicitOfferStatus.PRIVACY_MODE_ACTIVE }))
    expect(decoded.status).toBe(WebRTCSolicitOfferStatus.PRIVACY_MODE_ACTIVE)
    expect(decoded.sessionID).toBeUndefined()
    expect(decoded.sdpOffer).toBeUndefined()
  })
})

describe('webRTC Provide Answer, Streaming Control and Update Session (§4.18, §4.19, §4.22)', () => {
  it('should round-trip an answer with candidates', () => {
    const value = {
      sessionID: SESSION_UUID,
      sdpAnswer: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\n',
      additionalCandidates: [
        { candidate: 'candidate:1 1 udp 2130706431 198.51.100.2 40000 typ host', sdpMid: '0', sdpMLineIndex: 0 },
      ],
    }
    expect(decodeProvideAnswer(encodeProvideAnswer(value))).toEqual(value)
  })

  it('should round-trip the shared session status response', () => {
    const encoded = encodeWebRTCSessionStatusResponse(SESSION_UUID, WebRTCStreamingStatus.BUSY)
    expect(decodeWebRTCSessionStatusResponse(encoded)).toEqual({ sessionID: SESSION_UUID, status: WebRTCStreamingStatus.BUSY })
  })

  it('should round-trip an End command', () => {
    const value = { sessionID: SESSION_UUID, command: WebRTCStreamingControlCommand.END }
    expect(decodeWebRTCStreamingControl(encodeWebRTCStreamingControl(value))).toEqual(value)
  })

  it('should round-trip an update with keys to add and KIDs to remove', () => {
    const value = {
      sessionID: SESSION_UUID,
      receiveKeysToAdd: [
        {
          key: Buffer.alloc(16, 1),
          kid: 1n,
        },
        {
          key: Buffer.alloc(16, 2),
          kid: 2n,
        },
      ],
      receiveKIDsToRemove: [7n, 8n],
    }
    expect(decodeUpdateSession(encodeUpdateSession(value))).toEqual(value)
  })

  it('should round-trip an update with empty lists', () => {
    const value = { sessionID: SESSION_UUID, receiveKeysToAdd: [], receiveKIDsToRemove: [] }
    expect(decodeUpdateSession(encodeUpdateSession(value))).toEqual(value)
  })

  it('should carry the documented streaming status values', () => {
    expect(WebRTCStreamingStatus.SUCCESS).toBe(0)
    expect(WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER).toBe(1)
    expect(WebRTCStreamingStatus.BUSY).toBe(2)
    expect(WebRTCStreamingStatus.ERROR).toBe(3)
  })
})

describe('webRTC Reoffer (§4.21)', () => {
  it('should round-trip the reoffer write', () => {
    const value = {
      sessionID: SESSION_UUID,
      sdpOffer: 'v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\ns=-\r\n',
      options: { sframeEnabled: true },
    }
    expect(decodeReoffer(encodeReoffer(value))).toEqual(value)
  })

  it('should round-trip the reoffer response with a rotated SFrame configuration', () => {
    const response = {
      sessionID: SESSION_UUID,
      sdpAnswer: 'v=0\r\no=- 3 3 IN IP4 127.0.0.1\r\ns=-\r\n',
      status: WebRTCStreamingStatus.SUCCESS,
      sframeConfiguration: {
        key: Buffer.alloc(16, 5),
        kid: 99n,
      },
    }
    expect(decodeReofferResponse(encodeReofferResponse(response))).toEqual(response)
  })
})

describe('camera Client Certificate Management (§4.25 - §4.27)', () => {
  it('should round-trip the CSR nonce and response', () => {
    const nonce = Buffer.alloc(32, 4)
    expect(decodeClientCSRRequest(encodeClientCSRRequest(nonce))).toEqual(nonce)

    const response = {
      csr: Buffer.alloc(300, 6),
      nonceSignature: Buffer.alloc(128, 7),
    }
    expect(decodeClientCSRResponse(encodeClientCSRResponse(response))).toEqual(response)
  })

  it('should round-trip the client certificate and its CA', () => {
    const value = {
      clientCertificate: Buffer.alloc(512, 8),
      ca: Buffer.alloc(256, 9),
    }
    expect(decodeClientCertificate(encodeClientCertificate(value))).toEqual(value)
  })

  it('should round-trip the certificate status', () => {
    expect(decodeClientCertificateStatus(encodeClientCertificateStatus(true))).toBe(true)
    expect(decodeClientCertificateStatus(encodeClientCertificateStatus(false))).toBe(false)
  })
})

describe('decoder robustness', () => {
  it('should reject a missing required field rather than default it', () => {
    // a Supported Video Stream Tiers value carrying only its codec
    const truncated = tlv.encode(0x01, Buffer.from([ModernVideoCodecType.H264]))
    expect(() => decodeSupportedVideoStreamTiers(truncated)).toThrow(/payload type/)
  })

  it('should reject an RTP Streaming Control write without a session identifier', () => {
    const truncated = tlv.encode(0x02, Buffer.from([RTPStreamingCommand.START]))
    expect(() => decodeRTPStreamingControl(truncated)).toThrow(/session identifier/)
  })
})

describe('strict modern request shapes', () => {
  const completeStart = Buffer.from('ARBsBmZ/iipF/7Y1+7Ggr7LuAgECAwEBBAQBpPp7BQEBBgTwMAfQ', 'base64')

  it.each([3, 4, 5, 6])('should require Start field %i', (missingType) => {
    const fields = tlv.decodeWithLists(completeStart)
    const buffer = Buffer.concat(Object.entries(fields).filter(([type]) => Number(type) !== missingType)
      .map(([type, value]) => tlv.encode(Number(type), value as Buffer)))
    expect(() => decodeRTPStreamingControl(buffer)).toThrow()
  })

  it.each([0, 3, 5, 8])('should reject a uint32 field with %i bytes', (length) => {
    const fields = tlv.decodeWithLists(completeStart)
    fields[3] = Buffer.alloc(length)
    const buffer = Buffer.concat(Object.entries(fields).map(([type, value]) => tlv.encode(Number(type), value as Buffer)))
    expect(() => decodeRTPStreamingControl(buffer)).toThrow(/uint32/)
  })

  it.each([1, 2, 4])('should accept compact uint32 fields with %i bytes', (length) => {
    const fields = tlv.decodeWithLists(completeStart)
    fields[3] = Buffer.alloc(length, 0)
    const buffer = Buffer.concat(Object.entries(fields).map(([type, value]) => tlv.encode(Number(type), value as Buffer)))
    expect(decodeRTPStreamingControl(buffer).videoTier).toBe(0)
  })

  it('should reject reserved commands, wrong UUID widths and repeated scalar fields', () => {
    expect(() => decodeRTPStreamingControl(tlv.encode(1, Buffer.alloc(16), 2, 3))).toThrow(/enumeration/)
    expect(() => decodeRTPStreamingControl(tlv.encode(1, Buffer.alloc(17), 2, 1))).toThrow(/UUID/)
    expect(() => decodeRTPStreamingControl(tlv.encode(1, [
      Buffer.alloc(16),
      Buffer.alloc(16),
    ], 2, 1))).toThrow()
    expect(() => decodeWebRTCStreamingControl(tlv.encode(1, Buffer.alloc(16), 2, 2))).toThrow(/enumeration/)
    expect(() => decodeBufferActivityCommand(tlv.encode(1, Buffer.alloc(8), 2, Buffer.alloc(8), 3, 0))).toThrow(/enumeration/)
    expect(() => decodeBufferUploadCommand(tlv.encode(1, Buffer.alloc(8), 2, 4))).toThrow(/enumeration/)
    expect(() => decodeBufferEventCommand(tlv.encode(1, 0, 2, Buffer.alloc(8)))).toThrow(/enumeration/)
  })

  it('should keep uint64 maximum values lossless and refuse number inputs', () => {
    const max = 0xFFFFFFFFFFFFFFFFn
    expect(decodeCameraKeyID(encodeCameraKeyID(max))).toBe(max)
    expect(() => encodeCameraKeyID(max + 1n)).toThrow()
    expect(() => encodeCameraKeyID(-1n)).toThrow()
    expect(() => encodeCameraKeyID(1 as unknown as bigint)).toThrow(/bigint/)
  })

  it('should reject truncated nested lists', () => {
    expect(() => decodeCameraCapabilities(Buffer.from([1, 1, 1, 2, 10, 1]))).toThrow()
    expect(() => decodeUpdateSession(tlv.encode(1, Buffer.alloc(16), 2, Buffer.from([1, 5, 0])))).toThrow()
  })

  it('should require CSR nonce width and bounded result signatures', () => {
    expect(() => decodeClientCSRRequest(tlv.encode(1, Buffer.alloc(31)))).toThrow(/32/)
    expect(() => encodeClientCSRResponse({
      csr: Buffer.from('csr'),
      nonceSignature: Buffer.alloc(129),
    })).toThrow()
    expect(() => encodeClientCSRResponse({
      csr: Buffer.alloc(0),
      nonceSignature: Buffer.alloc(32),
    })).toThrow()
  })

  it('should require well-formed nonempty WebRTC options and actual boolean/key/certificate fields', () => {
    expect(() => decodeSolicitOffer(tlv.encode(2, 0))).toThrow(/options/)
    expect(() => decodeSolicitOffer(tlv.encode(1, Buffer.alloc(0)))).toThrow(/sframe/)
    expect(() => decodeSolicitOffer(tlv.encode(1, tlv.encode(1, 2)))).toThrow(/enumeration/)
    expect(() => decodeSolicitOffer(tlv.encode(1, tlv.encode(1, Buffer.alloc(2))))).toThrow(/width/)
    expect(() => encodeClientCertificateStatus(1 as unknown as boolean)).toThrow(/boolean/)
    expect(() => decodeClientCertificate(tlv.encode(1, Buffer.alloc(0), 2, Buffer.from('ca')))).toThrow(/certificate/)
    expect(() => decodeCameraKey(tlv.encode(1, Buffer.alloc(0), 2, Buffer.alloc(8)))).toThrow(/key/)
    expect(() => decodeSupportedAudioStreamTiers(tlv.encode(1, 3, 2, 110))).toThrow(/tiers/)
  })

  it('should keep candidate absence distinct from index zero', () => {
    const answer = decodeProvideAnswer(encodeProvideAnswer({
      sessionID: SESSION_UUID,
      sdpAnswer: 'answer',
      additionalCandidates: [
        { candidate: 'unassociated' },
        { candidate: 'zero', sdpMLineIndex: 0 },
      ],
    }))
    expect(answer.additionalCandidates[0].sdpMid).toBeUndefined()
    expect(answer.additionalCandidates[0].sdpMLineIndex).toBeUndefined()
    expect(answer.additionalCandidates[1].sdpMLineIndex).toBe(0)
  })

  it('should encode public physical audio units and preserve transport-specific declarations', () => {
    const advertisement = modernAdvertisement()
    advertisement.audio.tiers[0].sample_rate = 24
    advertisement.audio.tiers[0].bit_depth = 24
    const encoded = encodeModernStreamAdvertisement(advertisement)
    const audio = decodeSupportedAudioStreamTiers(encoded.audio).tiers[0]
    expect(audio.sampleRate).toBe(AudioTierSampleRate.KHZ_24)
    expect(audio.bitDepth).toBe(AudioTierBitDepth.BIT_24)
    expect(audio.targetAverageBitrate).toBe(advertisement.audio.tiers[0].targetAverageBitrateBps)
    expect(decodeSupportedVideoStreamTiers(encoded.video).tiers[0].targetAverageBitrate)
      .toBe(advertisement.video.tiers[0].targetAverageBitrateKbps)
    const sensor = modernSensor()
    const capabilities = decodeCameraCapabilities(encodeModernCameraCapabilities(7, sensor))
    expect(capabilities.version).toBe(7)
    expect(capabilities.sensors).toHaveLength(1)
    expect(capabilities.sensors[0].videoStreamCapabilities[0].identifier).toBe(sensor.videoStreamCapabilities[0].identifier)
    expect(capabilities.sensors[0].videoStreamCapabilities[0].peakBitRate).toBe(sensor.videoStreamCapabilities[0].peakBitrateKbps)
  })
})

describe('modern zone grammar and geometry', () => {
  const polygon = (vertices: Array<{ x: number, y: number }>) => ({ identifier: SENSOR_UUID, vertices })
  const configuration = (vertices: Array<{ x: number, y: number }>) => ({
    version: 2 as const,
    zones: [
      {
        method: ModernZoneApplicationMethod.NORMAL,
        polygons: [
          polygon(vertices),
        ],
      },
    ],
  })

  it('should distinguish structured empty data and polygons from missing configuration fields', () => {
    expect(decodeCameraZones(tlv.encode(1, 2, 2, Buffer.alloc(0)))).toEqual({ version: 2, zones: [] })
    const empty = {
      version: 2 as const,
      zones: [
        { method: ModernZoneApplicationMethod.NORMAL, polygons: [] },
      ],
    }
    expect(decodeCameraZones(encodeCameraZones(empty))).toEqual(empty)
    expect(() => decodeCameraZones(Buffer.alloc(0))).toThrow()
    expect(() => decodeCameraZones(tlv.encode(1, 2))).toThrow(/zone data/)
    expect(() => decodeCameraZones(tlv.encode(1, 2, 2, tlv.encode(1, 1)))).toThrow(/polygons/)
  })

  it('should accept concavity, either winding and preserved closing vertices on frame edges', () => {
    const vertices = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 50, y: 50 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
      { x: 0, y: 0 },
    ]
    const value = configuration(vertices)
    expect(() => validateCameraZones(value, { width: 100, height: 100 })).not.toThrow()
    expect(decodeCameraZones(encodeCameraZones(value))).toEqual(value)
    expect(() => validateCameraZones(configuration([...vertices].reverse()), { width: 100, height: 100 })).not.toThrow()
  })

  it.each([
    [
      { x: 0, y: 0 },
      { x: 50, y: 50 },
    ],
    [
      { x: 0, y: 0 },
      { x: 100, y: 100 },
      { x: 100, y: 0 },
      { x: 0, y: 100 },
    ],
    [
      { x: 0, y: 0 },
      { x: 50, y: 0 },
      { x: 25, y: 0 },
      { x: 100, y: 100 },
    ],
  ].map(vertices => [vertices]))('should reject insufficient or self-intersecting vertices %#', (vertices) => {
    expect(() => validateCameraZones(configuration(vertices))).toThrow()
  })

  it('should validate the declared plane and reject incomplete coordinate pairs', () => {
    const value = configuration([
      { x: 0, y: 0 },
      { x: 101, y: 0 },
      { x: 0, y: 100 },
    ])
    expect(() => validateCameraZones(value, { width: 100, height: 100 })).toThrow(/plane/)
    const badPolygon = tlv.encode(1, Buffer.alloc(16), 3, Buffer.alloc(11))
    expect(() => decodeCameraZones(tlv.encode(1, 2, 2, tlv.encode(1, 1, 3, badPolygon)))).toThrow(/coordinate pair/)
  })
})

describe('values written by hand from the guide\'s field tables', () => {
  it('should match the audio codec, tier widths and enum values on page 16', () => {
    const fixture = Buffer.from('01010302016e03180104040302010204c05d0000030104040102050114060101', 'hex')
    const value = {
      codec: ModernAudioCodecType.OPUS,
      payloadType: 110,
      tiers: [
        {
          identifier: 0x01020304,
          targetAverageBitrate: 24000,
          sampleRate: AudioTierSampleRate.KHZ_48,
          bitDepth: AudioTierBitDepth.BIT_16,
          packetTime: 20,
          numberOfChannels: 1,
        },
      ],
    }
    expect(decodeSupportedAudioStreamTiers(fixture)).toEqual(value)
    expect(encodeSupportedAudioStreamTiers(value)).toEqual(fixture)
  })

  it('should keep Upload and Activity field numbers, raw timestamps and units from pages 20–21', () => {
    const upload = Buffer.from('010801000000000000000201030308ffffffffffffffff04080200000000000000050102', 'hex')
    expect(decodeBufferUploadCommand(upload)).toEqual({
      sessionID: 1n,
      command: ModernBufferUploadCommand.STOP,
      start: 0xFFFFFFFFFFFFFFFFn,
      stop: 2n,
      stopAction: ModernBufferStopAction.FINALIZE,
    })
    const activity = Buffer.from('010800000000000000800208e803000000000000030101', 'hex')
    expect(decodeBufferActivityCommand(activity)).toEqual({
      start: 0x8000000000000000n, duration: 1000n, activity: ModernBufferActivity.SHOULD_RECORD,
    })
  })

  it('should use the page 25 zone field numbers and little-endian coordinate pairs', () => {
    const vertices = Buffer.from('000000006400000000006400', 'hex')
    const polygon = tlv.encode(1, Buffer.from(SENSOR_UUID.replace(/-/g, ''), 'hex'), 3, vertices)
    const fixture = tlv.encode(1, Buffer.from([2]), 2, tlv.encode(1, Buffer.from([1]), 3, polygon))
    const value = {
      version: 2 as const,
      zones: [
        {
          method: ModernZoneApplicationMethod.NORMAL,
          polygons: [
            {
              identifier: SENSOR_UUID,
              vertices: [
                { x: 0, y: 0 },
                { x: 100, y: 0 },
                { x: 0, y: 100 },
              ],
            },
          ],
        },
      ],
    }
    expect(decodeCameraZones(fixture)).toEqual(value)
    expect(encodeCameraZones(value)).toEqual(fixture)
  })

  it('should use publishing-point repeated certificate and CSR/status field numbers on pages 24,33–34', () => {
    const point = tlv.encode(1, 'https://recording.invalid/', 2, [
      tlv.encode(1, Buffer.from([0x30, 0])),
    ])
    expect(decodePublishingPoint(point)).toEqual({
      url: 'https://recording.invalid/',
      serverCACertificates: [
        Buffer.from([0x30, 0]),
      ],
    })
    expect(decodePublishingPoint(tlv.encode(1, 'https://recording.invalid/', 2, Buffer.alloc(0))))
      .toEqual({ url: 'https://recording.invalid/', serverCACertificates: [] })
    expect(() => decodePublishingPoint(tlv.encode(1, 'https://recording.invalid/'))).toThrow(/certificates/)
    expect(decodeClientCSRRequest(tlv.encode(1, Buffer.alloc(32, 0xAA)))).toEqual(Buffer.alloc(32, 0xAA))
    expect(encodeClientCertificateStatus(false)).toEqual(Buffer.from('010100', 'hex'))
    expect(encodeClientCertificateStatus(true)).toEqual(Buffer.from('010101', 'hex'))
  })
})
