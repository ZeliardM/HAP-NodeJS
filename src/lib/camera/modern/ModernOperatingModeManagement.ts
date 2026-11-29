import type { WithUUID } from '../../../types.js'
import type { StateChangeDelegate } from '../../controller/Controller.js'
import type { ModernCameraControllerOptions, ModernImagingSensor } from './ModernCameraOptions.js'

import { Access, Characteristic, CharacteristicEventTypes } from '../../Characteristic.js'
import { Service } from '../../Service.js'
import { encodeModernCameraCapabilities } from './ModernCameraTLV.js'

/**
 * The camera-wide preferences on the Camera Capabilities service. Applying them to the device is the
 * delegate's job.
 */
export class ModernOperatingModeManagement {
  /**
   * The Camera Capabilities service.
   */
  readonly capabilitiesService: Service
  /**
   * The Camera Global Operating Mode service.
   */
  readonly service: Service
  private stateChangeDelegate?: StateChangeDelegate
  private readonly subscriptions: Array<() => void> = []

  constructor(version: number, sensor: ModernImagingSensor,
    options: ModernCameraControllerOptions['operatingMode'],
    onChange: () => void, capabilitiesService?: Service, service?: Service) {
    this.capabilitiesService = capabilitiesService ?? new Service.CameraCapabilitiesManagement()
    this.service = service ?? new Service.CameraGlobalOperatingMode()
    // the version Apple's guide gives the Camera Capabilities service
    this.capabilitiesService.setCharacteristic(Characteristic.Version, '17.99')
      .setCharacteristic(Characteristic.CameraCapabilities, encodeModernCameraCapabilities(version, sensor).toString('base64'))

    for (const characteristic of [Characteristic.HomeKitCameraActive, Characteristic.StreamingEnabled]) {
      const value = this.service.getCharacteristic(characteristic)
      value.updateValue(true)
      value.setProps({
        adminOnlyAccess: [Access.WRITE],
      })
      const listener = () => {
        onChange()
        this.stateChangeDelegate?.()
      }
      value.on(CharacteristicEventTypes.CHANGE, listener)
      this.subscriptions.push(() => value.removeListener(CharacteristicEventTypes.CHANGE, listener))
    }
    // required presence does not install competing indicator hardware handlers
    this.service.getCharacteristic(Characteristic.CameraOperatingModeIndicator)
    this.optional(this.service, Characteristic.NightVision, !!options?.exposeNightVision)
    this.optional(this.service, Characteristic.ThirdPartyCameraActive, !!options?.exposeThirdPartyCameraActive)
    this.optional(this.service, Characteristic.ManuallyDisabled, !!options?.exposeManuallyDisabled)
    this.optional(this.capabilitiesService, Characteristic.ManuallyDisabled, !!options?.exposeManuallyDisabled)
    if (options?.exposeManuallyDisabled) {
      const report = this.service.getCharacteristic(Characteristic.ManuallyDisabled)
      const mirror = () => {
        this.capabilitiesService.updateCharacteristic(Characteristic.ManuallyDisabled, report.value)
        onChange()
      }
      report.on(CharacteristicEventTypes.CHANGE, mirror)
      this.subscriptions.push(() => report.removeListener(CharacteristicEventTypes.CHANGE, mirror))
      mirror()
    }
  }

  private optional(service: Service, characteristic: WithUUID<new () => Characteristic>, enabled: boolean): void {
    if (enabled) {
      service.getCharacteristic(characteristic)
    } else {
      const present = service.characteristics.find(value => value.UUID === characteristic.UUID)
      if (present) {
        service.removeCharacteristic(present)
      }
    }
  }

  /**
   * Whether HomeKit Camera Active is on.
   */
  isCameraActive(): boolean {
    return !!this.service.getCharacteristic(Characteristic.HomeKitCameraActive).value
  }

  /**
   * Whether the camera may stream, which it may while it is active, streaming is enabled and
   * it is not manually disabled.
   */
  isStreamingAllowed(): boolean {
    return this.isCameraActive()
      && !!this.service.getCharacteristic(Characteristic.StreamingEnabled).value
      && !(this.service.testCharacteristic(Characteristic.ManuallyDisabled)
        && this.service.getCharacteristic(Characteristic.ManuallyDisabled).value)
  }

  /**
   * @private
   */
  serialize(): { homeKitCameraActive: boolean, streamingEnabled: boolean } {
    return {
      homeKitCameraActive: this.isCameraActive(),
      streamingEnabled: !!this.service.getCharacteristic(Characteristic.StreamingEnabled).value,
    }
  }

  /**
   * @private
   */
  deserialize(state: { homeKitCameraActive: boolean, streamingEnabled: boolean }): void {
    this.service.updateCharacteristic(Characteristic.HomeKitCameraActive, state.homeKitCameraActive)
    this.service.updateCharacteristic(Characteristic.StreamingEnabled, state.streamingEnabled)
  }

  /**
   * @private
   */
  setupStateChangeDelegate(delegate?: StateChangeDelegate): void {
    this.stateChangeDelegate = delegate
  }

  handleFactoryReset(): void {
    this.deserialize({ homeKitCameraActive: true, streamingEnabled: true })
  }

  destroy(): void {
    this.stateChangeDelegate = undefined
    for (const unsubscribe of this.subscriptions) {
      unsubscribe()
    }
    this.subscriptions.length = 0
  }
}
