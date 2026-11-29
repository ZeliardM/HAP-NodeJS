import type { Service } from '../Service.js'
import type { CameraControllerState } from './CameraController.js'
import type { ControllerServiceMap } from './Controller.js'
import type { ModernCameraControllerState } from './ModernCameraController.js'

import { Buffer } from 'node:buffer'

import { decodeCameraZones, validateCameraZones } from '../camera/modern/ModernCameraTLV.js'
import { validateModernRecordingState } from '../camera/modern/ModernRecordingManagement.js'
import { Characteristic } from '../Characteristic.js'
import { isValid } from '../util/uuid.js'

const MODERN_KEYS = [
  'cameraCapabilities',
  'cameraGlobalOperatingMode',
  'rtpStream',
  'webrtcStream',
  'cameraMotionZones',
  'bufferManagement',
  'keyManagement',
  'clientCertificateManagement',
]

/**
 * Removes the modern camera's own services from a saved service map before a {@link CameraController}
 * takes it over, keeping the services both share.
 *
 * @returns Whether the map held a modern camera.
 */
export function prepareNativeCameraServices(map: ControllerServiceMap): boolean {
  if (!map.cameraCapabilities && !map.cameraGlobalOperatingMode) {
    return false
  }
  for (const key of MODERN_KEYS) {
    delete map[key]
  }
  // both cameras keep a Camera Recording Management service here, with different characteristics
  delete map.cameraEventRecordingManagement
  if (map.dataStreamTransportManagement) {
    // the modern camera does not persist the Data Stream transport setup, but a CameraController does
    map.dataStreamTransportManagement.getCharacteristic(Characteristic.SetupDataStreamTransport).persistValue = true
  }
  if (map.motionService) {
    for (const characteristic of [Characteristic.MotionEnabled, Characteristic.ContributingSensors]) {
      if (map.motionService.testCharacteristic(characteristic)) {
        map.motionService.removeCharacteristic(map.motionService.getCharacteristic(characteristic))
      }
    }
  }
  return true
}

/**
 * Removes the {@link CameraController}'s own services from a saved service map before the modern
 * camera takes it over, keeping the services both share.
 *
 * @returns The number of RTP stream management services the map held.
 */
export function prepareModernCameraServices(map: ControllerServiceMap): number {
  const slots = Object.keys(map).filter(key => /^streamManagement\d+$/.test(key))
  if (slots.length || map.cameraOperatingMode) {
    delete map.cameraEventRecordingManagement
  }
  delete map.cameraOperatingMode
  for (const key of slots) {
    delete map[key]
  }
  return slots.length
}

/**
 * Whether saved state is the modern camera's.
 */
export function isModernCameraState(value: unknown): value is ModernCameraControllerState {
  return !!value && typeof value === 'object' && 'version' in value
}

/**
 * Throws for {@link CameraController} state that cannot be converted.
 */
export function validateNativeCameraState(state: CameraControllerState): void {
  if (!state || !Array.isArray(state.streamManagements)) {
    throw new Error('Invalid camera stream management list')
  }
  const ids = new Set<number>()
  for (const slot of state.streamManagements) {
    if (!slot || !Number.isInteger(slot.id) || slot.id < 0 || typeof slot.active !== 'boolean' || ids.has(slot.id)) {
      throw new Error('Invalid camera stream management state')
    }
    ids.add(slot.id)
  }
  const recording = state.recordingManagement
  if (recording) {
    if (!recording.configurationHash || recording.configurationHash.algorithm !== 'sha256'
      || typeof recording.configurationHash.hash !== 'string'
      || (recording.selectedConfiguration !== undefined && typeof recording.selectedConfiguration !== 'string')) {
      throw new Error('Invalid camera recording configuration')
    }
    for (const key of [
      'recordingActive',
      'recordingAudioActive',
      'homeKitCameraActive',
      'eventSnapshotsActive',
      'periodicSnapshotsActive',
    ] as const) {
      if (typeof recording[key] !== 'boolean') {
        throw new TypeError(`Invalid camera recording state ${key}`)
      }
    }
  }
}

/**
 * Converts a {@link CameraController}'s saved state for a camera that moves to the modern
 * camera services.
 *
 * @param state - The saved state of the CameraController.
 * @param defaults - The modern camera's state before the move.
 * @param slots - How many RTP stream management services the camera had.
 */
export function nativeToModernCameraState(state: CameraControllerState, defaults: ModernCameraControllerState, slots: number): ModernCameraControllerState {
  validateNativeCameraState(state)
  return {
    ...defaults,
    operatingMode: {
      homeKitCameraActive: state.recordingManagement?.homeKitCameraActive ?? true,
      // the CameraController saves only the stream slots that are not active, so a slot left out was active
      streamingEnabled: state.streamManagements.some(slot => slot.active) || state.streamManagements.length < Math.max(slots, 1),
    },
    recording: {
      ...defaults.recording,
      recordingActive: state.recordingManagement?.recordingActive ?? false,
      recordingAudioActive: state.recordingManagement?.recordingAudioActive ?? false,
    },
  }
}

/**
 * Converts the modern camera's saved state for a camera that moves back to a {@link CameraController}.
 */
export function modernToNativeCameraState(state: ModernCameraControllerState, defaults: CameraControllerState): CameraControllerState {
  // without recording, the stream management services' Active is the only gate on viewing and snapshots
  const active = state.operatingMode.streamingEnabled && (state.rtp.streamingEnabled || state.webrtc.streamingEnabled)
    && (defaults.recordingManagement !== undefined || state.operatingMode.homeKitCameraActive)
  return {
    streamManagements: defaults.streamManagements.map(slot => ({ id: slot.id, active })),
    ...(defaults.recordingManagement
      ? {
          recordingManagement: {
            ...defaults.recordingManagement,
            homeKitCameraActive: state.operatingMode.homeKitCameraActive,
            recordingActive: state.recording.recordingActive,
            recordingAudioActive: state.recording.recordingAudioActive,
          },
        }
      : {}),
  }
}

/**
 * Links `service` to `targets`, and unlinks the services in `previous` that are no longer among them. Its links to
 * any other service are kept.
 */
export function reconcileCameraLinks(service: Service, targets: Service[], previous: Service[]): void {
  for (const linked of [...service.linkedServices]) {
    if (previous.includes(linked) && !targets.includes(linked)) {
      service.removeLinkedService(linked)
    }
  }
  for (const target of targets) {
    service.addLinkedService(target)
  }
}

/**
 * Throws for modern camera state that cannot be restored.
 */
export function validateModernCameraState(value: unknown): asserts value is ModernCameraControllerState {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid modern camera state')
  }
  const state = value as ModernCameraControllerState
  if (state.version !== 1 || !state.source || !isValid(state.source.sensorUUID)
    || !Number.isInteger(state.source.width) || state.source.width < 1 || state.source.width > 65535
    || !Number.isInteger(state.source.height) || state.source.height < 1 || state.source.height > 65535
    || !state.operatingMode || typeof state.operatingMode.homeKitCameraActive !== 'boolean'
    || typeof state.operatingMode.streamingEnabled !== 'boolean'
    || !state.rtp || typeof state.rtp.streamingEnabled !== 'boolean'
    || !state.webrtc || typeof state.webrtc.streamingEnabled !== 'boolean') {
    throw new Error('Invalid modern camera preferences or source')
  }
  if (state.zones !== undefined) {
    if (!state.zones || typeof state.zones.active !== 'boolean'
      || (state.zones.configuration !== undefined && typeof state.zones.configuration !== 'string')) {
      throw new Error('Invalid modern zone state')
    }
    if (state.zones.configuration !== undefined) {
      validateCameraZones(decodeCameraZones(Buffer.from(state.zones.configuration, 'base64')), state.source)
    }
  }
  validateModernRecordingState(state.recording)
}
