import type { ModernCameraControllerOptions } from '../camera/modern/ModernCameraOptions.js'
import type { CameraControllerOptions, CameraControllerState, SnapshotRequestCallback } from './CameraController.js'

import { Buffer } from 'node:buffer'

import { describe, expect, it, vi } from 'vitest'

import { modernCameraOptions } from '../../test-utils/modernCamera.js'
import { Accessory } from '../Accessory.js'
import { AudioRecordingCodecType, AudioRecordingSamplerate, H264Level, H264Profile, MediaContainerType, SRTPCryptoSuites, VideoCodecType } from '../camera/index.js'
import { ModernBufferEventType, ModernZoneApplicationMethod } from '../camera/modern/ModernCameraOptions.js'
import { encodeCameraZones, encodePublishingPoint } from '../camera/modern/ModernCameraTLV.js'
import { destinationOf } from '../camera/modern/ModernRecordingIdentity.js'
import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { HAPStatus } from '../HAPServer.js'
import { ControllerStorage } from '../model/ControllerStorage.js'
import { HAPStorage } from '../model/HAPStorage.js'
import { Service } from '../Service.js'
import { generate } from '../util/uuid.js'
import { CameraController, ResourceRequestReason } from './CameraController.js'
import { DoorbellController } from './DoorbellController.js'
import { ModernCameraController } from './ModernCameraController.js'
import { ModernDoorbellController } from './ModernDoorbellController.js'

function nativeOptions(recording = true): CameraControllerOptions {
  return {
    cameraStreamCount: 2,
    delegate: {
      handleSnapshotRequest: vi.fn(),
      prepareStream: vi.fn(),
      handleStreamRequest: vi.fn(),
    },
    streamingOptions: {
      supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
      video: {
        codec: {
          profiles: [H264Profile.MAIN],
          levels: [H264Level.LEVEL4_0],
        },
        resolutions: [
          [1920, 1080, 30],
        ],
      },
    },
    sensors: { motion: true, occupancy: true },
    ...(recording
      ? {
          recording: {
            options: {
              prebufferLength: 4000,
              mediaContainerConfiguration: { type: MediaContainerType.FRAGMENTED_MP4, fragmentLength: 4000 },
              video: {
                type: VideoCodecType.H264,
                parameters: {
                  profiles: [H264Profile.MAIN],
                  levels: [H264Level.LEVEL4_0],
                },
                resolutions: [
                  [1920, 1080, 30],
                ],
              },
              audio: {
                codecs: [
                  { type: AudioRecordingCodecType.AAC_LC, samplerate: AudioRecordingSamplerate.KHZ_48 },
                ],
              },
            },
            delegate: {
              updateRecordingActive: vi.fn(),
              updateRecordingConfiguration: vi.fn(),
              handleRecordingStreamRequest: vi.fn(async function* () {
                yield {
                  data: Buffer.from('init'),
                  isLast: true,
                }
              }),
              closeRecordingStream: vi.fn(),
            },
          },
        }
      : {}),
  }
}

function zonesWire() {
  return encodeCameraZones({
    version: 2,
    zones: [
      {
        method: ModernZoneApplicationMethod.NORMAL,
        polygons: [
          {
            identifier: generate('polygon'),
            vertices: [
              { x: 0, y: 0 },
              { x: 1920, y: 0 },
              { x: 1920, y: 1080 },
            ],
          },
        ],
      },
    ],
  }).toString('base64')
}

function setup(options = modernCameraOptions()): { accessory: Accessory, controller: ModernCameraController } {
  const accessory = new Accessory('Camera', generate('modern-test'))
  const controller = new ModernCameraController(options)
  accessory.configureController(controller)
  return { accessory, controller }
}
function roundtrip(accessory: Accessory): Accessory {
  return Accessory.deserialize(JSON.parse(JSON.stringify(Accessory.serialize(accessory))))
}
function savedMap(accessory: Accessory): Record<string, Service> {
  // @ts-expect-error: the service map Accessory passes in
  return accessory.controllers.camera.serviceMap
}

function zonesOptions(): ModernCameraControllerOptions {
  const options = modernCameraOptions()
  options.zones = {
    delegate: {
      updateZonesConfiguration: vi.fn(),
      updateZonesActive: vi.fn(),
    },
  }
  return options
}

describe('modernCameraController', () => {
  it('should publish every modern camera service, linked as Apple\'s guide describes', () => {
    const options = zonesOptions()
    options.sensors = { motion: true, occupancy: true }
    options.audio = { twoWayAudio: true }
    const { accessory, controller } = setup(options)
    const map = savedMap(accessory)
    expect(Object.keys(map).sort()).toEqual([
      'cameraCapabilities',
      'cameraGlobalOperatingMode',
      'rtpStream',
      'webrtcStream',
      'cameraMotionZones',
      'cameraEventRecordingManagement',
      'bufferManagement',
      'keyManagement',
      'clientCertificateManagement',
      'dataStreamTransportManagement',
      'microphone',
      'speaker',
      'motionService',
      'occupancyService',
    ].sort())
    expect(map.rtpStream.linkedServices).toEqual([map.webrtcStream])
    expect(map.webrtcStream.linkedServices).toEqual([])
    expect(map.cameraEventRecordingManagement.linkedServices).toEqual(expect.arrayContaining([
      map.dataStreamTransportManagement, controller.motionService, controller.occupancyService,
    ]))
    expect(map.cameraEventRecordingManagement.testCharacteristic(Characteristic.SelectedCameraRecordingConfiguration)).toBe(false)
    expect(map.cameraEventRecordingManagement.testCharacteristic(Characteristic.SupportedCameraRecordingConfiguration)).toBe(false)
    expect(accessory.services.filter(s => s.UUID === Service.CameraRecordingManagement.UUID)).toHaveLength(1)
    expect(controller.serialize()).toMatchObject({
      version: 1,
      operatingMode: { homeKitCameraActive: true, streamingEnabled: true },
      rtp: { streamingEnabled: true },
      webrtc: { streamingEnabled: true },
      recording: {
        recordingActive: false, recordingAudioActive: false, nextEventSequence: '1',
      },
      zones: { active: false },
    })
    accessory.removeController(controller)
  })

  it('should mirror the global operating mode to Camera Capabilities; only viewing stops, and the sensors follow Camera Active', async () => {
    const options = modernCameraOptions()
    options.sensors = { motion: true, occupancy: true }
    options.operatingMode = { exposeManuallyDisabled: true, exposeNightVision: true, exposeThirdPartyCameraActive: true }
    const { accessory, controller } = setup(options)
    const map = savedMap(accessory)
    const global = controller.cameraGlobalOperatingModeService!
    global.updateCharacteristic(Characteristic.ManuallyDisabled, true)
    expect(global.getCharacteristic(Characteristic.ManuallyDisabled).value).toBe(1)
    expect(controller.cameraCapabilitiesService!.getCharacteristic(Characteristic.ManuallyDisabled).value).toBe(1)
    expect(map.rtpStream.getCharacteristic(Characteristic.StatusActive).value).toBe(false)
    expect(controller.motionService!.getCharacteristic(Characteristic.StatusActive).value).toBe(true)
    expect(await controller.handleSnapshotRequest(360, 640)).toEqual(Buffer.from('jpeg'))
    global.updateCharacteristic(Characteristic.ManuallyDisabled, false).updateCharacteristic(Characteristic.ThirdPartyCameraActive, true)
    expect(map.rtpStream.getCharacteristic(Characteristic.StatusActive).value).toBe(true)
    global.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
    expect(controller.occupancyService!.getCharacteristic(Characteristic.StatusActive).value).toBe(false)
    await expect(controller.handleSnapshotRequest(360, 640)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
    accessory.removeController(controller)
  })

  it('should keep services and handlers the caller supplied when it is removed and added again', () => {
    const options = zonesOptions()
    const motion = new Service.MotionSensor('External Motion', 'external')
    const occupancy = new Service.OccupancySensor('External Occupancy', 'external')
    const caller = vi.fn()
    motion.getCharacteristic(Characteristic.MotionDetected).on(CharacteristicEventTypes.CHANGE, caller)
    options.sensors = { motion, occupancy }
    options.motion = { exposeContributingSensors: true }
    const accessory = new Accessory('Camera', generate('supplied'))
    accessory.addService(motion)
    accessory.addService(occupancy)
    const controller = new ModernCameraController(options)
    accessory.configureController(controller)
    expect(savedMap(accessory).motionService).toBeUndefined()
    controller.setContributingSensors([options.imagingSensor.sensorUUID])
    expect(motion.getCharacteristic(Characteristic.ContributingSensors).value).not.toBe('')
    accessory.removeController(controller)
    expect(options.recording.onFactoryReset).toHaveBeenCalledTimes(1)
    expect(accessory.services).toEqual(expect.arrayContaining([motion, occupancy]))
    motion.updateCharacteristic(Characteristic.MotionDetected, true)
    expect(caller).toHaveBeenCalled()
    accessory.configureController(controller)
    expect(controller.motionService).toBe(motion)
    expect(controller.motionZonesService).toBeDefined()
    expect(controller.serialize().recording.nextEventSequence).toBe('1')
    accessory.removeController(controller)
    expect(options.recording.onFactoryReset).toHaveBeenCalledTimes(2)
  })

  it('should update audio without events, answer writes before emitting them, and add no optional services', async () => {
    const options = modernCameraOptions()
    options.audio = { twoWayAudio: true }
    const { accessory, controller } = setup(options)
    const map = savedMap(accessory)
    const events: string[] = []
    controller.on('microphone-change', (muted, volume) => {
      events.push('event')
      expect([muted, volume]).toEqual([true, 35])
    })
    controller.setMicrophoneVolume(35)
    controller.setMicrophoneMuted(false)
    expect(events).toEqual([])
    map.microphone.getCharacteristic(Characteristic.Mute).emit(CharacteristicEventTypes.SET, true, () => events.push('response'), undefined)
    expect(events).toEqual(['response', 'event'])
    controller.setSpeakerVolume(12)
    controller.setSpeakerMuted()
    expect(await map.speaker.getCharacteristic(Characteristic.Volume).handleGetRequest()).toBe(12)
    expect(await map.speaker.getCharacteristic(Characteristic.Mute).handleGetRequest()).toBe(true)
    controller.setContributingSensors(['invalid-but-unsupported'])
    expect(controller.motionService).toBeUndefined()
    accessory.removeController(controller)
  })

  it('should route HTTP resource requests to the snapshot delegate until it is removed', async () => {
    const { accessory, controller } = setup()
    const request = { 'resource-type': 'image', 'image-width': 640, 'image-height': 360 }
    const callback = vi.fn()
    // @ts-expect-error: exercise Accessory's actual HTTP resource route
    accessory.handleResource(request, callback)
    await Promise.resolve()
    expect(callback).toHaveBeenCalledWith(undefined, Buffer.from('jpeg'))
    accessory.removeController(controller)
    callback.mockClear()
    // @ts-expect-error: exercise cleared resource route
    accessory.handleResource(request, callback)
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: HAPStatus.RESOURCE_DOES_NOT_EXIST }))
  })
})

describe('moving between CameraController and ModernCameraController', () => {
  it.each([false, true])('should move a CameraController to modern and back, keeping services and state, recording=%s', async (recording) => {
    const original = new Accessory('Camera', generate('native-migration'))
    const native = new CameraController(nativeOptions(recording))
    original.configureController(native)
    for (const stream of native.streamManagements) {
      stream.getService().updateCharacteristic(Characteristic.Active, false)
    }
    if (recording) {
      native.recordingManagement!.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
      native.recordingManagement!.recordingManagementService.updateCharacteristic(Characteristic.Active, true)
    }
    const sourceState = native.serialize()!
    expect(sourceState.streamManagements).toEqual([
      { id: 0, active: false },
      { id: 1, active: false },
    ])
    const restored = roundtrip(original)
    const oldMotion = restored.getService(Service.MotionSensor)
    const hds = restored.getService(Service.DataStreamTransportManagement)
    const options = modernCameraOptions()
    options.sensors = { motion: true, occupancy: true }
    const modern = new ModernCameraController(options)
    restored.configureController(modern)
    modern.deserialize(sourceState)
    expect(modern.motionService).toBe(oldMotion)
    // a modern camera always has a Data Stream service; it reuses the CameraController's when that one recorded
    const modernHDS = modern.recordingManagement!.dataStreamManagement.getService()
    expect(modernHDS).toBeInstanceOf(Service.DataStreamTransportManagement)
    expect(hds).toBe(recording ? modernHDS : undefined)
    expect(modern.serialize().operatingMode).toEqual({ homeKitCameraActive: !recording, streamingEnabled: false })
    const returned = roundtrip(restored)
    const target = new CameraController(nativeOptions(recording))
    returned.configureController(target)
    target.deserialize(modern.serialize())
    await Promise.resolve()
    expect(target.serialize()!.streamManagements).toEqual(sourceState.streamManagements)
    expect(returned.services.filter(s => s.UUID === Service.CameraRecordingManagement.UUID)).toHaveLength(recording ? 1 : 0)
    expect(returned.getService(Service.CameraCapabilitiesManagement)).toBeUndefined()
    const targetRecording = target.recordingManagement
    expect(targetRecording?.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).value).toBe(recording ? 0 : undefined)
    expect(targetRecording?.recordingManagementService.testCharacteristic(Characteristic.SupportedCameraRecordingConfiguration)).toBe(recording ? true : undefined)
    expect(targetRecording?.recordingManagementService.linkedServices.includes(targetRecording.dataStreamManagement.getService())).toBe(recording ? true : undefined)
    original.removeController(native)
    restored.removeController(modern)
    returned.removeController(target)
  })

  it.each([
    [[], true],
    [
      [
        { id: 0, active: false },
      ],
      true,
    ],
    [
      [
        { id: 0, active: false },
        { id: 1, active: false },
      ],
      false,
    ],
  ])('should restore CameraController state that left its active slots out (%j), keeping the recording preferences', (slots, streamingEnabled) => {
    const original = new Accessory('Camera', generate('native-partial-state'))
    const native = new CameraController(nativeOptions(true))
    original.configureController(native)
    const saved = native.serialize()!
    const state = {
      recordingManagement: { ...saved.recordingManagement!, recordingActive: true },
      streamManagements: slots,
    }
    const restored = roundtrip(original)
    const modern = new ModernCameraController(modernCameraOptions())
    restored.configureController(modern)
    modern.deserialize(state)
    expect(modern.serialize().operatingMode.streamingEnabled).toBe(streamingEnabled)
    expect(modern.serialize().recording.recordingActive).toBe(true)
    original.removeController(native)
    restored.removeController(modern)
  })

  it('should count the stream services of the camera a reused controller restores, not of one it left', () => {
    // each camera as the accessory cache restores it, with its CameraController's services
    const stocked = (name: string, slots: number): { cached: Accessory, state: CameraControllerState } => {
      const accessory = new Accessory('Camera', generate(name))
      const native = new CameraController({
        ...nativeOptions(false),
        cameraStreamCount: slots,
      })
      accessory.configureController(native)
      native.streamManagements[0].getService().updateCharacteristic(Characteristic.Active, false)
      const camera = {
        cached: roundtrip(accessory),
        state: native.serialize()!,
      }
      accessory.removeController(native)
      return camera
    }
    const two = stocked('native-two-slots', 2)
    const one = stocked('native-one-slot', 1)
    expect(one.state.streamManagements).toEqual([
      { id: 0, active: false },
    ])
    const modern = new ModernCameraController(modernCameraOptions())
    two.cached.configureController(modern)
    two.cached.removeController(modern)

    const restored = one.cached
    restored.configureController(modern)
    modern.deserialize(one.state)
    expect(modern.serialize().operatingMode.streamingEnabled).toBe(false)
    restored.removeController(modern)
  })

  it('should keep streaming enabled when any CameraController stream is active', () => {
    const native = new CameraController(nativeOptions(false))
    native.constructServices()
    native.configureServices()
    native.streamManagements[0].getService().updateCharacteristic(Characteristic.Active, false)
    const { accessory, controller } = setup()
    controller.deserialize(native.serialize()!)
    expect(controller.serialize().operatingMode).toEqual({ homeKitCameraActive: true, streamingEnabled: true })
    native.handleControllerRemoved()
    accessory.removeController(controller)
  })

  it.each([false, true])('should move Camera Active false back as inactive streams when there is no recording, doorbell=%s', async (doorbell) => {
    const source = new Accessory('Camera', generate('disabled-source'))
    const modernOptions = modernCameraOptions()
    const modern = doorbell
      ? new ModernDoorbellController(modernOptions)
      : new ModernCameraController(modernOptions)
    source.configureController(modern)
    modern.cameraGlobalOperatingModeService!.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
    const state = modern.serialize()
    expect(state.operatingMode.streamingEnabled).toBe(true)
    expect(state.rtp.streamingEnabled).toBe(true)
    expect(state.webrtc.streamingEnabled).toBe(true)
    const targetAccessory = roundtrip(source)
    const options = nativeOptions(false)
    options.delegate.handleSnapshotRequest = vi.fn((_request, callback) => callback(undefined, Buffer.from('native')))
    const native = doorbell
      ? new DoorbellController(options)
      : new CameraController(options)
    targetAccessory.configureController(native)
    native.deserialize(state)
    expect(native.recordingManagement).toBeUndefined()
    expect(targetAccessory.getService(Service.CameraOperatingMode)).toBeUndefined()
    expect(native.serialize()!.streamManagements).toEqual([
      { id: 0, active: false },
      { id: 1, active: false },
    ])
    for (const stream of native.streamManagements) {
      await expect(stream.getService().getCharacteristic(Characteristic.SelectedRTPStreamConfiguration).handleSetRequest(''))
        .rejects
        .toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
    }
    await expect(native.handleSnapshotRequest(360, 640)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
    expect(options.delegate.handleStreamRequest).not.toHaveBeenCalled()
    expect(options.delegate.prepareStream).not.toHaveBeenCalled()
    expect(options.delegate.handleSnapshotRequest).not.toHaveBeenCalled()

    const returnedAccessory = roundtrip(targetAccessory)
    const returned = doorbell
      ? new ModernDoorbellController(modernOptions)
      : new ModernCameraController(modernOptions)
    returnedAccessory.configureController(returned)
    returned.deserialize(native.serialize()!)
    expect(returned.serialize().operatingMode).toEqual({ homeKitCameraActive: true, streamingEnabled: false })
    expect(savedMap(returnedAccessory).rtpStream.getCharacteristic(Characteristic.StatusActive).value).toBe(false)
    // modern images retain their Camera Active-only admission after this lossy roundtrip
    await expect(returned.handleSnapshotRequest(360, 640)).resolves.toEqual(Buffer.from('jpeg'))
    source.removeController(modern)
    targetAccessory.removeController(native)
    returnedAccessory.removeController(returned)
  })

  it('should keep Camera Active apart from the active streams when moving back with recording', async () => {
    const { accessory, controller } = setup()
    controller.cameraGlobalOperatingModeService!.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
    const targetAccessory = roundtrip(accessory)
    const options = nativeOptions()
    options.delegate.handleSnapshotRequest = vi.fn((_request, callback) => callback(undefined, Buffer.from('native')))
    const native = new CameraController(options)
    targetAccessory.configureController(native)
    native.deserialize(controller.serialize())
    expect(native.serialize()!.streamManagements).toEqual([
      { id: 0, active: true },
      { id: 1, active: true },
    ])
    expect(native.serialize()!.recordingManagement!.homeKitCameraActive).toBe(false)
    await expect(native.handleSnapshotRequest(360, 640)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
    native.recordingManagement!.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, true)
    await expect(native.handleSnapshotRequest(360, 640)).resolves.toEqual(Buffer.from('native'))
    accessory.removeController(controller)
    targetAccessory.removeController(native)
  })

  it.each([
    {
      name: 'RTP only',
      global: true,
      rtp: true,
      webrtc: false,
      admitted: true,
    },
    {
      name: 'WebRTC only',
      global: true,
      rtp: false,
      webrtc: true,
      admitted: true,
    },
    {
      name: 'global disabled',
      global: false,
      rtp: true,
      webrtc: true,
      admitted: false,
    },
    {
      name: 'both transports disabled',
      global: true,
      rtp: false,
      webrtc: false,
      admitted: false,
    },
  ])('should keep the native enable conversion with Camera Active true: $name', async (value) => {
    const { accessory, controller } = setup()
    controller.cameraGlobalOperatingModeService!.updateCharacteristic(Characteristic.StreamingEnabled, value.global)
    savedMap(accessory).rtpStream.updateCharacteristic(Characteristic.StreamingEnabled, value.rtp)
    savedMap(accessory).webrtcStream.updateCharacteristic(Characteristic.StreamingEnabled, value.webrtc)
    const targetAccessory = roundtrip(accessory)
    const options = nativeOptions(false)
    options.delegate.handleSnapshotRequest = vi.fn((_request, callback) => callback(undefined, Buffer.from('native')))
    const native = new CameraController(options)
    targetAccessory.configureController(native)
    native.deserialize(controller.serialize())
    expect(native.serialize()!.streamManagements).toEqual([
      { id: 0, active: value.admitted },
      { id: 1, active: value.admitted },
    ])
    const snapshot = await native.handleSnapshotRequest(360, 640).then(image => ({ image }), (error: unknown) => ({ error }))
    expect(snapshot).toEqual(value.admitted
      ? {
          image: Buffer.from('native'),
        }
      : { error: HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE })
    expect(vi.mocked(options.delegate.handleSnapshotRequest).mock.calls.length > 0).toBe(value.admitted)
    accessory.removeController(controller)
    targetAccessory.removeController(native)
  })

  it.each([false, true])('should save a disabled camera moved without recording once the storage is ready, initializedFirst=%s', async (initializedFirst) => {
    const { accessory, controller } = setup()
    controller.cameraGlobalOperatingModeService!.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
    const targetAccessory = roundtrip(accessory)
    const storage = targetAccessory.controllerStorage
    const data = [
      {
        type: 'camera',
        controllerData: {
          data: controller.serialize(),
        },
      },
    ]
    if (initializedFirst) {
      // @ts-expect-error: actual track-after-load restoration path
      storage.init(data)
    }
    const native = new CameraController(nativeOptions(false))
    targetAccessory.configureController(native)
    if (!initializedFirst) {
      // @ts-expect-error: actual batch-initialization restoration path
      storage.init(data)
    }
    await Promise.resolve()
    // @ts-expect-error: inspect the actual normalized controller representation
    expect(storage.controllerData.camera.data).toEqual({
      streamManagements: [
        { id: 0, active: false },
        { id: 1, active: false },
      ],
    })
    expect(native.recordingManagement).toBeUndefined()
    accessory.removeController(controller)
    targetAccessory.removeController(native)
  })

  it.each(['uuid', 'dimensions', 'tier'])('should restore preferences, and zones only where they still fit, after the sensor\'s %s changes', (change) => {
    const options = zonesOptions()
    const { accessory, controller } = setup(options)
    const state = controller.serialize()
    state.zones = {
      active: true,
      configuration: zonesWire(),
    }
    state.rtp.streamingEnabled = false
    state.webrtc.streamingEnabled = false
    const nextOptions = zonesOptions()
    if (change === 'uuid') {
      nextOptions.imagingSensor.sensorUUID = generate('other-source')
    }
    if (change === 'dimensions') {
      nextOptions.imagingSensor.dimensions.width = 2000
    }
    if (change === 'tier') {
      nextOptions.imagingSensor.rtp.video.tiers[0].targetAverageBitrateKbps++
    }
    const next = new ModernCameraController(nextOptions)
    next.constructServices()
    next.configureServices()
    next.deserialize(state)
    expect(next.serialize().zones).toEqual({
      active: true,
      ...(change === 'tier'
        ? { configuration: state.zones.configuration }
        : {}),
    })
    expect(next.serialize().rtp.streamingEnabled).toBe(change === 'uuid')
    expect(vi.mocked(nextOptions.zones!.delegate.updateZonesConfiguration).mock.calls.some(([zones]) => zones === undefined)).toBe(change !== 'tier')
    next.handleControllerRemoved()
    accessory.removeController(controller)
  })

  it('should forward recording upload outcomes as controller events', () => {
    const { controller } = setup()
    const heard: unknown[] = []
    controller.on('recording-upload-command', result => heard.push(['command', result.sessionID, result.clipID]))
    controller.on('recording-upload', result => heard.push(['upload', result.sessionID, result.end]))
    controller.recordingManagement!.emit('upload-command', { clipID: 4n, command: 1, sessionID: 9n })
    controller.recordingManagement!.emit('upload', {
      clipID: 4n,
      end: 'finished',
      reason: 'done',
      sessionID: 9n,
    })
    expect(heard).toEqual([
      ['command', 9n, 4n],
      ['upload', 9n, 'finished'],
    ])
  })

  it('should save an early identity import when it is retried after storage loads', () => {
    const { accessory, controller } = setup()
    const recording = controller.recordingManagement!
    const source = {
      cameraKey: {
        key: Buffer.alloc(32, 1),
        keyNumber: 2n,
      },
    }
    const username = '02:00:00:00:00:21'
    const storageKey = ControllerStorage.persistKey(username)

    expect(recording.restoreRecordingIdentity(source)).toMatchObject({ cameraKey: true, stored: false })
    accessory.controllerStorage.load(username)
    expect(HAPStorage.storage().getItem(storageKey)).toBeUndefined()
    expect(recording.restoreRecordingIdentity(source)).toMatchObject({ cameraKey: false, stored: true })

    const restarted = setup()
    restarted.accessory.controllerStorage.load(username)
    expect(restarted.controller.serialize().recording.cameraKey).toEqual({
      key: source.cameraKey.key.toString('base64'),
      keyNumber: '2',
    })
  })

  it('should keep an imported counter available until its publishing point has loaded', () => {
    const { accessory, controller } = setup()
    const recording = controller.recordingManagement!
    const username = '02:00:00:00:00:22'
    const url = 'https://example.invalid/recording/'
    const destination = destinationOf(url)
    const source = {
      uploadSessions: { destination, last: 21n },
    }
    const data = controller.serialize()
    data.recording.publishingPoint = encodePublishingPoint({ url, serverCACertificates: [] }).toString('base64')
    data.recording.uploadSessions = { destination, last: '18' }
    HAPStorage.storage().setItemSync(ControllerStorage.persistKey(username), {
      accessories: {
        [accessory.UUID]: [
          {
            type: controller.controllerId(),
            controllerData: { data },
          },
        ],
      },
    })

    expect(recording.restoreRecordingIdentity(source)).toMatchObject({ uploadSessions: false, stored: false })
    accessory.controllerStorage.load(username)
    expect(controller.serialize().recording.uploadSessions?.last).toBe('18')
    expect(recording.restoreRecordingIdentity(source)).toMatchObject({ uploadSessions: true, stored: true })

    const restarted = setup()
    restarted.accessory.controllerStorage.load(username)
    expect(restarted.controller.serialize().recording.uploadSessions).toEqual({ destination, last: '21' })
  })

  it('should keep the upload counter across a restart, and drop modern-only state after time as a CameraController', () => {
    const { accessory, controller } = setup()
    // an event HAP queued, as from its Motion Sensor; this fixture has none
    ;(controller.recordingManagement as unknown as { report: (event: { type: ModernBufferEventType, active: boolean }) => void })
      .report({ type: ModernBufferEventType.MOTION, active: true })
    const restart = new ModernCameraController(modernCameraOptions())
    restart.constructServices()
    restart.configureServices()
    restart.deserialize(controller.serialize())
    expect(restart.serialize().recording.nextEventSequence).toBe('2')
    const native = new CameraController(nativeOptions())
    native.constructServices()
    native.configureServices()
    native.deserialize(restart.serialize())
    const returned = new ModernCameraController(modernCameraOptions())
    returned.constructServices()
    returned.configureServices()
    returned.deserialize(native.serialize()!)
    expect(returned.serialize().recording.nextEventSequence).toBe('1')
    expect(returned.serialize().recording.publishingPoint).toBeUndefined()
    returned.handleControllerRemoved()
    restart.handleControllerRemoved()
    native.handleControllerRemoved()
    accessory.removeController(controller)
  })

  it.each([false, true])('should save the converted state once the storage is ready, initializedFirst=%s', async (initializedFirst) => {
    const source = new CameraController(nativeOptions())
    source.constructServices()
    source.configureServices()
    const accessory = new Accessory('Camera', generate('actual-storage'))
    const storage = accessory.controllerStorage
    const data = [
      {
        type: 'camera',
        controllerData: {
          data: source.serialize()!,
        },
      },
    ]
    if (initializedFirst) {
      // @ts-expect-error: actual track-after-load restoration path
      storage.init(data)
    }
    const controller = new ModernCameraController(modernCameraOptions())
    accessory.configureController(controller)
    if (!initializedFirst) {
      // @ts-expect-error: actual batch-init restoration path
      storage.init(data)
    }
    // no ordinary state change may hide a save that is missing after the storage guard
    // @ts-expect-error: the CameraController state remains until the microtask runs
    expect(storage.controllerData.camera.data.streamManagements).toBeDefined()
    controller.cameraGlobalOperatingModeService!.getCharacteristic(Characteristic.StreamingEnabled).value = false
    await Promise.resolve()
    // @ts-expect-error: inspect actual stored representation, not a mocked notification
    expect(storage.controllerData.camera.data).toEqual(controller.serialize())
    // @ts-expect-error: the CameraController state is replaced after restore
    expect(storage.controllerData.camera.data.streamManagements).toBeUndefined()
    accessory.removeController(controller)
    source.handleControllerRemoved()
  })

  it('should save nothing once removed, and reset malformed state through the controller storage', async () => {
    const options = zonesOptions()
    const { accessory, controller } = setup(options)
    const storage = accessory.controllerStorage
    const state = controller.serialize()
    state.source.width = 0
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    // @ts-expect-error: exercise the reset of malformed stored state
    storage.init([
      {
        type: 'camera',
        controllerData: { data: state },
      },
    ])
    expect(warn).toHaveBeenCalled()
    expect(options.recording.onFactoryReset).toHaveBeenCalledTimes(1)
    // @ts-expect-error: reset state is actually saved
    expect(storage.controllerData.camera.data.source.width).toBe(1920)
    const normalized = controller.serialize()
    normalized.source.sensorUUID = normalized.source.sensorUUID.toUpperCase()
    controller.deserialize(normalized)
    accessory.removeController(controller)
    await Promise.resolve()
    // @ts-expect-error: untrack must keep the queued callback from recreating stored data
    expect(storage.controllerData.camera).toBeUndefined()
    warn.mockRestore()
  })
})

describe('deserialize', () => {
  it('should save nothing when restored state needs no conversion', async () => {
    const { accessory, controller } = setup()
    const saved = controller.serialize()
    const changes = vi.fn()
    controller.setupStateChangeDelegate(changes)
    controller.deserialize(saved)
    changes.mockClear()
    await Promise.resolve()
    expect(changes).not.toHaveBeenCalled()
    accessory.removeController(controller)
  })

  it.each([false, true])('should save the state moved back to a CameraController once the storage is ready, initializedFirst=%s', async (initializedFirst) => {
    const { accessory: sourceAccessory, controller: modern } = setup()
    modern.cameraGlobalOperatingModeService!.updateCharacteristic(Characteristic.StreamingEnabled, false)
    const targetAccessory = roundtrip(sourceAccessory)
    const storage = targetAccessory.controllerStorage
    const data = [
      {
        type: 'camera',
        controllerData: {
          data: modern.serialize(),
        },
      },
    ]
    if (initializedFirst) {
    // @ts-expect-error: actual track-after-load path
      storage.init(data)
    }
    const native = new CameraController(nativeOptions())
    targetAccessory.configureController(native)
    if (!initializedFirst) {
    // @ts-expect-error: actual batch-initialization path
      storage.init(data)
    }
    // @ts-expect-error: normalization is still guarded synchronously
    expect(storage.controllerData.camera.data.version).toBe(1)
    await Promise.resolve()
    // @ts-expect-error: actual target state replaces the modern representation after the guard
    expect(storage.controllerData.camera.data).toEqual(native.serialize())
    expect(native.serialize()!.streamManagements.every(slot => !slot.active)).toBe(true)
    sourceAccessory.removeController(modern)
    targetAccessory.removeController(native)
  })

  it('should reset saved zones that are invalid, whatever the new sensor dimensions', () => {
    const options = zonesOptions()
    const { accessory, controller } = setup(options)
    const state = controller.serialize()
    state.zones = { active: true, configuration: 'AQEC' }
    state.source.sensorUUID = generate('old-source')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    // @ts-expect-error: actual malformed-storage fallback
    accessory.controllerStorage.init([
      {
        type: 'camera',
        controllerData: { data: state },
      },
    ])
    expect(warn).toHaveBeenCalled()
    expect(options.recording.onFactoryReset).toHaveBeenCalledTimes(1)
    expect(controller.serialize().zones).toEqual({ active: false })
    warn.mockRestore()
    accessory.removeController(controller)
  })
})

describe('modern snapshots', () => {
  it('should name the camera in a slow HDS snapshot\'s warnings, which come without the accessory\'s name', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const options = modernCameraOptions()
    options.imagingSensor.name = 'Porch Camera'
    options.snapshots.delegate.handleSnapshotRequest = vi.fn()
    const { accessory, controller } = setup(options)
    const request = (controller as unknown as { requestSnapshot: (request: { height: number, width: number }) => Promise<Buffer> })
      .requestSnapshot({ height: 360, width: 640 })
    const settled = request.then(() => undefined, (error: unknown) => error)
    vi.advanceTimersByTime(25000)
    expect(await settled).toBe(HAPStatus.OPERATION_TIMED_OUT)
    expect(warn.mock.calls.map(call => call[0])).toEqual([
      '[Porch Camera] The image snapshot handler is slow to respond.',
      '[Porch Camera] The image snapshot handler did not respond.',
    ])
    accessory.removeController(controller)
    vi.useRealTimers()
    warn.mockRestore()
  })

  it('should keep CameraController\'s reasons, admission and 8 + 17 second timeouts, and ignore late callbacks', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const options = modernCameraOptions()
    let callback: SnapshotRequestCallback
    options.snapshots.delegate.handleSnapshotRequest = vi.fn((_request, cb) => {
      callback = cb
    })
    const { accessory, controller } = setup(options)
    const map = savedMap(accessory)
    map.rtpStream.updateCharacteristic(Characteristic.StreamingEnabled, false)
    map.webrtcStream.updateCharacteristic(Characteristic.StreamingEnabled, false)
    const request = controller.handleSnapshotRequest(360, 640, 'Camera', ResourceRequestReason.EVENT)
    // settled into a value at once, so the rejection is seen while time is advanced below
    const settled = request.then(() => undefined, (error: unknown) => error)
    vi.advanceTimersByTime(8000)
    expect(warn).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(17000)
    expect(await settled).toBe(HAPStatus.OPERATION_TIMED_OUT)
    callback!(undefined, Buffer.from('late'))
    expect(options.snapshots.delegate.handleSnapshotRequest).toHaveBeenCalledWith(
      { height: 360, width: 640, reason: ResourceRequestReason.EVENT }, expect.any(Function))
    accessory.removeController(controller)
    vi.useRealTimers()
    warn.mockRestore()
  })

  it('should finish a snapshot already admitted when Camera Active changes', async () => {
    const options = modernCameraOptions()
    let callback: SnapshotRequestCallback
    options.snapshots.delegate.handleSnapshotRequest = (_request, cb) => {
      callback = cb
    }
    const { accessory, controller } = setup(options)
    const image = controller.handleSnapshotRequest(10, 10)
    controller.cameraGlobalOperatingModeService!.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
    callback!(undefined, Buffer.from('accepted'))
    await expect(image).resolves.toEqual(Buffer.from('accepted'))
    accessory.removeController(controller)
  })
})

describe('modernDoorbellController', () => {
  it('should restore its doorbell as the primary service, read null, ring, and be added again', async () => {
    const options = modernCameraOptions()
    const accessory = new Accessory('Bell', generate('modern-bell'))
    const controller = new ModernDoorbellController({ ...options, name: 'Doorbell' })
    accessory.configureController(controller)
    const bell = accessory.getService(Service.Doorbell)!
    expect(bell.isPrimaryService).toBe(true)
    expect(await bell.getCharacteristic(Characteristic.ProgrammableSwitchEvent).handleGetRequest()).toBeNull()
    controller.cameraGlobalOperatingModeService!.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
    controller.ringDoorbell()
    expect(bell.getCharacteristic(Characteristic.ProgrammableSwitchEvent).value).toBe(0)
    expect(controller.serialize().recording.nextEventSequence).toBe('1')
    accessory.removeController(controller)
    accessory.configureController(controller)
    expect(accessory.getService(Service.Doorbell)!.isPrimaryService).toBe(true)
    const restored = roundtrip(accessory)
    const next = new ModernDoorbellController(modernCameraOptions())
    restored.configureController(next)
    expect(restored.getService(Service.Doorbell)!.isPrimaryService).toBe(true)
    accessory.removeController(controller)
    restored.removeController(next)
  })
})

describe('restored and supplied services', () => {
  it('should keep the primary Doorbell service when moving to and from a DoorbellController', () => {
    const accessory = new Accessory('Bell', generate('both-bells'))
    const native = new DoorbellController(nativeOptions())
    accessory.configureController(native)
    const state = native.serialize()!
    const modernAccessory = roundtrip(accessory)
    const bell = modernAccessory.getService(Service.Doorbell)
    const modern = new ModernDoorbellController(modernCameraOptions())
    modernAccessory.configureController(modern)
    modern.deserialize(state)
    expect(modernAccessory.getService(Service.Doorbell)).toBe(bell)
    const returned = roundtrip(modernAccessory)
    const restoredBell = returned.getService(Service.Doorbell)
    const next = new DoorbellController(nativeOptions())
    returned.configureController(next)
    next.deserialize(modern.serialize())
    expect(returned.getService(Service.Doorbell)).toBe(restoredBell)
    expect(restoredBell!.isPrimaryService).toBe(true)
    accessory.removeController(native)
    modernAccessory.removeController(modern)
    returned.removeController(next)
  })

  it('should leave a supplied Doorbell service out of its service map, through removal and re-addition', () => {
    const accessory = new Accessory('Bell', generate('supplied-bell'))
    const bell = new Service.Doorbell('External Bell', 'external')
    accessory.addService(bell)
    const controller = new ModernDoorbellController({
      ...modernCameraOptions(),
      externalDoorbellService: bell,
    })
    accessory.configureController(controller)
    expect(savedMap(accessory).doorbell).toBeUndefined()
    accessory.removeController(controller)
    expect(accessory.services).toContain(bell)
    accessory.configureController(controller)
    controller.ringDoorbell()
    expect(bell.getCharacteristic(Characteristic.ProgrammableSwitchEvent).value).toBe(0)
    accessory.removeController(controller)
  })

  it('should unlink every earlier sensor on restore, and leave a caller\'s sensors on the accessory', () => {
    const options = modernCameraOptions()
    options.sensors = { motion: true, occupancy: true }
    const { accessory, controller } = setup(options)
    const extraMotion = new Service.MotionSensor('Caller Motion', 'caller-motion')
    const extraOccupancy = new Service.OccupancySensor('Caller Occupancy', 'caller-occupancy')
    accessory.addService(extraMotion)
    accessory.addService(extraOccupancy)
    controller.recordingManagement!.recordingManagementService.addLinkedService(extraMotion)
    controller.recordingManagement!.recordingManagementService.addLinkedService(extraOccupancy)

    const restored = roundtrip(accessory)
    const callerMotion = restored.services.find(service => service.subtype === 'caller-motion')!
    const callerOccupancy = restored.services.find(service => service.subtype === 'caller-occupancy')!
    const ownedMotion = restored.services.find(service => service.UUID === Service.MotionSensor.UUID && !service.subtype)!
    const ownedOccupancy = restored.services.find(service => service.UUID === Service.OccupancySensor.UUID && !service.subtype)!
    const next = new ModernCameraController(modernCameraOptions())
    restored.configureController(next)

    const links = next.recordingManagement!.recordingManagementService.linkedServices
    expect(links).not.toContain(callerMotion)
    expect(links).not.toContain(callerOccupancy)
    expect(links).not.toContain(ownedMotion)
    expect(links).not.toContain(ownedOccupancy)
    expect(restored.services).toContain(callerMotion)
    expect(restored.services).toContain(callerOccupancy)
    expect(restored.services).not.toContain(ownedMotion)
    expect(restored.services).not.toContain(ownedOccupancy)
    accessory.removeController(controller)
    restored.removeController(next)
  })

  it('should link a caller-owned sensor\'s replacement on restore and unlink the sensor it replaced', () => {
    const supplied = new Service.MotionSensor('Supplied Motion', 'supplied-motion')
    const accessory = new Accessory('Camera', generate('modern-test'))
    accessory.addService(supplied)
    const options = modernCameraOptions()
    options.sensors = { motion: supplied }
    const controller = new ModernCameraController(options)
    accessory.configureController(controller)
    expect(controller.recordingManagement!.recordingManagementService.linkedServices).toContain(supplied)

    const restored = roundtrip(accessory)
    const former = restored.services.find(service => service.subtype === 'supplied-motion')!
    const replacement = restored.addService(new Service.MotionSensor('Replacement Motion', 'replacement-motion'))
    const nextOptions = modernCameraOptions()
    nextOptions.sensors = { motion: replacement }
    const next = new ModernCameraController(nextOptions)
    restored.configureController(next)

    const links = next.recordingManagement!.recordingManagementService.linkedServices
    expect(links).toContain(replacement)
    expect(links).not.toContain(former)
    expect(restored.services).toContain(former)
    accessory.removeController(controller)
    restored.removeController(next)
  })

  it('should replace only the streaming services when the cached sensor changed, and restore the preferences', () => {
    const options = modernCameraOptions()
    options.audio = { twoWayAudio: true }
    options.sensors = { motion: true, occupancy: true }
    const { accessory, controller } = setup(options)
    const sourceMap = savedMap(accessory)
    sourceMap.rtpStream.updateCharacteristic(Characteristic.StreamingEnabled, false)
    sourceMap.webrtcStream.updateCharacteristic(Characteristic.StreamingEnabled, false)
    controller.cameraGlobalOperatingModeService!.updateCharacteristic(Characteristic.StreamingEnabled, false)
    const state = controller.serialize()
    const restored = roundtrip(accessory)
    const oldRTP = restored.getService(Service.CameraMultiTierRTPStreamManagement)!
    const oldWebRTC = restored.getService(Service.CameraWebRTCStreamManagement)!
    const oldMotion = restored.getService(Service.MotionSensor)
    const oldMicrophone = restored.getService(Service.Microphone)
    const oldHDS = restored.getService(Service.DataStreamTransportManagement)
    const nextOptions = modernCameraOptions()
    nextOptions.audio = { twoWayAudio: true }
    nextOptions.sensors = { motion: true, occupancy: true }
    nextOptions.imagingSensor.sensorUUID = generate('changed-camera-source')
    const next = new ModernCameraController(nextOptions)
    restored.configureController(next)
    next.deserialize(state)
    const map = savedMap(restored)
    expect(map.rtpStream).not.toBe(oldRTP)
    expect(map.webrtcStream).not.toBe(oldWebRTC)
    expect(restored.services).not.toContain(oldRTP)
    expect(restored.services).not.toContain(oldWebRTC)
    expect(map.rtpStream.subtype).toBe(nextOptions.imagingSensor.sensorUUID)
    expect(map.webrtcStream.subtype).toBe(nextOptions.imagingSensor.sensorUUID)
    expect(map.rtpStream.linkedServices).toEqual([map.webrtcStream])
    expect(map.rtpStream.getCharacteristic(Characteristic.SensorUUID).value)
      .toBe(map.webrtcStream.getCharacteristic(Characteristic.SensorUUID).value)
    expect(restored.services.filter(service => service.UUID === Service.CameraMultiTierRTPStreamManagement.UUID)).toHaveLength(1)
    expect(restored.services.filter(service => service.UUID === Service.CameraWebRTCStreamManagement.UUID)).toHaveLength(1)
    expect(next.serialize()).toMatchObject({
      operatingMode: { streamingEnabled: false },
      rtp: { streamingEnabled: true },
      webrtc: { streamingEnabled: true },
    })
    expect(next.motionService).toBe(oldMotion)
    expect(map.microphone).toBe(oldMicrophone)
    expect(next.recordingManagement!.dataStreamManagement.getService()).toBe(oldHDS)
    accessory.removeController(controller)
    restored.removeController(next)
  })

  it('should keep the cached services that still apply and remove optional ones no longer configured', () => {
    const options = zonesOptions()
    options.sensors = { motion: true, occupancy: true }
    options.audio = { twoWayAudio: true }
    options.motion = { exposeMotionEnabled: true, exposeContributingSensors: true }
    options.operatingMode = { exposeManuallyDisabled: true, exposeNightVision: true, exposeThirdPartyCameraActive: true }
    const { accessory, controller } = setup(options)
    savedMap(accessory).rtpStream.updateCharacteristic(Characteristic.StreamingEnabled, false)
    const restored = roundtrip(accessory)
    const oldMotion = restored.getService(Service.MotionSensor)!
    const oldOccupancy = restored.getService(Service.OccupancySensor)!
    const oldMicrophone = restored.getService(Service.Microphone)!
    const oldSpeaker = restored.getService(Service.Speaker)!
    const oldZones = restored.getService(Service.CameraMotionZones)!
    const oldRTP = restored.getService(Service.CameraMultiTierRTPStreamManagement)!
    const nextOptions = modernCameraOptions()
    nextOptions.sensors = { motion: true }
    nextOptions.audio = {}
    const next = new ModernCameraController(nextOptions)
    restored.configureController(next)
    next.deserialize(controller.serialize())
    expect(next.motionService).toBe(oldMotion)
    expect(savedMap(restored).microphone).toBe(oldMicrophone)
    expect(savedMap(restored).rtpStream).toBe(oldRTP)
    expect(next.serialize().rtp.streamingEnabled).toBe(false)
    expect(restored.services).not.toContain(oldOccupancy)
    expect(restored.services).not.toContain(oldSpeaker)
    expect(restored.services).not.toContain(oldZones)
    expect(next.serialize().zones).toBeUndefined()
    expect(oldMotion.testCharacteristic(Characteristic.MotionEnabled)).toBe(false)
    expect(oldMotion.testCharacteristic(Characteristic.ContributingSensors)).toBe(false)
    expect(next.cameraGlobalOperatingModeService!.testCharacteristic(Characteristic.ManuallyDisabled)).toBe(false)
    expect(next.cameraCapabilitiesService!.testCharacteristic(Characteristic.ManuallyDisabled)).toBe(false)
    expect(next.cameraGlobalOperatingModeService!.testCharacteristic(Characteristic.NightVision)).toBe(false)
    expect(next.cameraGlobalOperatingModeService!.testCharacteristic(Characteristic.ThirdPartyCameraActive)).toBe(false)
    expect(next.recordingManagement!.recordingManagementService.linkedServices).not.toContain(oldOccupancy)
    accessory.removeController(controller)
    restored.removeController(next)
  })

  it('should keep the get handler a caller installed on a supplied Doorbell service', async () => {
    const accessory = new Accessory('Bell', generate('supplied-getter'))
    const service = new Service.Doorbell('External Bell', 'external')
    accessory.addService(service)
    const controller = new ModernDoorbellController({
      ...modernCameraOptions(),
      externalDoorbellService: service,
    })
    accessory.configureController(controller)
    const callerGetter = vi.fn(() => 1)
    const event = service.getCharacteristic(Characteristic.ProgrammableSwitchEvent)
    event.onGet(callerGetter)
    accessory.removeController(controller)
    // event-only characteristics always read null; the caller's handler must still be left in place
    // @ts-expect-error: verify removal did not sweep a caller-installed handler
    expect(event.getHandler).toBe(callerGetter)
    expect(await event.handleGetRequest()).toBeNull()
  })

  it('should rebuild a CameraController\'s Data Stream service with incomplete saved recording services, as stock does', () => {
    const native = new CameraController(nativeOptions())
    const map = native.constructServices()
    const hds = map.dataStreamTransportManagement
    delete map.cameraOperatingMode
    const restored = new CameraController(nativeOptions())
    restored.initWithServices(map)
    expect(restored.recordingManagement!.dataStreamManagement.getService()).not.toBe(hds)
    restored.handleControllerRemoved()
    native.handleControllerRemoved()
  })

  it('should restore value persistence on a shared Data Stream service when a CameraController takes it over', () => {
    const modern = new ModernCameraController(modernCameraOptions())
    const map = modern.constructServices()
    modern.configureServices()
    const hds = map.dataStreamTransportManagement!
    expect(hds.getCharacteristic(Characteristic.SetupDataStreamTransport).persistValue).toBe(false)
    const native = new CameraController(nativeOptions())
    native.initWithServices(map)
    native.configureServices()
    expect(native.recordingManagement!.dataStreamManagement.getService()).toBe(hds)
    expect(hds.getCharacteristic(Characteristic.SetupDataStreamTransport).persistValue).toBe(true)
    native.handleControllerRemoved()
    modern.handleControllerRemoved()
  })

  it('should keep its services when the last pairing is removed and report one recording reset', async () => {
    const options = zonesOptions()
    options.operatingMode = { exposeNightVision: true, exposeManuallyDisabled: true }
    const { accessory, controller } = setup(options)
    const originalServices = [...accessory.services]
    const order: unknown[] = []
    options.recording.media.delegate.updateRecordingActive = (value) => {
      order.push(['recording', value])
    }
    options.zones!.delegate.updateZonesActive = (value) => {
      order.push(['zones', value])
    }
    options.zones!.delegate.updateZonesConfiguration = (value) => {
      order.push(['configuration', value])
    }
    options.recording.onFactoryReset = () => {
      order.push('context reset')
    }
    const nightVision = controller.cameraGlobalOperatingModeService!.getCharacteristic(Characteristic.NightVision)
    const hardware = vi.fn()
    nightVision.onSet(hardware).updateValue(true)
    controller.cameraGlobalOperatingModeService!.updateCharacteristic(Characteristic.ManuallyDisabled, true)
    // @ts-expect-error: the hook Accessory calls once its last pairing is removed
    accessory.handleAccessoryUnpairedForControllers()
    expect(order).toEqual([
      ['recording', false],
      ['zones', false],
      ['configuration', undefined],
      'context reset',
    ])
    expect(accessory.services).toEqual(originalServices)
    expect(hardware).not.toHaveBeenCalled()
    expect(nightVision.value).toBe(true)
    expect(controller.cameraGlobalOperatingModeService!.getCharacteristic(Characteristic.ManuallyDisabled).value).toBe(1)
    await expect(controller.recordingManagement!.keyManagementService.getCharacteristic(Characteristic.CameraKeyID).handleGetRequest())
      .rejects
      .toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    accessory.removeController(controller)
  })
})
