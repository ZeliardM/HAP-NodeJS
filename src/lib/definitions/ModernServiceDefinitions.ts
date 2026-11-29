// The modern camera services from Apple's HomeKit Secure Video Open Source Compatibility
// Guide. Not generated: the metadata the generator reads does not have them

import { Characteristic } from '../Characteristic.js'
import { Service } from '../Service.js'

// named apart from Characteristic.CameraCapabilities, which carries the same Apple name
/**
 * Service "Camera Capabilities"
 */
export class CameraCapabilitiesManagement extends Service {
  public static readonly UUID: string = '00008010-0000-1000-8000-0026BB765291'

  constructor(displayName?: string, subtype?: string) {
    super(displayName, CameraCapabilitiesManagement.UUID, subtype)

    // Required Characteristics
    this.addCharacteristic(Characteristic.Version)
    this.addCharacteristic(Characteristic.CameraCapabilities)

    // Optional Characteristics
    this.addOptionalCharacteristic(Characteristic.ManuallyDisabled)
  }
}
Service.CameraCapabilitiesManagement = CameraCapabilitiesManagement

/**
 * Service "Camera Global Operating Mode"
 */
export class CameraGlobalOperatingMode extends Service {
  public static readonly UUID: string = '00008032-0000-1000-8000-0026BB765291'

  constructor(displayName?: string, subtype?: string) {
    super(displayName, CameraGlobalOperatingMode.UUID, subtype)

    // Required Characteristics
    this.addCharacteristic(Characteristic.HomeKitCameraActive)
    this.addCharacteristic(Characteristic.StreamingEnabled)
    this.addCharacteristic(Characteristic.CameraOperatingModeIndicator)

    // Optional Characteristics
    this.addOptionalCharacteristic(Characteristic.ManuallyDisabled)
    this.addOptionalCharacteristic(Characteristic.NightVision)
    this.addOptionalCharacteristic(Characteristic.ThirdPartyCameraActive)
  }
}
Service.CameraGlobalOperatingMode = CameraGlobalOperatingMode

/**
 * Service "Camera Motion Zones"
 */
export class CameraMotionZones extends Service {
  public static readonly UUID: string = '00008021-0000-1000-8000-0026BB765291'

  constructor(displayName?: string, subtype?: string) {
    super(displayName, CameraMotionZones.UUID, subtype)

    // Required Characteristics
    this.addCharacteristic(Characteristic.Version)
    this.addCharacteristic(Characteristic.Active)
    this.addCharacteristic(Characteristic.CameraZones)
  }
}
Service.CameraMotionZones = CameraMotionZones

/**
 * Service "Camera Buffer Management"
 */
export class CameraBufferManagement extends Service {
  public static readonly UUID: string = '00008000-0000-1000-8000-0026BB765291'

  constructor(displayName?: string, subtype?: string) {
    super(displayName, CameraBufferManagement.UUID, subtype)

    // Required Characteristics
    this.addCharacteristic(Characteristic.BufferUploadCommand)
    this.addCharacteristic(Characteristic.BufferActivityCommand)
    this.addCharacteristic(Characteristic.BufferEventCommand)
    this.addCharacteristic(Characteristic.BufferEventSequenceNumber)
    this.addCharacteristic(Characteristic.CameraRecordingPublishingPoint)
  }
}
Service.CameraBufferManagement = CameraBufferManagement

/**
 * Service "Camera Multi-Tier RTP Stream Management"
 */
export class CameraMultiTierRTPStreamManagement extends Service {
  public static readonly UUID: string = '00008031-0000-1000-8000-0026BB765291'

  constructor(displayName?: string, subtype?: string) {
    super(displayName, CameraMultiTierRTPStreamManagement.UUID, subtype)

    // Required Characteristics
    this.addCharacteristic(Characteristic.StreamingEnabled)
    this.addCharacteristic(Characteristic.StatusActive)
    this.addCharacteristic(Characteristic.SupportedVideoStreamTiers)
    this.addCharacteristic(Characteristic.SupportedAudioStreamTiers)
    this.addCharacteristic(Characteristic.SupportedRTPConfiguration)
    this.addCharacteristic(Characteristic.SetupEndpoints)
    this.addCharacteristic(Characteristic.RTPStreamingControl)
    this.addCharacteristic(Characteristic.SensorUUID)
  }
}
Service.CameraMultiTierRTPStreamManagement = CameraMultiTierRTPStreamManagement

/**
 * Service "Camera WebRTC Stream Management"
 */
export class CameraWebRTCStreamManagement extends Service {
  public static readonly UUID: string = '00008033-0000-1000-8000-0026BB765291'

  constructor(displayName?: string, subtype?: string) {
    super(displayName, CameraWebRTCStreamManagement.UUID, subtype)

    // Required Characteristics
    this.addCharacteristic(Characteristic.WebRTCSolicitOffer)
    this.addCharacteristic(Characteristic.WebRTCProvideAnswer)
    this.addCharacteristic(Characteristic.WebRTCStreamingControl)
    this.addCharacteristic(Characteristic.WebRTCNumberOfActiveSessions)
    this.addCharacteristic(Characteristic.WebRTCReoffer)
    this.addCharacteristic(Characteristic.WebRTCUpdateSession)
    this.addCharacteristic(Characteristic.WebRTCSupportedVideoStreamTiers)
    this.addCharacteristic(Characteristic.WebRTCSupportedAudioStreamTiers)
    this.addCharacteristic(Characteristic.StreamingEnabled)
    this.addCharacteristic(Characteristic.SensorUUID)
  }
}
Service.CameraWebRTCStreamManagement = CameraWebRTCStreamManagement

/**
 * Service "Camera Key Management"
 */
export class CameraKeyManagement extends Service {
  public static readonly UUID: string = '00008050-0000-1000-8000-0026BB765291'

  constructor(displayName?: string, subtype?: string) {
    super(displayName, CameraKeyManagement.UUID, subtype)

    // Required Characteristics
    this.addCharacteristic(Characteristic.CameraKey)
    this.addCharacteristic(Characteristic.CameraKeyID)
  }
}
Service.CameraKeyManagement = CameraKeyManagement

/**
 * Service "Camera Client Certificate Management"
 */
export class CameraClientCertificateManagement extends Service {
  public static readonly UUID: string = '00008080-0000-1000-8000-0026BB765291'

  constructor(displayName?: string, subtype?: string) {
    super(displayName, CameraClientCertificateManagement.UUID, subtype)

    // Required Characteristics
    this.addCharacteristic(Characteristic.CameraClientCSR)
    this.addCharacteristic(Characteristic.CameraClientCertificate)
    this.addCharacteristic(Characteristic.CameraClientCertificateStatus)
  }
}
Service.CameraClientCertificateManagement = CameraClientCertificateManagement
