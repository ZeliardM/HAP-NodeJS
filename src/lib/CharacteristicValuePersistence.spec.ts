import { Buffer } from 'node:buffer'

import { describe, expect, it } from 'vitest'

import { modernCameraOptions } from '../test-utils/modernCamera.js'
import { Accessory } from './Accessory.js'
import { Characteristic, Formats, Perms } from './Characteristic.js'
import { ModernCameraController } from './controller/ModernCameraController.js'
import { Service } from './Service.js'
import { generate } from './util/uuid.js'

// persistValue only affects what is saved to disk, not the value served or its metadata
describe('characteristic value persistence', () => {
  it('should save values by default, and with persistValue false save none and discard the old one on restore', () => {
    const native = new Characteristic.SetupEndpoints()
    native.updateValue(Buffer.from('native setup').toString('base64'))
    expect(Characteristic.deserialize(Characteristic.serialize(native)).value).toBe(native.value)
    native.persistValue = false
    const json = Characteristic.serialize(native)
    expect(json.value).toBeNull()
    expect(json.valuePersisted).toBe(false)
    const restored = Characteristic.deserialize({
      ...json,
      value: Buffer.from('ignored old value').toString('base64'),
    })
    expect(restored.value).toBe('')
    expect(restored.persistValue).toBe(true)
    expect(Characteristic.serialize(restored).valuePersisted).toBeUndefined()
    expect(json.props).not.toHaveProperty('persistValue')
  })

  it('should exclude stale keys under the current definition, even without a saved marker', () => {
    const key = new Characteristic.CameraKey()
    key.updateValue(Buffer.from('synthetic raw key').toString('base64'))
    const json = {
      ...Characteristic.serialize(key),
      value: key.value,
    }
    delete json.valuePersisted
    const restored = Characteristic.deserialize(json)
    expect(restored.value).toBe('')
    expect(restored.persistValue).toBe(false)
  })

  it('should exclude required and optional service characteristics the same way', () => {
    const service = new Service('Cache', generate('cache-service'))
    const required = new Characteristic('Required', generate('required'), {
      format: Formats.STRING,
      perms: [Perms.PAIRED_READ],
    })
    const optional = new Characteristic('Optional', generate('optional'), {
      format: Formats.STRING,
      perms: [Perms.PAIRED_READ],
    })
    for (const value of [required, optional]) {
      value.persistValue = false
      value.updateValue('private fixture')
    }
    service.addCharacteristic(required)
    service.addOptionalCharacteristic(optional)
    const json = Service.serialize(service)
    expect(JSON.stringify(json)).not.toContain('private fixture')
    const restored = Service.deserialize(JSON.parse(JSON.stringify(json)))
    expect(restored.characteristics.find(c => c.UUID === required.UUID)!.value).toBeNull()
    expect(restored.optionalCharacteristics.find(c => c.UUID === optional.UUID)!.value).toBeNull()
  })

  it('should keep identities and preferences in a modern accessory\'s cache, without transient data', () => {
    const accessory = new Accessory('Camera', generate('modern-cache'))
    const controller = new ModernCameraController(modernCameraOptions())
    accessory.configureController(controller)
    const transient = [
      Characteristic.CameraKey,
      Characteristic.WebRTCSolicitOffer,
      Characteristic.WebRTCProvideAnswer,
      Characteristic.CameraClientCSR,
      Characteristic.CameraClientCertificate,
      Characteristic.CameraRecordingPublishingPoint,
      Characteristic.RTPStreamingControl,
      Characteristic.SetupEndpoints,
      Characteristic.SetupDataStreamTransport,
    ]
    const secrets: string[] = []
    for (const type of transient) {
      const service = accessory.services.find(s => s.testCharacteristic(type))!
      const value = Buffer.from(`synthetic-sensitive-${type.UUID}`).toString('base64')
      secrets.push(value)
      service.updateCharacteristic(type, value)
    }
    controller.cameraGlobalOperatingModeService!.updateCharacteristic(Characteristic.StreamingEnabled, false)
    const wire = JSON.stringify(Accessory.serialize(accessory))
    for (const value of secrets) {
      expect(wire).not.toContain(value)
    }
    const restored = Accessory.deserialize(JSON.parse(wire))
    const next = new ModernCameraController(modernCameraOptions())
    restored.configureController(next)
    next.deserialize(controller.serialize())
    expect(next.serialize().operatingMode.streamingEnabled).toBe(false)
    expect(restored.services.map(s => [s.UUID, s.subtype])).toEqual(accessory.services.map(s => [s.UUID, s.subtype]))
    accessory.removeController(controller)
    restored.removeController(next)
  })
})
