import type { CharacteristicValue } from '../../../types.js'
import type { StateChangeDelegate } from '../../controller/Controller.js'
import type { ModernCameraControllerOptions, ModernCameraZones, ModernContributingSensors, ModernImagingSensor } from './ModernCameraOptions.js'

import { Buffer } from 'node:buffer'

import { Access, Characteristic, CharacteristicEventTypes } from '../../Characteristic.js'
import { HAPStatus } from '../../HAPServer.js'
import { Service } from '../../Service.js'
import { HapStatusError } from '../../util/hapStatusError.js'
import { decodeCameraZones, encodeContributingSensors, validateCameraZones } from './ModernCameraTLV.js'

/**
 * The motion zones as the camera's stored state keeps them.
 *
 * @group Camera
 */
export interface ModernZonesState { active: boolean, configuration?: string }

/**
 * The optional Motion Sensor characteristics and the parsed zone state. It creates no Motion Sensor and handles
 * no media.
 */
export class ModernMotionManagement {
  /**
   * The Camera Motion Zones service, when zones were configured.
   */
  readonly service?: Service
  private configuration?: string
  private stateChangeDelegate?: StateChangeDelegate
  private readonly activeListener?: () => void

  constructor(private readonly sensor: ModernImagingSensor, private readonly options: ModernCameraControllerOptions,
    private readonly motionService?: Service, ownedMotion = false, service?: Service) {
    for (const [characteristic, enabled] of [
      [Characteristic.MotionEnabled, options.motion?.exposeMotionEnabled],
      [Characteristic.ContributingSensors, options.motion?.exposeContributingSensors],
    ] as const) {
      if (enabled && motionService) {
        motionService.getCharacteristic(characteristic)
      } else if (ownedMotion && motionService?.testCharacteristic(characteristic)) {
        motionService.removeCharacteristic(motionService.getCharacteristic(characteristic))
      }
    }
    if (motionService?.testCharacteristic(Characteristic.ContributingSensors)) {
      motionService.getCharacteristic(Characteristic.ContributingSensors).persistValue = false
    }
    if (options.zones) {
      this.service = service ?? new Service.CameraMotionZones()
      // the version Apple's guide gives the Camera Motion Zones service
      this.service.setCharacteristic(Characteristic.Version, '17.99')
      const zones = this.service.getCharacteristic(Characteristic.CameraZones)
      zones.persistValue = false
      zones.onGet(() => {
        if (this.configuration === undefined) {
          throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        }
        return this.configuration
      }).onSet(value => this.setConfiguration(value))
      const active = this.service.getCharacteristic(Characteristic.Active)
      active.updateValue(false)
      active.setProps({
        adminOnlyAccess: [Access.WRITE],
      })
      this.activeListener = () => this.stateChangeDelegate?.()
      active.on(CharacteristicEventTypes.CHANGE, this.activeListener)
      active.onSet((value) => {
        if (!!active.value !== !!value) {
          options.zones!.delegate.updateZonesActive(!!value)
        }
      })
    }
  }

  private setConfiguration(value: CharacteristicValue): void {
    if (typeof value !== 'string') {
      throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST)
    }
    let parsed: ModernCameraZones
    try {
      parsed = decodeCameraZones(Buffer.from(value, 'base64'))
      validateCameraZones(parsed, this.sensor.dimensions)
    } catch (error) {
      throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST)
    }
    if (this.configuration !== value) {
      this.configuration = value
      this.stateChangeDelegate?.()
      this.options.zones!.delegate.updateZonesConfiguration(parsed)
    }
  }

  /**
   * Updates the Contributing Sensors characteristic, when it is exposed.
   */
  setContributingSensors(sensorUUIDs: ModernContributingSensors): void {
    if (this.options.motion?.exposeContributingSensors && this.motionService?.testCharacteristic(Characteristic.ContributingSensors)) {
      this.motionService.updateCharacteristic(Characteristic.ContributingSensors, encodeContributingSensors(sensorUUIDs).toString('base64'))
    }
  }

  /**
   * @private
   */
  serialize(): ModernZonesState | undefined {
    if (!this.service) {
      return undefined
    }
    return {
      active: !!this.service.getCharacteristic(Characteristic.Active).value,
      ...(this.configuration !== undefined
        ? { configuration: this.configuration }
        : {}),
    }
  }

  /**
   * @private
   */
  deserialize(state: ModernZonesState | undefined, savedSource: { sensorUUID: string, width: number, height: number }): void {
    if (!this.service || !state) {
      return
    }
    this.configuration = state.configuration
    const samePlane = savedSource.sensorUUID.toLowerCase() === this.sensor.sensorUUID.toLowerCase()
      && savedSource.width === this.sensor.dimensions.width && savedSource.height === this.sensor.dimensions.height
    if (!samePlane) {
      this.configuration = undefined
    }
    this.service.getCharacteristic(Characteristic.CameraZones).updateValue(this.configuration ?? '')
    this.service.updateCharacteristic(Characteristic.Active, state.active)
    try {
      if (state.configuration !== undefined) {
        this.options.zones!.delegate.updateZonesConfiguration(this.configuration === undefined
          ? undefined
          : decodeCameraZones(Buffer.from(this.configuration, 'base64')))
      }
      if (state.active) {
        this.options.zones!.delegate.updateZonesActive(true)
      }
    } catch (error) {
      console.error(`Failed to initialize modern camera zones from persistent storage: ${error.stack}`)
    }
  }

  /**
   * @private
   */
  setupStateChangeDelegate(delegate?: StateChangeDelegate): void {
    this.stateChangeDelegate = delegate
  }

  handleFactoryReset(): void {
    if (!this.service) {
      return
    }
    this.configuration = undefined
    this.service.updateCharacteristic(Characteristic.Active, false)
    this.service.updateCharacteristic(Characteristic.CameraZones, '')
    try {
      this.options.zones!.delegate.updateZonesActive(false)
      this.options.zones!.delegate.updateZonesConfiguration(undefined)
    } catch (error) {
      console.error(`Failed to reset modern camera zones: ${error.stack}`)
    }
    this.stateChangeDelegate?.()
  }

  destroy(): void {
    this.stateChangeDelegate = undefined
    if (this.service) {
      const active = this.service.getCharacteristic(Characteristic.Active)
      if (this.activeListener) {
        active.removeListener(CharacteristicEventTypes.CHANGE, this.activeListener)
      }
      active.removeOnSet()
      this.service.getCharacteristic(Characteristic.CameraZones).removeOnGet().removeOnSet()
    }
  }
}
