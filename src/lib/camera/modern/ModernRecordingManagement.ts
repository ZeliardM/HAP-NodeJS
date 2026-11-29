import type { CharacteristicValue } from '../../../types.js'
import type { StateChangeDelegate, StateSaveDelegate } from '../../controller/Controller.js'
import type {
  CameraBufferManagement,
  CameraClientCertificateManagement,
  CameraKeyManagement,
  CameraRecordingManagement,
  DataStreamTransportManagement,
} from '../../definitions/index.js'
import type {
  ModernImagingSensor,
  ModernRecordingEvent,
  ModernRecordingMediaDelegate,
  ModernRecordingOptions,
  ModernSnapshotRequest,
  ModernUploadCommandResult,
  ModernUploadResult,
} from './ModernCameraOptions.js'
import type { CameraBufferEvent, CameraRecordingPublishingPointValue, ClientCertificateWrite } from './ModernCameraTLV.js'
import type { ModernRecordingIdentity, ModernRecordingIdentityResult, ModernRecordingIdentityState } from './ModernRecordingIdentity.js'
import type { ModernRecordingCredentials, ModernRecordingTransport, ModernRecordingTransportOptions } from './ModernRecordingTransport.js'

import { Buffer } from 'node:buffer'
import { X509Certificate } from 'node:crypto'
import { EventEmitter } from 'node:events'

import createDebug from 'debug'

import { Access, Characteristic, CharacteristicEventTypes } from '../../Characteristic.js'
import { DataStreamManagement, HDSProtocolSpecificErrorReason } from '../../datastream/index.js'
import { HAPStatus } from '../../HAPServer.js'
import { Service } from '../../Service.js'
import { HapStatusError } from '../../util/hapStatusError.js'
import { NTP_SECOND } from '../../util/ntp.js'
import { ModernBufferEventType } from './ModernCameraOptions.js'
import {
  BufferEventCommandType,
  CameraBufferEventType,
  decodeBufferActivityCommand,
  decodeBufferEventCommand,
  decodeBufferUploadCommand,
  decodeCameraKey,
  decodeClientCertificate,
  decodeClientCSRRequest,
  decodePublishingPoint,
  encodeBufferEventResponse,
  encodeBufferUploadResponse,
  encodeCameraKeyID,
  encodeClientCertificateStatus,
  encodeClientCSRResponse,
  ModernBufferActivity,
} from './ModernCameraTLV.js'
import { ModernDataSendRouter } from './ModernDataSendRouter.js'
import { keyIDString } from './ModernRecordingCrypto.js'
import { ModernRecordingIdentityManagement, validateModernRecordingIdentityState } from './ModernRecordingIdentity.js'
import { describeSpan, describeTime, ModernRecordingLedgers } from './ModernRecordingLedgers.js'
import { ModernRecordingStreams } from './ModernRecordingStreams.js'
import { ModernRecordingUploads } from './ModernRecordingUploads.js'
import { ModernSnapshotTransport } from './ModernSnapshotTransport.js'

const debug = createDebug('HAP-NodeJS:ModernCamera:Recording')
const MAX_UINT64 = 0xFFFFFFFFFFFFFFFFn
const EVENT_LIMIT = 64

/**
 * The modern recording as the camera's stored state keeps it.
 *
 * @group Camera
 */
export interface ModernRecordingState extends ModernRecordingIdentityState {
  recordingActive: boolean
  recordingAudioActive: boolean
  publishingPoint?: string
  clientCertificate?: string
  nextEventSequence: string
}

/**
 * @private
 */
export function validateModernRecordingState(value: unknown): asserts value is ModernRecordingState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid modern recording state')
  }
  const state = value as ModernRecordingState
  if (typeof state.recordingActive !== 'boolean' || typeof state.recordingAudioActive !== 'boolean'
    || typeof state.nextEventSequence !== 'string' || !/^[1-9]\d*$/.test(state.nextEventSequence)) {
    throw new Error('Invalid modern recording preferences or event sequence')
  }
  const next = BigInt(state.nextEventSequence)
  if (next > MAX_UINT64 + 1n) {
    throw new Error('Modern event sequence is out of range')
  }
  for (const [key, decode] of [
    ['publishingPoint', decodePublishingPoint],
    ['clientCertificate', decodeClientCertificate],
  ] as const) {
    const wire = state[key]
    if (wire !== undefined) {
      if (typeof wire !== 'string' || !wire.length) {
        throw new Error(`Invalid saved ${key}`)
      }
      decode(Buffer.from(wire, 'base64'))
    }
  }
  validateModernRecordingIdentityState(state)
}

/**
 * @private
 */
export interface CameraRecordingManagements {
  recordingManagement: CameraRecordingManagement
  bufferManagement: CameraBufferManagement
  keyManagement: CameraKeyManagement
  clientCertificateManagement: CameraClientCertificateManagement
  dataStreamTransportManagement: DataStreamTransportManagement
}

/**
 * @private
 */
export interface ModernRecordingRuntime {
  /**
   * The clock, in milliseconds since the epoch. Replaced in tests.
   */
  now?: () => number
  /**
   * How a publishing connection is opened. Replaced in tests.
   */
  open?: (url: URL, credentials: ModernRecordingCredentials, options?: ModernRecordingTransportOptions) => ModernRecordingTransport
  /**
   * How a retry waits. Replaced in tests.
   */
  wait?: (ms: number) => Promise<void>
}

// eslint-disable-next-line ts/no-unsafe-declaration-merging
export interface ModernRecordingManagement {
  /**
   * Emitted for each Buffer Upload command, as HAP applied or refused it.
   */
  on(event: 'upload-command', listener: (result: ModernUploadCommandResult) => void): this
  /**
   * Emitted when a clip's upload ended.
   */
  on(event: 'upload', listener: (result: ModernUploadResult) => void): this
  emit(event: 'upload-command', result: ModernUploadCommandResult): boolean
  emit(event: 'upload', result: ModernUploadResult): boolean
}

/**
 * Modern HomeKit recording, which covers the protocol, the camera's recording
 * identity, the hub's upload commands and the uploads. The camera's delegate
 * supplies media only, as its analysis stream and the fragments a clip is published from.
 *
 * @group Camera
 */
// eslint-disable-next-line ts/no-unsafe-declaration-merging
export class ModernRecordingManagement extends EventEmitter {
  readonly mediaDelegate: ModernRecordingMediaDelegate
  readonly recordingManagementService: CameraRecordingManagement
  readonly bufferManagementService: CameraBufferManagement
  readonly keyManagementService: CameraKeyManagement
  readonly clientCertificateService: CameraClientCertificateManagement
  readonly dataStreamManagement: DataStreamManagement

  private readonly router: ModernDataSendRouter
  private readonly snapshots: ModernSnapshotTransport
  private readonly ledgers: ModernRecordingLedgers
  private readonly analysis: ModernRecordingStreams
  private readonly uploads: ModernRecordingUploads
  private readonly identity: ModernRecordingIdentityManagement
  private readonly now: () => number
  private readonly sensorUUID: string
  /**
   * The camera as debug output names it, by its imaging sensor's name, else by the sensor's UUID.
   */
  private readonly cameraName: string
  private stateChangeDelegate?: StateChangeDelegate
  private stateSave?: StateSaveDelegate
  private recordingActive = false
  private recordingAudioActive = false
  private publishingPoint?: string
  private clientCertificate?: string
  private certificateNeedsUpdate?: boolean
  private nextEventSequence = 1n
  private events: CameraBufferEvent[] = []
  private uploadResponse = ''
  private eventResponse = ''
  private csrResponse = ''
  /**
   * Provisioning writes apply in order. A reset cannot wait for them, so it ends them instead.
   * One still queued, or one waiting on the uploads it cancels, is refused before it changes anything.
   */
  private provisioning: Promise<unknown> = Promise.resolve()
  private resets = 0
  private readonly onPreferenceChange = () => this.stateChangeDelegate?.()
  private motionDetected?: Characteristic
  private readonly onMotionChange = (change: { oldValue: CharacteristicValue | null, newValue: CharacteristicValue | null }) => {
    const active = change.newValue === true || change.newValue === 1
    // a repeated report is not a change of motion
    if (active === (change.oldValue === true || change.oldValue === 1)) {
      return
    }
    try {
      this.report({ type: ModernBufferEventType.MOTION, active })
    } catch (error) {
      debug('[%s] Motion event could not be queued: %s', this.cameraName, (error as Error).message)
    }
  }

  private readonly onAudioChange = (change: { newValue: CharacteristicValue | null }) => {
    const active = change.newValue === true || change.newValue === 1
    if (active !== this.recordingAudioActive) {
      this.recordingAudioActive = active
      this.mediaDelegate.updateRecordingAudioActive?.(active)
    }
  }

  constructor(
    options: ModernRecordingOptions,
    private readonly cameraActive: () => boolean,
    snapshot: (request: ModernSnapshotRequest) => Promise<Buffer>,
    sensor: Pick<ModernImagingSensor, 'sensorUUID' | 'name'>,
    services?: Partial<CameraRecordingManagements>,
    runtime: ModernRecordingRuntime = {},
  ) {
    super()
    this.sensorUUID = sensor.sensorUUID
    this.cameraName = sensor.name || sensor.sensorUUID
    this.mediaDelegate = options.media.delegate
    this.now = runtime.now ?? Date.now
    this.recordingManagementService = services?.recordingManagement ?? new Service.CameraRecordingManagement('', '')
    this.bufferManagementService = services?.bufferManagement ?? new Service.CameraBufferManagement('', '')
    this.keyManagementService = services?.keyManagement ?? new Service.CameraKeyManagement('', '')
    this.clientCertificateService = services?.clientCertificateManagement ?? new Service.CameraClientCertificateManagement('', '')
    this.dataStreamManagement = new DataStreamManagement(services?.dataStreamTransportManagement)
    this.dataStreamManagement.getService().getCharacteristic(Characteristic.SetupDataStreamTransport).persistValue = false
    this.identity = new ModernRecordingIdentityManagement(() => {
      if (this.stateSave === undefined) {
        throw new Error('The recording identity has no storage to be saved to')
      }
      this.stateSave()
    })
    this.ledgers = new ModernRecordingLedgers(message => this.log(message))
    this.router = new ModernDataSendRouter(this.dataStreamManagement)
    this.snapshots = new ModernSnapshotTransport(this.router, snapshot, cameraActive)
    this.analysis = new ModernRecordingStreams(this.router, this.mediaDelegate, this.ledgers, () => this.recordingActive, cameraActive,
      message => this.log(message))
    this.uploads = new ModernRecordingUploads({
      certificate: () => this.certificate(),
      delegate: this.mediaDelegate,
      identity: this.identity,
      ledgers: this.ledgers,
      now: this.now,
      ...(runtime.open === undefined
        ? {}
        : { open: runtime.open }),
      publishingPoint: () => this.point(),
      recordingActive: () => this.recordingActive,
      report: event => this.report(event),
      onCommand: result => this.emit('upload-command', result),
      onUpload: result => this.emit('upload', result),
      log: message => this.log(message),
      sensorUUID: this.sensorUUID,
      userAgent: options.userAgent,
      ...(runtime.wait === undefined
        ? {}
        : { wait: runtime.wait }),
    })
    this.recordingManagementService.addLinkedService(this.dataStreamManagement.getService())
    this.setupHandlers()
  }

  private setupHandlers(): void {
    this.recordingManagementService.getCharacteristic(Characteristic.Active)
      .updateValue(false)
      .onSet((value) => {
        if (!!value !== this.recordingActive) {
          this.recordingActive = !!value
          this.log(`Recording ${this.recordingActive ? 'allowed' : 'not allowed'} by the home hub`)
          this.mediaDelegate.updateRecordingActive(this.recordingActive)
        }
      })
      .setProps({
        adminOnlyAccess: [Access.WRITE],
      })
      .on(CharacteristicEventTypes.CHANGE, this.onPreferenceChange)
    this.recordingManagementService.getCharacteristic(Characteristic.RecordingAudioActive)
      .updateValue(false)
      .on(CharacteristicEventTypes.CHANGE, this.onPreferenceChange)
      .on(CharacteristicEventTypes.CHANGE, this.onAudioChange)

    this.bufferManagementService.getCharacteristic(Characteristic.BufferUploadCommand)
      .onGet(() => this.uploadResponse)
      .onSet(async (value) => {
        const request = this.parse(value, decodeBufferUploadCommand)
        const clipID = await this.uploads.handle(request)
        this.uploadResponse = encodeBufferUploadResponse(clipID).toString('base64')
        return this.uploadResponse
      })
    this.bufferManagementService.getCharacteristic(Characteristic.BufferActivityCommand)
      .onSet((value) => {
        const request = this.parse(value, decodeBufferActivityCommand)
        // information, not an instruction to capture. A Should Record span tells a
        // running upload how far its clip is confirmed. Nothing is refused
        const shouldRecord = Number(request.activity) === ModernBufferActivity.SHOULD_RECORD
        const ledger = shouldRecord
          ? this.ledgers.confirm(request.start, request.duration)
          : undefined
        this.uploads.wake()
        const end = request.start + (request.duration * NTP_SECOND) / 1000n
        this.log(`Activity ${shouldRecord ? 'should record' : 'should not record'} from ${describeTime(request.start)} for ${String(request.duration)} ms, `
          + `${ledger === undefined
            ? (shouldRecord ? 'on no stream this camera sent' : 'not applied')
            : describeSpan(ledger, request.start, end)}`)
        try {
          this.mediaDelegate.handleBufferActivity?.(request)
        } catch (error) {
          debug('[%s] Buffer Activity notification failed: %s', this.cameraName, (error as Error).stack ?? error)
        }
      })
    this.bufferManagementService.getCharacteristic(Characteristic.BufferEventCommand)
      .onGet(() => this.eventResponse)
      .onSet((value) => {
        const request = this.parse(value, decodeBufferEventCommand)
        let response: CameraBufferEvent[]
        if (request.command === BufferEventCommandType.QUERY) {
          response = this.events.filter(event => event.sequenceNumber >= request.sequenceNumber)
          if (request.limit !== undefined && request.limit > 0n) {
            const limit = request.limit < BigInt(response.length)
              ? Number(request.limit)
              : response.length
            response = response.slice(0, limit)
          }
        } else if (request.command === BufferEventCommandType.ACKNOWLEDGE) {
          this.events = this.events.filter(event => event.sequenceNumber > request.sequenceNumber)
          response = []
        } else {
          throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST)
        }
        this.eventResponse = encodeBufferEventResponse(response).toString('base64')
        return this.eventResponse
      })
    this.bufferManagementService.getCharacteristic(Characteristic.BufferEventSequenceNumber)
      .updateValue(0)
      .onGet(() => this.sequenceValue())
    this.bufferManagementService.getCharacteristic(Characteristic.CameraRecordingPublishingPoint)
      .onGet(() => this.publishingPoint ?? '')
      .onSet((value) => {
        const wire = this.wire(value)
        const point = wire.length
          ? this.parse(wire, decodePublishingPoint)
          : undefined
        return this.inOrder(async current => this.applyPublishingPoint(point, point ? wire : undefined, current))
      })
    this.keyManagementService.getCharacteristic(Characteristic.CameraKey)
      .onSet((value) => {
        const request = this.parse(value, decodeCameraKey)
        return this.inOrder(async () => {
          const keyID = this.identity.applyCameraKey(request)
          this.log(`Camera Key saved: ${String(request.key.length)} bytes, key number ${String(request.keyNumber)}, Key ID ${keyIDString(keyID)}`)
          this.keyManagementService.updateCharacteristic(Characteristic.CameraKeyID, encodeCameraKeyID(keyID).toString('base64'))
        })
      })
    this.keyManagementService.getCharacteristic(Characteristic.CameraKeyID)
      .onGet(() => {
        const keyID = this.identity.keyID
        if (keyID === undefined) {
          throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        }
        return encodeCameraKeyID(keyID).toString('base64')
      })
    this.clientCertificateService.getCharacteristic(Characteristic.CameraClientCSR)
      .onGet(() => this.csrResponse)
      .onSet((value) => {
        const nonce = this.parse(value, decodeClientCSRRequest)
        return this.inOrder(async () => {
          const result = this.identity.createCSR(nonce, this.sensorUUID)
          this.log(`Certificate request: nonce ${String(nonce.length)} bytes, request ${String(result.csr.length)} bytes, `
            + `nonce signature ${String(result.nonceSignature.length)} bytes`)
          this.refreshCertificateStatus()
          this.csrResponse = encodeClientCSRResponse(result).toString('base64')
          return this.csrResponse
        })
      })
    this.clientCertificateService.getCharacteristic(Characteristic.CameraClientCertificate)
      .onGet(() => this.clientCertificate ?? '')
      .onSet((value) => {
        const wire = this.wire(value)
        const certificate = wire.length
          ? this.parse(wire, decodeClientCertificate)
          : undefined
        return this.inOrder(async current => this.applyClientCertificate(certificate, certificate ? wire : undefined, current))
      })
    // answered when read rather than when built or restored, because until the accessory's
    // storage and any imported identity are in place, an answer would be a guess
    this.clientCertificateService.getCharacteristic(Characteristic.CameraClientCertificateStatus)
      .onGet(() => encodeClientCertificateStatus(this.needsCertificate()).toString('base64'))
    for (const service of [this.bufferManagementService, this.keyManagementService, this.clientCertificateService]) {
      for (const characteristic of service.characteristics) {
        characteristic.persistValue = false
      }
    }
  }

  /**
   * `undefined` when the hub cleared it, which it does while recording is off.
   */
  private async applyPublishingPoint(point: CameraRecordingPublishingPointValue | undefined, wire: string | undefined, current: () => void): Promise<void> {
    if (point !== undefined && (!URL.canParse(point.url) || new URL(point.url).protocol !== 'https:')) {
      throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST)
    }
    const previous = this.publishingPoint
    const uploadSessions = this.identity.uploadSessions
    if (this.point()?.url !== point?.url) {
      // revoke old transport work before numbering restarts
      this.publishingPoint = undefined
      await this.uploads.cancelAll('the publishing point changed', true)
      current()
    }
    this.identity.setDestination(point?.url)
    this.publishingPoint = wire
    this.commit(() => {
      this.publishingPoint = previous
      this.identity.uploadSessions = uploadSessions
    })
    if (point === undefined) {
      this.log('The hub cleared the publishing point')
      return
    }
    const url = new URL(point.url)
    // the origin only, as the path or query may carry the upload's token
    const cas = point.serverCACertificates.map(describeCertificate).join('; ')
    this.log(`Publishing point ${url.origin}, ${url.search === ''
      ? 'no query'
      : 'a query'}; `
      + `${String(point.serverCACertificates.length)} server CA(s)${cas === ''
        ? ''
        : `: ${cas}`}`)
  }

  /**
   * `undefined` when the hub cleared it, which it does while recording is off. A
   * cleared certificate is forgotten, so the camera asks for a new one.
   */
  private async applyClientCertificate(certificate: ClientCertificateWrite | undefined, wire: string | undefined, current: () => void): Promise<void> {
    if (certificate === undefined) {
      // forgotten before the running uploads are waited for, so no new one is admitted meanwhile
      const previous = this.clientCertificate
      this.clientCertificate = undefined
      await this.uploads.cancelAll('the client certificate was cleared', false)
      current()
      this.commit(() => {
        this.clientCertificate = previous
      })
      this.log('The hub cleared the client certificate')
      this.refreshCertificateStatus()
      return
    }
    const refusal = this.identity.certificateRefusal(certificate.clientCertificate, certificate.ca)
    this.log(`Client certificate ${refusal === undefined
      ? 'accepted'
      : `refused: ${refusal}`}; `
      + `certificate ${describeCertificate(certificate.clientCertificate)}; CA ${describeCertificate(certificate.ca)}`)
    if (refusal !== undefined) {
      this.refreshCertificateStatus()
      throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST)
    }
    const previous = this.clientCertificate
    this.clientCertificate = wire
    this.commit(() => {
      this.clientCertificate = previous
    })
    this.refreshCertificateStatus()
  }

  /**
   * Adopts the parts of a recording identity held elsewhere that this camera lacks,
   * so a camera moving between hosts or implementations keeps its Camera Key, its
   * certificate request key and its upload-session numbering without being
   * provisioned again. A part this camera already holds is kept.
   *
   * For a nonempty import, `stored` confirms a successful save, including on
   * retry. When it is false, as before the accessory's storage has loaded or
   * while numbering waits for the hub to set a publishing point, repeat the
   * import later, such as when the accessory is next published.
   *
   * @param source - The identity to take parts from.
   * @returns Which parts were adopted, and whether they were stored.
   */
  restoreRecordingIdentity(source: ModernRecordingIdentity): ModernRecordingIdentityResult {
    const adopted = this.identity.adopt(source, this.point()?.url)
    const keyID = this.identity.keyID
    if (keyID !== undefined) {
      this.keyManagementService.updateCharacteristic(Characteristic.CameraKeyID, encodeCameraKeyID(keyID).toString('base64'))
    }
    this.refreshCertificateStatus()
    const parts = (['cameraKey', 'privateKey', 'uploadSessions'] as const).filter(part => adopted[part])
    this.log(parts.length === 0
      ? 'An imported recording identity added nothing this camera lacked'
      : `Adopted an imported recording identity: ${parts.join(', ')}`)
    return adopted
  }

  /**
   * Queues a motion event whenever the controller's Motion Sensor changes, so the
   * hub's event queue follows the motion it is shown. The camera reports motion
   * only through that service.
   *
   * @private
   */
  observeMotion(service: Service | undefined): void {
    this.motionDetected = service?.getCharacteristic(Characteristic.MotionDetected)
    this.motionDetected?.on(CharacteristicEventTypes.CHANGE, this.onMotionChange)
  }

  private report(event: ModernRecordingEvent): void {
    let entry: CameraBufferEvent
    const sequence = this.nextEventSequence
    if (sequence > MAX_UINT64) {
      throw new RangeError('Modern camera event sequence exhausted uint64')
    }
    switch (event.type) {
      case ModernBufferEventType.SESSION_START:
        entry = {
          sequenceNumber: sequence,
          type: CameraBufferEventType.CMAF_SESSION_START,
          cmafSessionStart: { cmafSessionID: event.cmafSessionID },
        }
        break
      case ModernBufferEventType.SESSION_STOP:
        entry = {
          sequenceNumber: sequence,
          type: CameraBufferEventType.CMAF_SESSION_STOP,
          cmafSessionStop: { cmafSessionID: event.cmafSessionID },
        }
        break
      case ModernBufferEventType.MOTION:
        if (typeof event.active !== 'boolean') {
          throw new TypeError('Modern motion event active must be boolean')
        }
        entry = {
          sequenceNumber: sequence,
          type: CameraBufferEventType.MOTION,
          motion: { active: event.active },
        }
        break
      case ModernBufferEventType.ERROR:
        if (!Number.isInteger(event.error) || event.error < 0 || event.error > 26) {
          throw new RangeError('Invalid modern CMAF error')
        }
        entry = {
          sequenceNumber: sequence,
          type: CameraBufferEventType.CMAF_ERROR,
          cmafError: { cmafSessionID: event.cmafSessionID, error: event.error },
        }
        break
      default:
        throw new Error('Unknown modern recording event')
    }
    // validate a complete event before consuming its sequence or changing retained metadata
    encodeBufferEventResponse([entry])
    this.events.push(entry)
    if (this.events.length > EVENT_LIMIT) {
      this.events.shift()
    }
    this.nextEventSequence++
    this.stateChangeDelegate?.()
    this.bufferManagementService.updateCharacteristic(Characteristic.BufferEventSequenceNumber, this.sequenceValue())
  }

  /**
   * @private
   */
  setupStateChangeDelegate(delegate?: StateChangeDelegate): void {
    this.stateChangeDelegate = delegate
  }

  /**
   * @private
   */
  setupStateSaveDelegate(delegate?: StateSaveDelegate): void {
    this.stateSave = delegate
  }

  /**
   * @private
   */
  handleCameraActiveChange(): void {
    if (!this.cameraActive()) {
      this.analysis.close(HDSProtocolSpecificErrorReason.NOT_ALLOWED)
    }
  }

  /**
   * @private
   */
  serialize(): ModernRecordingState {
    return {
      recordingActive: this.recordingActive,
      recordingAudioActive: !!this.recordingManagementService.getCharacteristic(Characteristic.RecordingAudioActive).value,
      ...(this.publishingPoint === undefined
        ? {}
        : { publishingPoint: this.publishingPoint }),
      ...(this.clientCertificate === undefined
        ? {}
        : { clientCertificate: this.clientCertificate }),
      nextEventSequence: this.nextEventSequence.toString(),
      ...this.identity.serialize(),
    }
  }

  /**
   * @private
   */
  deserialize(state: ModernRecordingState): void {
    validateModernRecordingState(state)
    this.recordingActive = state.recordingActive
    this.recordingAudioActive = state.recordingAudioActive
    this.publishingPoint = state.publishingPoint
    this.clientCertificate = state.clientCertificate
    this.nextEventSequence = BigInt(state.nextEventSequence)
    this.identity.deserialize(state)
    this.identity.setDestination(this.point()?.url)
    this.clearRuntimeReadback()
    this.recordingManagementService.updateCharacteristic(Characteristic.Active, state.recordingActive)
    this.recordingManagementService.updateCharacteristic(Characteristic.RecordingAudioActive, state.recordingAudioActive)
    this.bufferManagementService.updateCharacteristic(Characteristic.CameraRecordingPublishingPoint, this.publishingPoint ?? '')
    this.clientCertificateService.updateCharacteristic(Characteristic.CameraClientCertificate, this.clientCertificate ?? '')
    this.bufferManagementService.updateCharacteristic(Characteristic.BufferEventSequenceNumber, this.sequenceValue())
    const keyID = this.identity.keyID
    if (keyID !== undefined) {
      this.keyManagementService.updateCharacteristic(Characteristic.CameraKeyID, encodeCameraKeyID(keyID).toString('base64'))
    }
    try {
      if (this.recordingActive) {
        this.mediaDelegate.updateRecordingActive(true)
      }
      if (this.recordingAudioActive) {
        this.mediaDelegate.updateRecordingAudioActive?.(true)
      }
    } catch (error) {
      console.error('Modern camera recording restore notification failed: %s', error.stack ?? error)
    }
  }

  /**
   * @private
   */
  handleFactoryReset(): void {
    this.resets++
    this.router.closeTransfers(HDSProtocolSpecificErrorReason.CANCELLED)
    this.uploads.reset()
    this.ledgers.clear()
    this.recordingActive = false
    this.recordingAudioActive = false
    this.publishingPoint = undefined
    this.clientCertificate = undefined
    this.nextEventSequence = 1n
    this.identity.reset()
    this.clearRuntimeReadback()
    this.refreshCertificateStatus()
    this.recordingManagementService.updateCharacteristic(Characteristic.Active, false)
    this.recordingManagementService.updateCharacteristic(Characteristic.RecordingAudioActive, false)
    this.bufferManagementService.updateCharacteristic(Characteristic.BufferEventSequenceNumber, 0)
    this.bufferManagementService.updateCharacteristic(Characteristic.CameraRecordingPublishingPoint, '')
    this.clientCertificateService.updateCharacteristic(Characteristic.CameraClientCertificate, '')
    try {
      this.saveState()
    } catch (error) {
      // a reset completes, as for an accessory whose storage has not loaded yet
      this.log(`The reset could not be saved: ${(error as Error).message}`)
    }
    try {
      this.mediaDelegate.updateRecordingActive(false)
      this.mediaDelegate.updateRecordingAudioActive?.(false)
    } catch (error) {
      console.error('Modern camera recording reset notification failed: %s', error.stack ?? error)
    }
  }

  destroy(): void {
    this.stateChangeDelegate = undefined
    this.removeAllListeners()
    this.motionDetected?.removeListener(CharacteristicEventTypes.CHANGE, this.onMotionChange)
    this.motionDetected = undefined
    void this.uploads.destroy()
    this.ledgers.clear()
    this.snapshots.destroy()
    this.analysis.destroy()
    this.router.destroy()
    this.dataStreamManagement.destroy()
    for (const service of [
      this.recordingManagementService,
      this.bufferManagementService,
      this.keyManagementService,
      this.clientCertificateService,
    ]) {
      for (const characteristic of service.characteristics) {
        characteristic.removeOnGet()
        characteristic.removeOnSet()
        characteristic.removeListener(CharacteristicEventTypes.CHANGE, this.onPreferenceChange)
        characteristic.removeListener(CharacteristicEventTypes.CHANGE, this.onAudioChange)
      }
    }
  }

  /**
   * Saves a provisioning write before it is answered. One that cannot be saved is undone, as
   * the storage keeps what it had and the recording identity does, so a refused write leaves
   * the camera as it was.
   */
  private commit(undo: () => void): void {
    try {
      this.saveState()
    } catch (error) {
      undo()
      throw error
    }
  }

  /**
   * Saves the state before returning where the storage can, and otherwise tells it the state changed.
   */
  private saveState(): void {
    if (this.stateSave) {
      this.stateSave()
    } else {
      this.stateChangeDelegate?.()
    }
  }

  private point(): CameraRecordingPublishingPointValue | undefined {
    return this.publishingPoint === undefined
      ? undefined
      : decodePublishingPoint(Buffer.from(this.publishingPoint, 'base64'))
  }

  private certificate(): ClientCertificateWrite | undefined {
    return this.clientCertificate === undefined
      ? undefined
      : decodeClientCertificate(Buffer.from(this.clientCertificate, 'base64'))
  }

  /**
   * Whether this camera needs a client certificate. Logged each time the answer changes.
   */
  private needsCertificate(): boolean {
    const why = this.identity.certificateProblem(this.certificate()?.clientCertificate, this.now())
    const needsUpdate = why !== undefined
    if (needsUpdate !== this.certificateNeedsUpdate) {
      this.certificateNeedsUpdate = needsUpdate
      this.log(needsUpdate
        ? `The camera needs a client certificate: ${why}`
        : 'The camera has a usable client certificate')
    }
    return needsUpdate
  }

  /**
   * Tells a subscribed hub when a change of identity or certificate changes the answer.
   */
  private refreshCertificateStatus(): void {
    const before = this.certificateNeedsUpdate
    const needsUpdate = this.needsCertificate()
    if (needsUpdate !== before) {
      this.clientCertificateService.updateCharacteristic(Characteristic.CameraClientCertificateStatus,
        encodeClientCertificateStatus(needsUpdate).toString('base64'))
    }
  }

  private inOrder<T>(work: (current: () => void) => Promise<T>): Promise<T> {
    const resets = this.resets
    const current = (): void => {
      if (resets !== this.resets) {
        throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      }
    }
    const next = this.provisioning.catch(() => undefined).then(async () => {
      current()
      return work(current)
    })
    this.provisioning = next
    return next
  }

  private log(message: string): void {
    debug('[%s] %s', this.cameraName, message)
  }

  private clearRuntimeReadback(): void {
    this.events = []
    this.certificateNeedsUpdate = undefined
    this.uploadResponse = ''
    this.eventResponse = ''
    this.csrResponse = ''
    this.bufferManagementService.updateCharacteristic(Characteristic.BufferUploadCommand, '')
    this.bufferManagementService.updateCharacteristic(Characteristic.BufferActivityCommand, '')
    this.bufferManagementService.updateCharacteristic(Characteristic.BufferEventCommand, '')
    this.clientCertificateService.updateCharacteristic(Characteristic.CameraClientCSR, '')
    this.keyManagementService.updateCharacteristic(Characteristic.CameraKeyID, '')
    this.keyManagementService.updateCharacteristic(Characteristic.CameraKey, '')
    this.clientCertificateService.updateCharacteristic(Characteristic.CameraClientCertificateStatus, '')
  }

  private sequenceValue(): number {
    return Number((this.nextEventSequence - 1n) & 0xFFFFFFFFn)
  }

  private wire(value: CharacteristicValue): string {
    if (typeof value !== 'string') {
      throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST)
    }
    return value
  }

  private parse<T>(value: CharacteristicValue, decode: (wire: Buffer) => T): T {
    const wire = this.wire(value)
    try {
      return decode(Buffer.from(wire, 'base64'))
    } catch {
      throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST)
    }
  }
}

/**
 * A certificate by subject, SHA-256 fingerprint prefix and expiry, for a log. None of it is secret.
 */
function describeCertificate(der: Buffer): string {
  try {
    const certificate = new X509Certificate(der)
    const subject = /CN=([^\n,]+)/.exec(certificate.subject)?.[1] ?? certificate.subject.replace(/\n/g, ', ')
    return `${subject}, sha256 ${certificate.fingerprint256.slice(0, 23)}..., valid to ${certificate.validTo}`
  } catch {
    return `${String(der.length)} bytes that do not parse`
  }
}
