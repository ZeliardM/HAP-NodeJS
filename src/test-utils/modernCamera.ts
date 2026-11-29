import type { ModernCameraControllerOptions, ModernImagingSensor, ModernStreamAdvertisement } from '../lib/camera/modern/ModernCameraOptions.js'

import { Buffer } from 'node:buffer'

import { vi } from 'vitest'

import {
  ModernAudioCodecType,
  ModernSensorIntent,
  ModernSensorType,
  ModernVideoCodecType,
  ModernVideoQuality,
} from '../lib/camera/modern/ModernCameraOptions.js'
import { SRTPCryptoSuites } from '../lib/camera/RTPStreamManagement.js'
import { generate } from '../lib/util/uuid.js'

export function modernAdvertisement(): ModernStreamAdvertisement {
  return {
    video: {
      codec: ModernVideoCodecType.H265,
      pt: 99,
      tiers: [
        {
          tierID: 1,
          quality: ModernVideoQuality.HIGH,
          width: 1920,
          height: 1080,
          fps: 30,
          targetAverageBitrateKbps: 2000,
        },
        {
          tierID: 2,
          quality: ModernVideoQuality.MEDIUM,
          width: 1280,
          height: 720,
          fps: 30,
          targetAverageBitrateKbps: 1000,
        },
        {
          tierID: 3,
          quality: ModernVideoQuality.LOW,
          width: 640,
          height: 360,
          fps: 15,
          targetAverageBitrateKbps: 300,
        },
      ],
    },
    audio: {
      codec: ModernAudioCodecType.OPUS,
      pt: 110,
      tiers: [
        {
          tierID: 1,
          targetAverageBitrateBps: 24000,
          sample_rate: 48,
          bit_depth: 16,
          packet_time: 20,
          channel: 1,
        },
      ],
    },
  }
}

export function modernSensor(): ModernImagingSensor {
  return {
    sensorUUID: generate('modern-source'),
    name: 'Camera',
    dimensions: { width: 1920, height: 1080 },
    sensorType: ModernSensorType.PRIMARY,
    sensorIntent: ModernSensorIntent.MAIN,
    videoStreamCapabilities: modernAdvertisement().video.tiers.map(tier => ({
      identifier: generate(`capture-${tier.tierID}`),
      quality: tier.quality,
      width: tier.width,
      height: tier.height,
      fps: tier.fps,
      averageBitrateKbps: tier.targetAverageBitrateKbps,
      peakBitrateKbps: tier.targetAverageBitrateKbps + 100,
    })),
    rtp: modernAdvertisement(),
    webrtc: modernAdvertisement(),
  }
}

export function modernCameraOptions(): ModernCameraControllerOptions {
  return {
    capabilities: { version: 1 },
    imagingSensor: modernSensor(),
    snapshots: {
      delegate: {
        handleSnapshotRequest: vi.fn((_request, callback) => callback(undefined, Buffer.from('jpeg'))),
      },
    },
    streaming: {
      rtp: {
        options: {
          cameraStreamCount: 5,
          supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        },
        delegate: {
          prepareStream: vi.fn(),
          handleStreamRequest: vi.fn(),
        },
      },
      webrtc: {
        options: { maxSessions: 6 },
        delegate: {
          handleOfferRequest: vi.fn(),
          handleAnswerRequest: vi.fn(),
          handleReofferRequest: vi.fn(),
          handleSessionUpdateRequest: vi.fn(),
          handleEndRequest: vi.fn(),
        },
      },
    },
    recording: {
      media: {
        delegate: {
          updateRecordingActive: vi.fn(),
          updateRecordingAudioActive: vi.fn(),
          handleRecordingStreamRequest: vi.fn(async function* () {
            yield {
              data: Buffer.from('init'),
              isLast: true,
            }
          }),
          closeRecordingStream: vi.fn(),
          acknowledgeStream: vi.fn(),
          openClip: vi.fn(async () => {
            throw new Error('no clip in this fixture')
          }),
          handleBufferActivity: vi.fn(),
        },
      },
      userAgent: () => ({
        firmwareVersion: '1.0',
        model: 'Camera',
        software: 'HAP-NodeJS-test-1.0',
        vendor: 'Synthetic',
      }),
      onFactoryReset: vi.fn(),
    },
  }
}
