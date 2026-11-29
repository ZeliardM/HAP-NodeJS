import type { ModernCameraZones } from './ModernCameraOptions.js'

import { describe, expect, it, vi } from 'vitest'

import { modernCameraOptions } from '../../../test-utils/modernCamera.js'
import { Characteristic } from '../../Characteristic.js'
import { HAPStatus } from '../../HAPServer.js'
import { Service } from '../../Service.js'
import { generate } from '../../util/uuid.js'
import { ModernZoneApplicationMethod } from './ModernCameraOptions.js'
import { encodeCameraZones } from './ModernCameraTLV.js'
import { ModernMotionManagement } from './ModernMotionManagement.js'

function fixture(): { manager: ModernMotionManagement, options: ReturnType<typeof modernCameraOptions>, motion: Service } {
  const options = modernCameraOptions()
  options.zones = {
    delegate: {
      updateZonesConfiguration: vi.fn(),
      updateZonesActive: vi.fn(),
    },
  }
  const motion = new Service.MotionSensor('Motion', '')
  return {
    options,
    motion,
    manager: new ModernMotionManagement(options.imagingSensor, options, motion, true),
  }
}
const empty = (): ModernCameraZones => ({ version: 2, zones: [] })

describe('modernMotionManagement', () => {
  it('should fail a read before zones are set, keep an empty zone list, and pass an unchanged value on once', async () => {
    const { manager, options } = fixture()
    const config = manager.service!.getCharacteristic(Characteristic.CameraZones)
    await expect(config.handleGetRequest()).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    const wire = encodeCameraZones(empty()).toString('base64')
    await config.handleSetRequest(wire)
    await config.handleSetRequest(wire)
    expect(await config.handleGetRequest()).toBe(wire)
    expect(options.zones!.delegate.updateZonesConfiguration).toHaveBeenCalledTimes(1)
    expect(options.zones!.delegate.updateZonesConfiguration).toHaveBeenCalledWith(empty())
    await manager.service!.getCharacteristic(Characteristic.Active).handleSetRequest(true)
    await manager.service!.getCharacteristic(Characteristic.Active).handleSetRequest(false)
    expect(manager.serialize()).toEqual({ active: false, configuration: wire })
    manager.destroy()
  })

  it('should keep Active independent of the configuration, and keep accepted geometry on an invalid write', async () => {
    const { manager, options } = fixture()
    const active = manager.service!.getCharacteristic(Characteristic.Active)
    await active.handleSetRequest(true)
    expect(options.zones!.delegate.updateZonesActive).toHaveBeenCalledWith(true)
    const zones = manager.service!.getCharacteristic(Characteristic.CameraZones)
    const wire = encodeCameraZones(empty()).toString('base64')
    await zones.handleSetRequest(wire)
    for (const invalid of ['', 'AQEC', 'AQID']) {
      await expect(zones.handleSetRequest(invalid)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      expect(await zones.handleGetRequest()).toBe(wire)
    }
    manager.destroy()
  })

  it('should check bounds against the declared plane and keep nonconvex geometry', async () => {
    const { manager, options } = fixture()
    const config: ModernCameraZones = {
      version: 2,
      zones: [
        {
          method: ModernZoneApplicationMethod.INVERTED,
          polygons: [
            {
              identifier: generate('zone'),
              vertices: [
                { x: 0, y: 0 },
                { x: 1920, y: 0 },
                { x: 900, y: 500 },
                { x: 0, y: 1080 },
                { x: 0, y: 0 },
              ],
            },
          ],
        },
      ],
    }
    const wire = encodeCameraZones(config).toString('base64')
    await manager.service!.getCharacteristic(Characteristic.CameraZones).handleSetRequest(wire)
    expect(options.zones!.delegate.updateZonesConfiguration).toHaveBeenCalledWith(config)
    config.zones[0].polygons[0].vertices[1].x = 1921
    await expect(manager.service!.getCharacteristic(Characteristic.CameraZones).handleSetRequest(encodeCameraZones(config).toString('base64')))
      .rejects
      .toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
    expect(manager.serialize()!.configuration).toBe(wire)
    manager.destroy()
  })

  it('should restore the configuration before activation, and notify inactive before invalidating it on reset', () => {
    const { manager, options } = fixture()
    const order: unknown[] = []
    options.zones!.delegate.updateZonesConfiguration = (value) => {
      order.push(value)
    }
    options.zones!.delegate.updateZonesActive = (value) => {
      order.push(value)
    }
    manager.deserialize({
      active: true,
      configuration: encodeCameraZones(empty()).toString('base64'),
    },
    { sensorUUID: options.imagingSensor.sensorUUID, ...options.imagingSensor.dimensions })
    expect(order).toEqual([
      empty(),
      true,
    ])
    order.length = 0
    manager.handleFactoryReset()
    expect(order).toEqual([false, undefined])
    expect(manager.serialize()).toEqual({ active: false })
    manager.destroy()
  })

  it('should leave the characteristics on a supplied Motion Sensor, and remove them from its own when not configured', () => {
    const options = modernCameraOptions()
    const motion = new Service.MotionSensor('Motion', '')
    motion.getCharacteristic(Characteristic.MotionEnabled)
    motion.getCharacteristic(Characteristic.ContributingSensors)
    const supplied = new ModernMotionManagement(options.imagingSensor, options, motion, false)
    expect(motion.testCharacteristic(Characteristic.MotionEnabled)).toBe(true)
    supplied.destroy()
    const created = new ModernMotionManagement(options.imagingSensor, options, motion, true)
    expect(motion.testCharacteristic(Characteristic.MotionEnabled)).toBe(false)
    expect(motion.testCharacteristic(Characteristic.ContributingSensors)).toBe(false)
    created.destroy()
  })
})
