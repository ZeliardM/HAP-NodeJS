// The modern camera characteristics from Apple's HomeKit Secure Video Open Source Compatibility
// Guide. Not generated: the metadata the generator reads does not have them

import { Access, Characteristic, Formats, Perms } from '../Characteristic.js'

/**
 * Characteristic "Sensor UUID"
 */
export class SensorUUID extends Characteristic {
  public static readonly UUID: string = '0000805B-0000-1000-8000-0026BB765291'

  constructor() {
    super('Sensor UUID', SensorUUID.UUID, {
      format: Formats.DATA,
      perms: [Perms.PAIRED_READ],
    })
    this.value = this.getDefaultValue()
  }
}
Characteristic.SensorUUID = SensorUUID

/**
 * Characteristic "Motion Enabled"
 */
export class MotionEnabled extends Characteristic {
  public static readonly UUID: string = '00008087-0000-1000-8000-0026BB765291'

  constructor() {
    super('Motion Enabled', MotionEnabled.UUID, {
      format: Formats.BOOL,
      perms: [
        Perms.PAIRED_READ,
        Perms.PAIRED_WRITE,
        Perms.NOTIFY,
        Perms.TIMED_WRITE,
      ],
      adminOnlyAccess: [Access.WRITE],
    })
    this.value = this.getDefaultValue()
  }
}
Characteristic.MotionEnabled = MotionEnabled

/**
 * Characteristic "Supported Video Stream Tiers"
 */
export class SupportedVideoStreamTiers extends Characteristic {
  public static readonly UUID: string = '00008043-0000-1000-8000-0026BB765291'

  constructor() {
    super('Supported Video Stream Tiers', SupportedVideoStreamTiers.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.NOTIFY],
    })
    this.value = this.getDefaultValue()
  }
}
Characteristic.SupportedVideoStreamTiers = SupportedVideoStreamTiers

/**
 * Characteristic "Supported Audio Stream Tiers"
 */
export class SupportedAudioStreamTiers extends Characteristic {
  public static readonly UUID: string = '00008044-0000-1000-8000-0026BB765291'

  constructor() {
    super('Supported Audio Stream Tiers', SupportedAudioStreamTiers.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.NOTIFY],
    })
    this.value = this.getDefaultValue()
  }
}
Characteristic.SupportedAudioStreamTiers = SupportedAudioStreamTiers

/**
 * Characteristic "Camera Capabilities"
 */
export class CameraCapabilities extends Characteristic {
  public static readonly UUID: string = '00008011-0000-1000-8000-0026BB765291'

  constructor() {
    super('Camera Capabilities', CameraCapabilities.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ],
    })
    this.value = this.getDefaultValue()
  }
}
Characteristic.CameraCapabilities = CameraCapabilities

/**
 * Characteristic "Contributing Sensors"
 */
export class ContributingSensors extends Characteristic {
  public static readonly UUID: string = '00008086-0000-1000-8000-0026BB765291'

  constructor() {
    super('Contributing Sensors', ContributingSensors.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.NOTIFY],
    })
    this.value = this.getDefaultValue()
  }
}
Characteristic.ContributingSensors = ContributingSensors

/**
 * Characteristic "Camera Key"
 */
export class CameraKey extends Characteristic {
  public static readonly UUID: string = '00008051-0000-1000-8000-0026BB765291'

  constructor() {
    super('Camera Key', CameraKey.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_WRITE, Perms.TIMED_WRITE],
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.CameraKey = CameraKey

/**
 * Characteristic "Camera Key ID"
 */
export class CameraKeyID extends Characteristic {
  public static readonly UUID: string = '00008052-0000-1000-8000-0026BB765291'

  constructor() {
    super('Camera Key ID', CameraKeyID.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.NOTIFY],
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.CameraKeyID = CameraKeyID

/**
 * Characteristic "Buffer Upload Command"
 */
export class BufferUploadCommand extends Characteristic {
  public static readonly UUID: string = '00008013-0000-1000-8000-0026BB765291'

  constructor() {
    super('Buffer Upload Command', BufferUploadCommand.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.BufferUploadCommand = BufferUploadCommand

/**
 * Characteristic "Buffer Activity Command"
 */
export class BufferActivityCommand extends Characteristic {
  public static readonly UUID: string = '00008017-0000-1000-8000-0026BB765291'

  constructor() {
    super('Buffer Activity Command', BufferActivityCommand.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_WRITE],
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.BufferActivityCommand = BufferActivityCommand

/**
 * Characteristic "Buffer Event Command"
 */
export class BufferEventCommand extends Characteristic {
  public static readonly UUID: string = '00008014-0000-1000-8000-0026BB765291'

  constructor() {
    super('Buffer Event Command', BufferEventCommand.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.BufferEventCommand = BufferEventCommand

/**
 * Characteristic "Buffer Event Sequence Number"
 */
export class BufferEventSequenceNumber extends Characteristic {
  public static readonly UUID: string = '00008015-0000-1000-8000-0026BB765291'

  constructor() {
    super('Buffer Event Sequence Number', BufferEventSequenceNumber.UUID, {
      format: Formats.UINT32,
      perms: [Perms.PAIRED_READ, Perms.NOTIFY],
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.BufferEventSequenceNumber = BufferEventSequenceNumber

/**
 * Characteristic "Camera Recording Publishing Point"
 */
export class CameraRecordingPublishingPoint extends Characteristic {
  public static readonly UUID: string = '00008016-0000-1000-8000-0026BB765291'

  constructor() {
    super('Camera Recording Publishing Point', CameraRecordingPublishingPoint.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.CameraRecordingPublishingPoint = CameraRecordingPublishingPoint

/**
 * Characteristic "Camera Zones"
 */
export class CameraZones extends Characteristic {
  public static readonly UUID: string = '00008022-0000-1000-8000-0026BB765291'

  constructor() {
    super('Camera Zones', CameraZones.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.CameraZones = CameraZones

/**
 * Characteristic "Streaming Enabled"
 */
export class StreamingEnabled extends Characteristic {
  public static readonly UUID: string = '00008041-0000-1000-8000-0026BB765291'

  constructor() {
    super('Streaming Enabled', StreamingEnabled.UUID, {
      format: Formats.BOOL,
      perms: [
        Perms.PAIRED_READ,
        Perms.PAIRED_WRITE,
        Perms.NOTIFY,
        Perms.TIMED_WRITE,
      ],
      adminOnlyAccess: [Access.WRITE],
    })
    this.value = this.getDefaultValue()
  }
}
Characteristic.StreamingEnabled = StreamingEnabled

/**
 * Characteristic "RTP Streaming Control"
 */
export class RTPStreamingControl extends Characteristic {
  public static readonly UUID: string = '00008045-0000-1000-8000-0026BB765291'

  constructor() {
    super('RTP Streaming Control', RTPStreamingControl.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.RTPStreamingControl = RTPStreamingControl

/**
 * Characteristic "WebRTC Solicit Offer"
 */
export class WebRTCSolicitOffer extends Characteristic {
  public static readonly UUID: string = '00008053-0000-1000-8000-0026BB765291'

  constructor() {
    super('WebRTC Solicit Offer', WebRTCSolicitOffer.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.WebRTCSolicitOffer = WebRTCSolicitOffer

/**
 * Characteristic "WebRTC Provide Answer"
 */
export class WebRTCProvideAnswer extends Characteristic {
  public static readonly UUID: string = '00008054-0000-1000-8000-0026BB765291'

  constructor() {
    super('WebRTC Provide Answer', WebRTCProvideAnswer.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.WebRTCProvideAnswer = WebRTCProvideAnswer

/**
 * Characteristic "WebRTC Streaming Control"
 */
export class WebRTCStreamingControl extends Characteristic {
  public static readonly UUID: string = '00008056-0000-1000-8000-0026BB765291'

  constructor() {
    super('WebRTC Streaming Control', WebRTCStreamingControl.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.WebRTCStreamingControl = WebRTCStreamingControl

/**
 * Characteristic "WebRTC Number of Active Sessions"
 */
export class WebRTCNumberOfActiveSessions extends Characteristic {
  public static readonly UUID: string = '00008057-0000-1000-8000-0026BB765291'

  constructor() {
    super('WebRTC Number of Active Sessions', WebRTCNumberOfActiveSessions.UUID, {
      format: Formats.UINT8,
      perms: [Perms.PAIRED_READ, Perms.NOTIFY],
      minValue: 0,
      maxValue: 255,
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.WebRTCNumberOfActiveSessions = WebRTCNumberOfActiveSessions

/**
 * Characteristic "WebRTC Reoffer"
 */
export class WebRTCReoffer extends Characteristic {
  public static readonly UUID: string = '00008058-0000-1000-8000-0026BB765291'

  constructor() {
    super('WebRTC Reoffer', WebRTCReoffer.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.WebRTCReoffer = WebRTCReoffer

/**
 * Characteristic "WebRTC Update Session"
 */
export class WebRTCUpdateSession extends Characteristic {
  public static readonly UUID: string = '0000805C-0000-1000-8000-0026BB765291'

  constructor() {
    super('WebRTC Update Session', WebRTCUpdateSession.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.WebRTCUpdateSession = WebRTCUpdateSession

/**
 * Characteristic "WebRTC Supported Video Stream Tiers"
 */
export class WebRTCSupportedVideoStreamTiers extends Characteristic {
  public static readonly UUID: string = '00008059-0000-1000-8000-0026BB765291'

  constructor() {
    super('WebRTC Supported Video Stream Tiers', WebRTCSupportedVideoStreamTiers.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.NOTIFY],
    })
    this.value = this.getDefaultValue()
  }
}
Characteristic.WebRTCSupportedVideoStreamTiers = WebRTCSupportedVideoStreamTiers

/**
 * Characteristic "WebRTC Supported Audio Stream Tiers"
 */
export class WebRTCSupportedAudioStreamTiers extends Characteristic {
  public static readonly UUID: string = '0000805A-0000-1000-8000-0026BB765291'

  constructor() {
    super('WebRTC Supported Audio Stream Tiers', WebRTCSupportedAudioStreamTiers.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.NOTIFY],
    })
    this.value = this.getDefaultValue()
  }
}
Characteristic.WebRTCSupportedAudioStreamTiers = WebRTCSupportedAudioStreamTiers

/**
 * Characteristic "Camera Client CSR"
 */
export class CameraClientCSR extends Characteristic {
  public static readonly UUID: string = '00008081-0000-1000-8000-0026BB765291'

  constructor() {
    super('Camera Client CSR', CameraClientCSR.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.CameraClientCSR = CameraClientCSR

/**
 * Characteristic "Camera Client Certificate"
 */
export class CameraClientCertificate extends Characteristic {
  public static readonly UUID: string = '00008082-0000-1000-8000-0026BB765291'

  constructor() {
    super('Camera Client Certificate', CameraClientCertificate.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.TIMED_WRITE],
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.CameraClientCertificate = CameraClientCertificate

/**
 * Characteristic "Camera Client Certificate Status"
 */
export class CameraClientCertificateStatus extends Characteristic {
  public static readonly UUID: string = '00008083-0000-1000-8000-0026BB765291'

  constructor() {
    super('Camera Client Certificate Status', CameraClientCertificateStatus.UUID, {
      format: Formats.TLV8,
      perms: [Perms.PAIRED_READ, Perms.NOTIFY],
    })
    this.persistValue = false
    this.value = this.getDefaultValue()
  }
}
Characteristic.CameraClientCertificateStatus = CameraClientCertificateStatus
