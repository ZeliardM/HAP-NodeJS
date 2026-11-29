import { Buffer } from 'node:buffer'

import { describe, expect, it, vi } from 'vitest'

import { Access, Characteristic, Formats, Perms } from '../Characteristic.js'
import { Service } from '../Service.js'
import * as definitions from './ModernDefinitions.js'

const R = Perms.PAIRED_READ
const W = Perms.PAIRED_WRITE
const N = Perms.NOTIFY
const TW = Perms.TIMED_WRITE
const WR = Perms.WRITE_RESPONSE
const characteristicCases: Array<[string, string, Formats, Perms[], boolean?]> = [
  [
    'SensorUUID',
    '805B',
    Formats.DATA,
    [R],
  ],
  [
    'MotionEnabled',
    '8087',
    Formats.BOOL,
    [R, W, N, TW],
    true,
  ],
  [
    'SupportedVideoStreamTiers',
    '8043',
    Formats.TLV8,
    [R, N],
  ],
  [
    'SupportedAudioStreamTiers',
    '8044',
    Formats.TLV8,
    [R, N],
  ],
  [
    'CameraCapabilities',
    '8011',
    Formats.TLV8,
    [R],
  ],
  [
    'ContributingSensors',
    '8086',
    Formats.TLV8,
    [R, N],
  ],
  [
    'CameraKey',
    '8051',
    Formats.TLV8,
    [W, TW],
  ],
  [
    'CameraKeyID',
    '8052',
    Formats.TLV8,
    [R, N],
  ],
  [
    'BufferUploadCommand',
    '8013',
    Formats.TLV8,
    [R, W, WR],
  ],
  [
    'BufferActivityCommand',
    '8017',
    Formats.TLV8,
    [W],
  ],
  [
    'BufferEventCommand',
    '8014',
    Formats.TLV8,
    [R, W, WR],
  ],
  [
    'BufferEventSequenceNumber',
    '8015',
    Formats.UINT32,
    [R, N],
  ],
  [
    'CameraRecordingPublishingPoint',
    '8016',
    Formats.TLV8,
    [R, W],
  ],
  [
    'CameraZones',
    '8022',
    Formats.TLV8,
    [R, W],
  ],
  [
    'StreamingEnabled',
    '8041',
    Formats.BOOL,
    [R, W, N, TW],
    true,
  ],
  [
    'RTPStreamingControl',
    '8045',
    Formats.TLV8,
    [R, W, WR],
  ],
  [
    'WebRTCSolicitOffer',
    '8053',
    Formats.TLV8,
    [R, W, WR],
  ],
  [
    'WebRTCProvideAnswer',
    '8054',
    Formats.TLV8,
    [R, W, WR],
  ],
  [
    'WebRTCStreamingControl',
    '8056',
    Formats.TLV8,
    [R, W, WR],
  ],
  [
    'WebRTCNumberOfActiveSessions',
    '8057',
    Formats.UINT8,
    [R, N],
  ],
  [
    'WebRTCReoffer',
    '8058',
    Formats.TLV8,
    [R, W, WR],
  ],
  [
    'WebRTCUpdateSession',
    '805C',
    Formats.TLV8,
    [R, W, WR],
  ],
  [
    'WebRTCSupportedVideoStreamTiers',
    '8059',
    Formats.TLV8,
    [R, N],
  ],
  [
    'WebRTCSupportedAudioStreamTiers',
    '805A',
    Formats.TLV8,
    [R, N],
  ],
  [
    'CameraClientCSR',
    '8081',
    Formats.TLV8,
    [R, W, WR],
  ],
  [
    'CameraClientCertificate',
    '8082',
    Formats.TLV8,
    [R, W, TW],
  ],
  [
    'CameraClientCertificateStatus',
    '8083',
    Formats.TLV8,
    [R, N],
  ],
]
const serviceCases: Array<[string, string, string[], string[]]> = [
  [
    'CameraCapabilitiesManagement',
    '8010',
    ['Version', 'CameraCapabilities'],
    ['ManuallyDisabled'],
  ],
  [
    'CameraGlobalOperatingMode',
    '8032',
    ['HomeKitCameraActive', 'StreamingEnabled', 'CameraOperatingModeIndicator'],
    ['ManuallyDisabled', 'NightVision', 'ThirdPartyCameraActive'],
  ],
  [
    'CameraMotionZones',
    '8021',
    ['Version', 'Active', 'CameraZones'],
    [],
  ],
  [
    'CameraBufferManagement',
    '8000',
    [
      'BufferUploadCommand',
      'BufferActivityCommand',
      'BufferEventCommand',
      'BufferEventSequenceNumber',
      'CameraRecordingPublishingPoint',
    ],
    [],
  ],
  [
    'CameraMultiTierRTPStreamManagement',
    '8031',
    [
      'StreamingEnabled',
      'StatusActive',
      'SupportedVideoStreamTiers',
      'SupportedAudioStreamTiers',
      'SupportedRTPConfiguration',
      'SetupEndpoints',
      'RTPStreamingControl',
      'SensorUUID',
    ],
    [],
  ],
  [
    'CameraWebRTCStreamManagement',
    '8033',
    [
      'WebRTCSolicitOffer',
      'WebRTCProvideAnswer',
      'WebRTCStreamingControl',
      'WebRTCNumberOfActiveSessions',
      'WebRTCReoffer',
      'WebRTCUpdateSession',
      'WebRTCSupportedVideoStreamTiers',
      'WebRTCSupportedAudioStreamTiers',
      'StreamingEnabled',
      'SensorUUID',
    ],
    [],
  ],
  [
    'CameraKeyManagement',
    '8050',
    ['CameraKey', 'CameraKeyID'],
    [],
  ],
  [
    'CameraClientCertificateManagement',
    '8080',
    ['CameraClientCSR', 'CameraClientCertificate', 'CameraClientCertificateStatus'],
    [],
  ],
]

function characteristicConstructor(name: string): { new(): Characteristic, UUID: string } {
  return Characteristic[name as keyof typeof Characteristic] as { new(): Characteristic, UUID: string }
}

describe('modern guide definitions', () => {
  it('should register the modern definitions whenever the definitions entry loads', async () => {
    // characteristic and Service do not load definitions themselves; the entry does, in a fresh module graph too
    vi.resetModules()
    await import('./index.js')
    const { Characteristic: C } = await import('../Characteristic.js')
    const { Service: S } = await import('../Service.js')
    expect(new C.CameraKey()).toBeInstanceOf(C)
    expect(new S.CameraCapabilitiesManagement()).toBeInstanceOf(S)
  })

  it.each(characteristicCases.map(row => [
    row[0],
    row[1],
    row[2],
    row[3],
    row[4] ?? false,
  ] as const))(
    'should register %s with its exact wire metadata', (name, shortUUID, format, perms, admin) => {
      const Constructor = characteristicConstructor(name)
      expect(Constructor).toBe(definitions[name as keyof typeof definitions])
      const characteristic = new Constructor()
      expect(characteristic.UUID).toBe(`0000${shortUUID}-0000-1000-8000-0026BB765291`)
      expect(characteristic.props.format).toBe(format)
      expect(characteristic.props.perms).toEqual(perms)
      expect(characteristic.props.adminOnlyAccess ?? []).toEqual(admin
        ? [Access.WRITE]
        : [])
      const restored = Characteristic.deserialize(Characteristic.serialize(characteristic))
      expect(restored).toBeInstanceOf(Constructor)
      expect(restored.props).toEqual(characteristic.props)
    })

  it.each(serviceCases)('should publish %s with its required and optional shapes', (name, shortUUID, required, optional) => {
    const Constructor = Service[name as keyof typeof Service] as { new(): Service, UUID: string }
    expect(Constructor).toBe(definitions[name as keyof typeof definitions])
    const service = new Constructor()
    expect(service.UUID).toBe(`0000${shortUUID}-0000-1000-8000-0026BB765291`)
    expect(service.characteristics.map(characteristic => characteristic.UUID))
      .toEqual(required.map(value => characteristicConstructor(value).UUID))
    expect(service.optionalCharacteristics.map(characteristic => characteristic.UUID))
      .toEqual(optional.map(value => characteristicConstructor(value).UUID))
  })

  it('should share the existing characteristics\' formats and the Camera Recording Management service', () => {
    const mode = new Service.CameraGlobalOperatingMode()
    const indicator = mode.getCharacteristic(Characteristic.CameraOperatingModeIndicator)
    indicator.updateValue(true)
    expect(indicator.props.format).toBe(Formats.UINT8)
    expect(indicator.value).toBe(1)
    const disabled = new Characteristic.ManuallyDisabled()
    disabled.updateValue(true)
    expect(disabled.props.format).toBe(Formats.UINT8)
    expect(disabled.value).toBe(1)
    expect(new Characteristic.NightVision().props.format).toBe(Formats.BOOL)
    // the modern camera uses the existing Camera Recording Management service, without its recording configuration
    const recording = new Service.CameraRecordingManagement()
    expect(recording.characteristics.map(value => value.UUID)).toEqual([Characteristic.Active.UUID])
    expect(recording.testCharacteristic(Characteristic.SupportedCameraRecordingConfiguration)).toBe(false)
  })

  it('should not persist modern raw-key or command/readback values', () => {
    const service = new Service.CameraClientCertificateManagement()
    service.getCharacteristic(Characteristic.CameraClientCSR).updateValue(Buffer.from('synthetic CSR').toString('base64'))
    service.getCharacteristic(Characteristic.CameraClientCertificate).updateValue(Buffer.from('synthetic certificate').toString('base64'))
    const serialized = Service.serialize(service)
    expect(serialized.characteristics.every(value => value.value === null && value.valuePersisted === false)).toBe(true)
    const key = new Characteristic.CameraKey()
    key.updateValue(Buffer.from('synthetic recording key').toString('base64'))
    expect(Characteristic.serialize(key).value).toBeNull()
    expect(Characteristic.deserialize({
      ...Characteristic.serialize(key),
      value: 'old-cached-key',
    }).value).toBe('')
    const native = new Characteristic.SetupEndpoints()
    native.updateValue('bmF0aXZl')
    expect(Characteristic.serialize(native).value).toBe('bmF0aXZl')
  })
})
