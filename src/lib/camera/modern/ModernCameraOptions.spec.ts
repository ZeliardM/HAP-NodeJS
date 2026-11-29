import type { ModernCameraControllerOptions } from './ModernCameraOptions.js'

import { describe, expect, it, vi } from 'vitest'

import { modernCameraOptions } from '../../../test-utils/modernCamera.js'
import { SRTPCryptoSuites } from '../RTPStreamManagement.js'
import { ModernVideoCodecType, validateModernCameraOptions } from './ModernCameraOptions.js'

const invalidDeclarations: Array<[string, (options: ModernCameraControllerOptions) => void]> = [
  [
    'missing RTP binding',
    options => Object.assign(options.streaming, { rtp: undefined }),
  ],
  [
    'missing WebRTC binding',
    options => Object.assign(options.streaming, { webrtc: undefined }),
  ],
  [
    'missing RTP advertisement',
    options => Object.assign(options.imagingSensor, { rtp: undefined }),
  ],
  [
    'missing WebRTC advertisement',
    options => Object.assign(options.imagingSensor, { webrtc: undefined }),
  ],
  [
    'missing snapshot delegate',
    options => Object.assign(options, { snapshots: undefined }),
  ],
  [
    'missing recording media delegate',
    options => Object.assign(options.recording, { media: undefined }),
  ],
  [
    'recording media delegate without openClip',
    options => Object.assign(options.recording.media.delegate, { openClip: undefined }),
  ],
  [
    'userAgent that is not a function',
    options => Object.assign(options.recording, { userAgent: 'HKSV/3.0' }),
  ],
  [
    'WebRTC delegate without handleSessionUpdateRequest',
    options => Object.assign(options.streaming.webrtc.delegate, { handleSessionUpdateRequest: undefined }),
  ],
  [
    'missing WebRTC maxSessions',
    options => Object.assign(options.streaming.webrtc.options, { maxSessions: undefined }),
  ],
  [
    'null RTP cameraStreamCount',
    options => Object.assign(options.streaming.rtp.options, { cameraStreamCount: null }),
  ],
  [
    'operatingMode option that is not a boolean',
    options => Object.assign(options, {
      operatingMode: { exposeNightVision: 1 },
    }),
  ],
  [
    'audio that is not an object',
    options => Object.assign(options, { audio: false }),
  ],
  [
    'zero RTP cameraStreamCount',
    options => options.streaming.rtp.options.cameraStreamCount = 0,
  ],
  [
    'fractional RTP cameraStreamCount',
    options => options.streaming.rtp.options.cameraStreamCount = 1.5,
  ],
  [
    'WebRTC maxSessions out of range',
    options => options.streaming.webrtc.options.maxSessions = 256,
  ],
  [
    'unsupported crypto suite',
    options => Object.assign(options.streaming.rtp.options, {
      supportedCryptoSuites: [SRTPCryptoSuites.NONE],
    }),
  ],
  [
    'missing capabilities version',
    options => Object.assign(options.capabilities, { version: undefined }),
  ],
  [
    'capabilities version out of range',
    options => options.capabilities.version = 256,
  ],
  [
    'invalid source UUID',
    options => options.imagingSensor.sensorUUID = 'invalid',
  ],
  [
    'invalid capability UUID',
    options => options.imagingSensor.videoStreamCapabilities[0].identifier = 'invalid',
  ],
  [
    'duplicate capability UUID',
    options => options.imagingSensor.videoStreamCapabilities[1].identifier
      = options.imagingSensor.videoStreamCapabilities[0].identifier.toUpperCase(),
  ],
  [
    'duplicate video tier ID',
    options => options.imagingSensor.rtp.video.tiers[1].tierID = options.imagingSensor.rtp.video.tiers[0].tierID,
  ],
  [
    'video tier value out of uint32 range',
    options => options.imagingSensor.rtp.video.tiers[0].tierID = 0x100000000,
  ],
  [
    'invalid source dimensions',
    options => options.imagingSensor.dimensions.width = 0,
  ],
  [
    'dimensions out of uint16 range',
    options => options.imagingSensor.dimensions.height = 65536,
  ],
  [
    'empty video advertisement',
    options => options.imagingSensor.webrtc.video.tiers = [],
  ],
  [
    'missing audio advertisement',
    options => Object.assign(options.imagingSensor.webrtc, { audio: undefined }),
  ],
  [
    'more than one audio tier',
    options => Object.assign(options.imagingSensor.rtp.audio,
      {
        tiers: [options.imagingSensor.rtp.audio.tiers[0], options.imagingSensor.rtp.audio.tiers[0]],
      }),
  ],
  [
    'sample rate given as its TLV enum value',
    options => Object.assign(options.imagingSensor.rtp.audio.tiers[0], { sample_rate: 4 }),
  ],
  [
    'bit depth given as its TLV enum value',
    options => Object.assign(options.imagingSensor.rtp.audio.tiers[0], { bit_depth: 2 }),
  ],
  [
    'reserved codec',
    options => Object.assign(options.imagingSensor.rtp.video, { codec: 0 }),
  ],
  [
    'reserved sensor type',
    options => Object.assign(options.imagingSensor, { sensorType: 2 }),
  ],
  [
    'onFactoryReset that is not a function',
    options => Object.assign(options.recording, { onFactoryReset: true }),
  ],
  [
    'motion option without a Motion Sensor',
    options => options.motion = { exposeMotionEnabled: true },
  ],
  [
    'zones delegate without its methods',
    options => Object.assign(options, {
      zones: { delegate: {} },
    }),
  ],
]

describe('validateModernCameraOptions', () => {
  it('should accept a complete declaration and leave it unchanged', () => {
    const options = modernCameraOptions()
    options.imagingSensor.webrtc.video.pt = 101
    options.imagingSensor.webrtc.video.tiers[0].tierID = 9
    const before = JSON.stringify(options)
    expect(() => validateModernCameraOptions(options)).not.toThrow()
    expect(JSON.stringify(options)).toBe(before)
  })

  it.each(invalidDeclarations)('should reject %s', (_name, mutate) => {
    const options = modernCameraOptions()
    mutate(options)
    expect(() => validateModernCameraOptions(options)).toThrow()
  })

  it('should warn about support below Apple\'s recommended profile and leave it unchanged', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const options = modernCameraOptions()
      options.streaming.rtp.options.cameraStreamCount = undefined
      options.streaming.webrtc.options.maxSessions = 1
      for (const advertisement of [options.imagingSensor.rtp, options.imagingSensor.webrtc]) {
        advertisement.video.codec = ModernVideoCodecType.H264
        advertisement.video.tiers = advertisement.video.tiers.slice(0, 1)
        advertisement.audio.tiers[0].sample_rate = 24
      }
      const before = JSON.stringify(options)
      expect(() => validateModernCameraOptions(options)).not.toThrow()
      expect(warn).toHaveBeenCalledTimes(5)
      expect(JSON.stringify(options)).toBe(before)
      expect(options.streaming.rtp.options.cameraStreamCount).toBeUndefined()
      expect(options.streaming.webrtc.options.maxSessions).toBe(1)
    } finally {
      warn.mockRestore()
    }
  })
})
