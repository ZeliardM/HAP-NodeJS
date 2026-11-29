import type { CharacteristicValue } from '../../types.js'
import type {
  ModernCameraControllerOptions,
  ModernContributingSensors,
  ModernSnapshotRequest,
  ModernUploadCommandResult,
  ModernUploadResult,
} from '../camera/modern/ModernCameraOptions.js'
import type { ModernZonesState } from '../camera/modern/ModernMotionManagement.js'
import type { ModernRecordingState } from '../camera/modern/ModernRecordingManagement.js'
import type { CharacteristicGetCallback, CharacteristicSetCallback } from '../Characteristic.js'
import type { CameraControllerState, ResourceRequestReason } from './CameraController.js'
import type { ControllerServiceMap, SerializableController, StateChangeDelegate, StateSaveDelegate } from './Controller.js'

/* global NodeJS */
import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'

import { validateModernCameraOptions } from '../camera/modern/ModernCameraOptions.js'
import { ModernMotionManagement } from '../camera/modern/ModernMotionManagement.js'
import { ModernOperatingModeManagement } from '../camera/modern/ModernOperatingModeManagement.js'
import { ModernRecordingManagement } from '../camera/modern/ModernRecordingManagement.js'
import { ModernRTPStreamManagement } from '../camera/modern/ModernRTPStreamManagement.js'
import { ModernWebRTCManagement } from '../camera/modern/ModernWebRTCManagement.js'
import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { HAPStatus } from '../HAPServer.js'
import { Service } from '../Service.js'
import { HapStatusError } from '../util/hapStatusError.js'
import { CameraControllerEvents } from './CameraController.js'
import {
  isModernCameraState,
  nativeToModernCameraState,
  prepareModernCameraServices,
  reconcileCameraLinks,
  validateModernCameraState,
} from './CameraControllerMigration.js'
import { DefaultControllerType } from './Controller.js'

/**
 * @group Camera
 */
export interface ModernCameraControllerState {
  version: 1
  source: { sensorUUID: string, width: number, height: number }
  operatingMode: { homeKitCameraActive: boolean, streamingEnabled: boolean }
  rtp: { streamingEnabled: boolean }
  webrtc: { streamingEnabled: boolean }
  zones?: ModernZonesState
  recording: ModernRecordingState
}

// eslint-disable-next-line ts/no-unsafe-declaration-merging
export interface ModernCameraController {
  /**
   * Emitted when the mute state or the volume of the microphone or the speaker changed.
   */
  on(event: 'microphone-change' | 'speaker-change', listener: (muted: boolean, volume: number) => void): this
  /**
   * Emitted for each of the home hub's Buffer Upload commands, with how HAP-NodeJS answered it.
   */
  on(event: 'recording-upload-command', listener: (result: ModernUploadCommandResult) => void): this
  /**
   * Emitted when a clip's upload ended, with how it ended.
   */
  on(event: 'recording-upload', listener: (result: ModernUploadResult) => void): this
  emit(event: 'microphone-change' | 'speaker-change', muted: boolean, volume: number): boolean
  emit(event: 'recording-upload-command', result: ModernUploadCommandResult): boolean
  emit(event: 'recording-upload', result: ModernUploadResult): boolean
}

/**
 * A camera exposed through the camera services of Apple's HomeKit Secure Video Open Source Compatibility Guide.
 * The camera's delegates drive the device, the WebRTC peers and the media. For recording, HAP-NodeJS keeps the
 * recording identity, answers the home hub's upload commands and makes the uploads.
 *
 * @group Camera
 */
// eslint-disable-next-line ts/no-unsafe-declaration-merging
export class ModernCameraController extends EventEmitter
  implements SerializableController<ControllerServiceMap, ModernCameraControllerState | CameraControllerState> {
  motionService?: Service
  occupancyService?: Service
  cameraCapabilitiesService?: Service
  cameraGlobalOperatingModeService?: Service
  motionZonesService?: Service
  /**
   * The camera's modern recording, with its services, its recording identity and its uploads.
   */
  recordingManagement?: ModernRecordingManagement
  private operatingMode?: ModernOperatingModeManagement
  private motionManagement?: ModernMotionManagement
  private rtp?: ModernRTPStreamManagement
  private webrtc?: ModernWebRTCManagement
  /**
   * How many stream management services a saved CameraController had, when this camera took its place.
   */
  private nativeStreamSlots = 0
  private microphoneService?: Service
  private speakerService?: Service
  private microphoneMuted = false
  private microphoneVolume = 100
  private speakerMuted = false
  private speakerVolume = 100
  private stateChangeDelegate?: StateChangeDelegate
  private readonly audioSubscriptions: Array<() => void> = []

  constructor(protected readonly options: ModernCameraControllerOptions) {
    super()
    validateModernCameraOptions(options)
  }

  /**
   * @private
   */
  controllerId(): string {
    return DefaultControllerType.CAMERA
  }

  /**
   * @private
   */
  constructServices(): ControllerServiceMap {
    const map: ControllerServiceMap = {}
    this.buildServices(map)
    return map
  }

  /**
   * @private
   */
  initWithServices(map: ControllerServiceMap): ControllerServiceMap | void {
    const previous = { ...map }
    this.buildServices(map)
    if (Object.keys(previous).length !== Object.keys(map).length
      || Object.keys(map).some(key => previous[key] !== map[key])) {
      return map
    }
  }

  protected buildServices(map: ControllerServiceMap): void {
    const previousWebRTC = map.webrtcStream
    // the controller owns the recording's sensor links. A restored link to a sensor that is
    // no longer one of its sensors, a caller-owned one included, is removed
    const previousAssociations = [
      map.dataStreamTransportManagement,
      map.motionService,
      map.occupancyService,
      ...map.cameraEventRecordingManagement?.linkedServices.filter(service => service.UUID === Service.MotionSensor.UUID
        || service.UUID === Service.OccupancySensor.UUID) ?? [],
    ].filter((service): service is Service => !!service)
    this.nativeStreamSlots = prepareModernCameraServices(map)
    const sensor = this.options.imagingSensor
    this.operatingMode = new ModernOperatingModeManagement(this.options.capabilities.version, sensor, this.options.operatingMode,
      () => this.handleOperatingModeChange(), map.cameraCapabilities, map.cameraGlobalOperatingMode)
    this.cameraCapabilitiesService = map.cameraCapabilities = this.operatingMode.capabilitiesService
    this.cameraGlobalOperatingModeService = map.cameraGlobalOperatingMode = this.operatingMode.service
    const matchesSource = (service?: Service) => service?.subtype?.toLowerCase() === sensor.sensorUUID.toLowerCase()
    this.rtp = new ModernRTPStreamManagement(sensor, this.options.streaming.rtp.options, this.options.streaming.rtp.delegate,
      () => this.operatingMode!.isStreamingAllowed(), matchesSource(map.rtpStream)
        ? map.rtpStream
        : undefined)
    this.webrtc = new ModernWebRTCManagement(sensor, this.options.streaming.webrtc.options, this.options.streaming.webrtc.delegate,
      () => this.operatingMode!.isStreamingAllowed(), matchesSource(map.webrtcStream)
        ? map.webrtcStream
        : undefined)
    map.rtpStream = this.rtp.service
    map.webrtcStream = this.webrtc.service
    reconcileCameraLinks(map.rtpStream, [map.webrtcStream], previousWebRTC
      ? [previousWebRTC]
      : [])

    const prepareSensor = (key: 'motionService' | 'occupancyService', option: Service | boolean | undefined,
      create: () => Service): Service | undefined => {
      if (!option) {
        delete map[key]
        return undefined
      }
      if (option instanceof Service) {
        delete map[key]
        return option
      }
      return map[key] ?? (map[key] = create())
    }
    this.motionService = prepareSensor('motionService', this.options.sensors?.motion, () => new Service.MotionSensor('', ''))
    this.occupancyService = prepareSensor('occupancyService', this.options.sensors?.occupancy, () => new Service.OccupancySensor('', ''))
    this.motionManagement = new ModernMotionManagement(sensor, this.options, this.motionService,
      this.options.sensors?.motion === true, map.cameraMotionZones)
    this.motionZonesService = this.motionManagement.service
    if (this.motionZonesService) {
      map.cameraMotionZones = this.motionZonesService
    } else {
      delete map.cameraMotionZones
    }

    this.recordingManagement = new ModernRecordingManagement(this.options.recording,
      () => this.operatingMode!.isCameraActive(), request => this.requestSnapshot(request), this.options.imagingSensor, {
        recordingManagement: map.cameraEventRecordingManagement,
        bufferManagement: map.bufferManagement,
        keyManagement: map.keyManagement,
        clientCertificateManagement: map.clientCertificateManagement,
        dataStreamTransportManagement: map.dataStreamTransportManagement,
      })
    this.recordingManagement.observeMotion(this.motionService)
    this.recordingManagement.on('upload-command', result => this.emit('recording-upload-command', result))
    this.recordingManagement.on('upload', result => this.emit('recording-upload', result))
    map.cameraEventRecordingManagement = this.recordingManagement.recordingManagementService
    map.bufferManagement = this.recordingManagement.bufferManagementService
    map.keyManagement = this.recordingManagement.keyManagementService
    map.clientCertificateManagement = this.recordingManagement.clientCertificateService
    map.dataStreamTransportManagement = this.recordingManagement.dataStreamManagement.getService()
    reconcileCameraLinks(map.cameraEventRecordingManagement,
      [
        map.dataStreamTransportManagement,
        ...[this.motionService, this.occupancyService].filter((s): s is Service => !!s),
      ],
      previousAssociations)

    if (this.options.audio) {
      this.microphoneService = map.microphone ?? (map.microphone = new Service.Microphone('', ''))
      this.microphoneService.getCharacteristic(Characteristic.Volume)
    } else {
      delete map.microphone
    }
    if (this.options.audio?.twoWayAudio) {
      this.speakerService = map.speaker ?? (map.speaker = new Service.Speaker('', ''))
      this.speakerService.getCharacteristic(Characteristic.Volume)
    } else {
      delete map.speaker
    }
    this.prepareDoorbellService(map)
    this.handleOperatingModeChange()
  }

  // overridden in ModernDoorbellController, which keeps or creates the doorbell service
  protected prepareDoorbellService(map: ControllerServiceMap): void {
    delete map.doorbell
  }

  /**
   * @private
   */
  configureServices(): void {
    if (this.microphoneService) {
      this.handleAudio(this.microphoneService.getCharacteristic(Characteristic.Mute).updateValue(this.microphoneMuted),
        (callback) => {
          callback(undefined, this.microphoneMuted)
        },
        (value, callback) => {
          this.microphoneMuted = value as boolean
          callback()
          this.emitMicrophoneChange()
        })
      this.handleAudio(this.microphoneService.getCharacteristic(Characteristic.Volume).updateValue(this.microphoneVolume),
        (callback) => {
          callback(undefined, this.microphoneVolume)
        },
        (value, callback) => {
          this.microphoneVolume = value as number
          callback()
          this.emitMicrophoneChange()
        })
    }

    if (this.speakerService) {
      this.handleAudio(this.speakerService.getCharacteristic(Characteristic.Mute).updateValue(this.speakerMuted),
        (callback) => {
          callback(undefined, this.speakerMuted)
        },
        (value, callback) => {
          this.speakerMuted = value as boolean
          callback()
          this.emitSpeakerChange()
        })
      this.handleAudio(this.speakerService.getCharacteristic(Characteristic.Volume).updateValue(this.speakerVolume),
        (callback) => {
          callback(undefined, this.speakerVolume)
        },
        (value, callback) => {
          this.speakerVolume = value as number
          callback()
          this.emitSpeakerChange()
        })
    }
  }

  /**
   * Answers a microphone or speaker characteristic until the controller is removed, which
   * takes off these handlers only.
   */
  private handleAudio(
    characteristic: Characteristic,
    get: (callback: CharacteristicGetCallback) => void,
    set: (value: CharacteristicValue, callback: CharacteristicSetCallback) => void,
  ): void {
    characteristic.on(CharacteristicEventTypes.GET, get).on(CharacteristicEventTypes.SET, set)
    this.audioSubscriptions.push(() => {
      characteristic.removeListener(CharacteristicEventTypes.GET, get).removeListener(CharacteristicEventTypes.SET, set)
    })
  }

  private emitMicrophoneChange(): void {
    this.emit(CameraControllerEvents.MICROPHONE_PROPERTIES_CHANGED, this.microphoneMuted, this.microphoneVolume)
  }

  private emitSpeakerChange(): void {
    this.emit(CameraControllerEvents.SPEAKER_PROPERTIES_CHANGED, this.speakerMuted, this.speakerVolume)
  }

  private handleOperatingModeChange(): void {
    const active = this.operatingMode?.isCameraActive() ?? true
    this.motionService?.updateCharacteristic(Characteristic.StatusActive, active)
    this.occupancyService?.updateCharacteristic(Characteristic.StatusActive, active)
    this.rtp?.refreshStatus()
    this.recordingManagement?.handleCameraActiveChange()
  }

  /**
   * Call this method if you want to forcefully stop an ongoing RTP streaming session, for
   * instance when the camera's media failed.
   *
   * @param sessionID - id of the ongoing streaming session
   */
  forceStopStreamingSession(sessionID: string): void {
    this.rtp?.forceStopStreamingSession(sessionID)
  }

  /**
   * Call this method if you want to forcefully end an ongoing WebRTC session.
   *
   * @param sessionID - id of the ongoing WebRTC session
   */
  forceStopWebRTCStreamingSession(sessionID: string): void {
    this.webrtc?.forceStopStreamingSession(sessionID)
  }

  static generateSynchronisationSource(): number {
    const value = crypto.randomBytes(4)
    value[0] = 0
    return value.readInt32BE(0)
  }

  setMicrophoneMuted(muted = true): void {
    if (this.microphoneService) {
      this.microphoneMuted = muted
      this.microphoneService.updateCharacteristic(Characteristic.Mute, muted)
    }
  }

  setMicrophoneVolume(volume: number): void {
    if (this.microphoneService) {
      this.microphoneVolume = volume
      this.microphoneService.updateCharacteristic(Characteristic.Volume, volume)
    }
  }

  setSpeakerMuted(muted = true): void {
    if (this.speakerService) {
      this.speakerMuted = muted
      this.speakerService.updateCharacteristic(Characteristic.Mute, muted)
    }
  }

  setSpeakerVolume(volume: number): void {
    if (this.speakerService) {
      this.speakerVolume = volume
      this.speakerService.updateCharacteristic(Characteristic.Volume, volume)
    }
  }

  /**
   * Sets the sensors that contribute to the motion sensor's detection. Applies only with
   * `motion.exposeContributingSensors`.
   *
   * @param sensorUUIDs - the UUIDs of the contributing sensors
   */
  setContributingSensors(sensorUUIDs: ModernContributingSensors): void {
    this.motionManagement?.setContributingSensors(sensorUUIDs)
  }

  /**
   * @private
   */
  serialize(): ModernCameraControllerState {
    return {
      version: 1,
      source: {
        sensorUUID: this.options.imagingSensor.sensorUUID.toLowerCase(),
        ...this.options.imagingSensor.dimensions,
      },
      operatingMode: this.operatingMode!.serialize(),
      rtp: this.rtp!.serialize(),
      webrtc: this.webrtc!.serialize(),
      ...(this.motionZonesService
        ? {
            zones: this.motionManagement!.serialize(),
          }
        : {}),
      recording: this.recordingManagement!.serialize(),
    }
  }

  /**
   * @private
   */
  deserialize(serialized: ModernCameraControllerState | CameraControllerState): void {
    const original = JSON.stringify(serialized)
    const state = isModernCameraState(serialized)
      ? serialized
      : nativeToModernCameraState(serialized, this.serialize(), this.nativeStreamSlots)
    validateModernCameraState(state)
    this.operatingMode!.deserialize(state.operatingMode)
    if (state.source.sensorUUID.toLowerCase() === this.options.imagingSensor.sensorUUID.toLowerCase()) {
      this.rtp!.deserialize(state.rtp)
      this.webrtc!.deserialize(state.webrtc)
    }
    this.motionManagement!.deserialize(state.zones, state.source)
    this.recordingManagement!.deserialize(state.recording)
    if (JSON.stringify(this.serialize()) !== original) {
      // ControllerStorage ignores changes while it restores, so report this one once its guard has cleared
      queueMicrotask(() => this.stateChangeDelegate?.())
    }
  }

  /**
   * @private
   */
  setupStateChangeDelegate(delegate?: StateChangeDelegate): void {
    this.stateChangeDelegate = delegate
    this.operatingMode?.setupStateChangeDelegate(delegate)
    this.rtp?.setupStateChangeDelegate(delegate)
    this.webrtc?.setupStateChangeDelegate(delegate)
    this.motionManagement?.setupStateChangeDelegate(delegate)
    this.recordingManagement?.setupStateChangeDelegate(delegate)
  }

  /**
   * @private
   */
  setupStateSaveDelegate(delegate?: StateSaveDelegate): void {
    this.recordingManagement?.setupStateSaveDelegate(delegate)
  }

  /**
   * @private
   */
  handleFactoryReset(): void {
    this.operatingMode?.handleFactoryReset()
    this.rtp?.handleFactoryReset()
    this.webrtc?.handleFactoryReset()
    this.recordingManagement?.handleFactoryReset()
    this.motionManagement?.handleFactoryReset()
    this.setMicrophoneMuted(false)
    this.setMicrophoneVolume(100)
    this.setSpeakerMuted(false)
    this.setSpeakerVolume(100)
    try {
      this.options.recording.onFactoryReset?.()
    } catch (error) {
      console.error(`Unhandled error thrown inside the recording onFactoryReset handler: ${error.stack}`)
    }
  }

  /**
   * @private
   */
  handleControllerRemoved(): void {
    this.setupStateChangeDelegate(undefined)
    this.setupStateSaveDelegate(undefined)
    this.rtp?.destroy()
    this.webrtc?.destroy()
    this.recordingManagement?.destroy()
    this.motionManagement?.destroy()
    this.operatingMode?.destroy()
    for (const unsubscribe of this.audioSubscriptions) {
      unsubscribe()
    }
    this.audioSubscriptions.length = 0
    this.rtp = undefined
    this.webrtc = undefined
    this.recordingManagement = undefined
    this.motionManagement = undefined
    this.operatingMode = undefined
    this.microphoneService = undefined
    this.speakerService = undefined
    this.motionService = undefined
    this.occupancyService = undefined
    this.motionZonesService = undefined
    this.cameraCapabilitiesService = undefined
    this.cameraGlobalOperatingModeService = undefined
    this.removeAllListeners()
  }

  /**
   * @private
   */
  handleSnapshotRequest(height: number, width: number, accessoryName?: string, reason?: ResourceRequestReason): Promise<Buffer> {
    return this.requestSnapshot({ height, width, reason }, accessoryName)
  }

  private requestSnapshot(request: ModernSnapshotRequest, accessoryName?: string): Promise<Buffer> {
    if (!this.operatingMode!.isCameraActive()) {
      return Promise.reject(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
    }
    // an HDS snapshot comes without the accessory's name
    const name = accessoryName ?? (this.options.imagingSensor.name || this.options.imagingSensor.sensorUUID)
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined = setTimeout(() => {
        console.warn(`[${name}] The image snapshot handler is slow to respond.`)
        timer = setTimeout(() => {
          timer = undefined
          console.warn(`[${name}] The image snapshot handler did not respond.`)
          reject(HAPStatus.OPERATION_TIMED_OUT)
        }, 17000)
        timer.unref()
      }, 8000)
      timer.unref()
      try {
        this.options.snapshots.delegate.handleSnapshotRequest(request, (error, buffer) => {
          if (!timer) {
            return
          }
          clearTimeout(timer)
          timer = undefined
          if (error) {
            reject(typeof error === 'number'
              ? error
              : HAPStatus.SERVICE_COMMUNICATION_FAILURE)
          } else if (!Buffer.isBuffer(buffer) || !buffer.length) {
            reject(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
          } else {
            resolve(buffer)
          }
        })
      } catch (error) {
        if (!timer) {
          return
        }
        clearTimeout(timer)
        timer = undefined
        reject(error instanceof HapStatusError
          ? error.hapStatus
          : HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      }
    })
  }
}
