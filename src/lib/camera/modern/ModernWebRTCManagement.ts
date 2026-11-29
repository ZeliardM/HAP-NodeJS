import type { CharacteristicValue } from '../../../types.js'
import type { CharacteristicSetCallback } from '../../Characteristic.js'
import type { StateChangeDelegate } from '../../controller/Controller.js'
import type { CameraWebRTCStreamManagement } from '../../definitions/index.js'
import type { HAPConnection } from '../../util/eventedhttp.js'
import type {
  ModernImagingSensor,
  ModernSFrameKey,
  ModernWebRTCOffer,
  ModernWebRTCReofferResult,
  ModernWebRTCStreamingDelegate,
  ModernWebRTCStreamingOptions,
} from './ModernCameraOptions.js'

import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'

import createDebug from 'debug'

import { Characteristic, CharacteristicEventTypes } from '../../Characteristic.js'
import { HAPStatus } from '../../HAPServer.js'
import { Service } from '../../Service.js'
import { HAPConnectionEvent } from '../../util/eventedhttp.js'
import { HapStatusError } from '../../util/hapStatusError.js'
import { once } from '../../util/once.js'
import * as uuid from '../../util/uuid.js'
import {
  decodeProvideAnswer,
  decodeReoffer,
  decodeSolicitOffer,
  decodeUpdateSession,
  decodeWebRTCStreamingControl,
  encodeModernStreamAdvertisement,
  encodeReofferResponse,
  encodeSolicitOfferResponse,
  encodeWebRTCSessionStatusResponse,
  WebRTCSolicitOfferStatus,
  WebRTCStreamingStatus,
} from './ModernCameraTLV.js'

const debug = createDebug('HAP-NodeJS:ModernCamera:WebRTCManagement')

interface WebRTCSession {
  sessionID: string
  established: boolean
  connection: HAPConnection
  connectionClosed: () => void
}

/**
 * @private
 */
export interface ModernWebRTCManagementState {
  streamingEnabled: boolean
}

/**
 * The imaging sensor's WebRTC signaling. The delegate runs the peers, the media and their transport security.
 */
export class ModernWebRTCManagement {
  /**
   * The sensor's Camera WebRTC Stream Management service.
   */
  readonly service: CameraWebRTCStreamManagement
  private readonly sessions = new Map<string, WebRTCSession>()
  private stateChangeDelegate?: StateChangeDelegate
  /**
   * Each connection's last write response on the session characteristics, by characteristic UUID.
   * A response can carry a session's SDP and SFrame keys, so a read returns only the reader's own.
   */
  private responses = new WeakMap<HAPConnection, Map<string, string>>()
  private readonly enabledChanged = () => this.stateChangeDelegate?.()

  constructor(
    private readonly sensor: ModernImagingSensor,
    private readonly options: ModernWebRTCStreamingOptions,
    private readonly delegate: ModernWebRTCStreamingDelegate,
    private readonly globallyActive: () => boolean,
    service?: CameraWebRTCStreamManagement,
  ) {
    this.service = service ?? new Service.CameraWebRTCStreamManagement(sensor.name ?? '', sensor.sensorUUID)
    const advertisement = encodeModernStreamAdvertisement(sensor.webrtc)
    this.service.updateCharacteristic(Characteristic.SensorUUID, uuid.write(sensor.sensorUUID).toString('base64'))
    this.service.updateCharacteristic(Characteristic.WebRTCSupportedVideoStreamTiers, advertisement.video.toString('base64'))
    this.service.updateCharacteristic(Characteristic.WebRTCSupportedAudioStreamTiers, advertisement.audio.toString('base64'))
    this.service.getCharacteristic(Characteristic.StreamingEnabled)
      .updateValue(true)
      .on(CharacteristicEventTypes.CHANGE, this.enabledChanged)
    for (const type of this.sessionCharacteristics()) {
      const characteristic = this.service.getCharacteristic(type)
      characteristic.readValueForConnection = true
      characteristic.updateValue('')
        .onGet((_context, connection) => (connection && this.responses.get(connection)?.get(type.UUID)) ?? '')
    }
    this.service.getCharacteristic(Characteristic.WebRTCSolicitOffer)
      .on(CharacteristicEventTypes.SET, (value: CharacteristicValue, callback: CharacteristicSetCallback, _context, connection) => {
        if (!connection) {
          callback(HAPStatus.INVALID_VALUE_IN_REQUEST)
          return
        }
        this.handleSolicit(value, connection, callback)
      })
    this.service.getCharacteristic(Characteristic.WebRTCProvideAnswer)
      .on(CharacteristicEventTypes.SET, (value: CharacteristicValue, callback: CharacteristicSetCallback, _context, connection) => {
        this.handleAnswer(value, callback, connection)
      })
    this.service.getCharacteristic(Characteristic.WebRTCStreamingControl)
      .on(CharacteristicEventTypes.SET, (value: CharacteristicValue, callback: CharacteristicSetCallback, _context, connection) => {
        this.handleEnd(value, callback, connection)
      })
    this.service.getCharacteristic(Characteristic.WebRTCReoffer)
      .on(CharacteristicEventTypes.SET, (value: CharacteristicValue, callback: CharacteristicSetCallback, _context, connection) => {
        this.handleReoffer(value, callback, connection)
      })
    this.service.getCharacteristic(Characteristic.WebRTCUpdateSession)
      .on(CharacteristicEventTypes.SET, (value: CharacteristicValue, callback: CharacteristicSetCallback, _context, connection) => {
        this.handleUpdate(value, callback, connection)
      })
    this.service.getCharacteristic(Characteristic.WebRTCNumberOfActiveSessions)
      .onGet(() => this.establishedCount)
      .updateValue(0)
    for (const type of [
      Characteristic.WebRTCSolicitOffer,
      Characteristic.WebRTCProvideAnswer,
      Characteristic.WebRTCStreamingControl,
      Characteristic.WebRTCReoffer,
      Characteristic.WebRTCUpdateSession,
      Characteristic.WebRTCNumberOfActiveSessions,
    ]) {
      this.service.getCharacteristic(type).persistValue = false
    }
  }

  /**
   * @private
   */
  setupStateChangeDelegate(delegate?: StateChangeDelegate): void {
    this.stateChangeDelegate = delegate
  }

  private get establishedCount(): number {
    let count = 0
    for (const session of this.sessions.values()) {
      if (session.established) {
        count++
      }
    }
    return count
  }

  private publishCount(): void {
    this.service.updateCharacteristic(Characteristic.WebRTCNumberOfActiveSessions, this.establishedCount)
  }

  private sessionsPermitted(): boolean {
    return !!this.service.getCharacteristic(Characteristic.StreamingEnabled).value && this.globallyActive()
  }

  private disabled(callback: CharacteristicSetCallback): boolean {
    if (this.sessionsPermitted()) {
      return false
    }
    callback(new HapStatusError(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE))
    return true
  }

  /**
   * The characteristics whose write response is read back, each by the connection that wrote it.
   */
  private sessionCharacteristics() {
    return [
      Characteristic.WebRTCSolicitOffer,
      Characteristic.WebRTCProvideAnswer,
      Characteristic.WebRTCStreamingControl,
      Characteristic.WebRTCReoffer,
      Characteristic.WebRTCUpdateSession,
    ]
  }

  private remember(connection: HAPConnection | undefined, uuid: string, response: string): void {
    if (!connection) {
      return
    }
    const byCharacteristic = this.responses.get(connection) ?? new Map<string, string>()
    byCharacteristic.set(uuid, response)
    this.responses.set(connection, byCharacteristic)
  }

  private decode<T>(value: CharacteristicValue, decoder: (buffer: Buffer) => T, callback: CharacteristicSetCallback): T | undefined {
    try {
      if (typeof value !== 'string') {
        throw new TypeError('WebRTC control must be a TLV string')
      }
      return decoder(Buffer.from(value, 'base64'))
    } catch (error) {
      callback(HAPStatus.INVALID_VALUE_IN_REQUEST)
      return undefined
    }
  }

  private handleSolicit(value: CharacteristicValue, connection: HAPConnection, callback: CharacteristicSetCallback): void {
    const options = this.decode(value, decodeSolicitOffer, callback)
    if (!options) {
      return
    }
    const respond = (status: WebRTCSolicitOfferStatus, sessionID?: string, offer?: ModernWebRTCOffer) => {
      const response = encodeSolicitOfferResponse({ status, sessionID, ...offer }).toString('base64')
      this.remember(connection, Characteristic.WebRTCSolicitOffer.UUID, response)
      callback(null, response)
    }
    if (!this.sessionsPermitted()) {
      respond(WebRTCSolicitOfferStatus.PRIVACY_MODE_ACTIVE)
      return
    }
    if (this.sessions.size >= this.options.maxSessions) {
      respond(WebRTCSolicitOfferStatus.ERROR)
      return
    }
    const session: WebRTCSession = {
      sessionID: crypto.randomUUID(),
      established: false,
      connection,
      connectionClosed: () => this.stopSession(session),
    }
    this.sessions.set(session.sessionID, session)
    connection.setMaxListeners(connection.getMaxListeners() + 1)
    connection.on(HAPConnectionEvent.CLOSED, session.connectionClosed)

    Promise.resolve().then(() => {
      this.delegate.handleOfferRequest({ sessionID: session.sessionID, sensorUUID: this.sensor.sensorUUID, options }, once((error, offer) => {
        if (!error) {
          try {
            this.validateSDPResult(offer, 'sdpOffer', options.sframeEnabled)
            respond(WebRTCSolicitOfferStatus.SUCCESS, session.sessionID, offer)
            return
          } catch (invalidResult) {
            error = invalidResult
          }
        }
        debug('[%s] Offer failed: %s', this.sensor.name || this.sensor.sensorUUID, error?.message)
        this.releaseSession(session)
        respond(WebRTCSolicitOfferStatus.ERROR)
        this.publishCount()
      }))
    }).catch((error) => {
      debug('[%s] Offer invocation failed: %s', this.sensor.name || this.sensor.sensorUUID, error.message)
      this.releaseSession(session)
      respond(WebRTCSolicitOfferStatus.ERROR)
      this.publishCount()
    })
  }

  private validateSDPResult(
    result: ModernWebRTCOffer | ModernWebRTCReofferResult | undefined,
    field: 'sdpOffer' | 'sdpAnswer',
    requiresSFrame: boolean,
  ): void {
    if (!result || typeof (result as unknown as Record<string, unknown>)[field] !== 'string'
      || !(result as unknown as Record<string, string>)[field].length) {
      throw new Error(`The WebRTC delegate's result has no ${field}`)
    }
    const key = result.sframeConfiguration
    if (requiresSFrame && !key) {
      throw new Error('SFrame configuration is required for the requested negotiation')
    }
    if (key) {
      this.validateSFrame(key)
    }
  }

  private validateSFrame(key: ModernSFrameKey): void {
    if (!Buffer.isBuffer(key.key) || typeof key.kid !== 'bigint' || key.kid < 0n || key.kid > 0xFFFFFFFFFFFFFFFFn) {
      throw new Error('Malformed SFrame configuration')
    }
  }

  private handleAnswer(value: CharacteristicValue, callback: CharacteristicSetCallback, connection?: HAPConnection): void {
    if (this.disabled(callback)) {
      return
    }
    const write = this.decode(value, decodeProvideAnswer, callback)
    if (!write) {
      return
    }
    const respond = (status: WebRTCStreamingStatus) => {
      const response = encodeWebRTCSessionStatusResponse(write.sessionID, status).toString('base64')
      this.remember(connection, Characteristic.WebRTCProvideAnswer.UUID, response)
      callback(null, response)
    }
    const session = this.sessions.get(write.sessionID)
    if (!session) {
      respond(WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
      return
    }
    const completed = once((error?: Error) => {
      if (error) {
        this.releaseSession(session)
      } else {
        session.established = true
      }
      // the delegate's answer callback means the peer connection is established, not that media flows
      respond(error ? WebRTCStreamingStatus.ERROR : WebRTCStreamingStatus.SUCCESS)
      this.publishCount()
    })
    try {
      this.delegate.handleAnswerRequest({ ...write, sensorUUID: this.sensor.sensorUUID }, completed)
    } catch (error) {
      completed(error)
    }
  }

  private handleEnd(value: CharacteristicValue, callback: CharacteristicSetCallback, connection?: HAPConnection): void {
    if (this.disabled(callback)) {
      return
    }
    const write = this.decode(value, decodeWebRTCStreamingControl, callback)
    if (!write) {
      return
    }
    const respond = (status: WebRTCStreamingStatus) => {
      const response = encodeWebRTCSessionStatusResponse(write.sessionID, status).toString('base64')
      this.remember(connection, Characteristic.WebRTCStreamingControl.UUID, response)
      callback(null, response)
    }
    const session = this.sessions.get(write.sessionID)
    if (!session) {
      respond(WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
      return
    }
    this.stopSession(session, once((error) => {
      respond(error ? WebRTCStreamingStatus.ERROR : WebRTCStreamingStatus.SUCCESS)
      this.publishCount()
    }))
  }

  private handleReoffer(value: CharacteristicValue, callback: CharacteristicSetCallback, connection?: HAPConnection): void {
    if (this.disabled(callback)) {
      return
    }
    const write = this.decode(value, decodeReoffer, callback)
    if (!write) {
      return
    }
    const respond = (status: WebRTCStreamingStatus, result?: ModernWebRTCReofferResult) => {
      const response = encodeReofferResponse({ sessionID: write.sessionID, status, ...result }).toString('base64')
      this.remember(connection, Characteristic.WebRTCReoffer.UUID, response)
      callback(null, response)
    }
    const session = this.sessions.get(write.sessionID)
    if (!session) {
      respond(WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
      return
    }
    this.delegate.handleReofferRequest({ ...write, sensorUUID: this.sensor.sensorUUID }, once((error, result) => {
      if (!error) {
        try {
          this.validateSDPResult(result, 'sdpAnswer', write.options.sframeEnabled)
          respond(WebRTCStreamingStatus.SUCCESS, result)
          return
        } catch (invalidResult) {
          debug('[%s] Invalid Reoffer result: %s', this.sensor.name || this.sensor.sensorUUID, invalidResult.message)
        }
      }
      this.releaseSession(session)
      respond(WebRTCStreamingStatus.ERROR)
      this.publishCount()
    }))
  }

  private handleUpdate(value: CharacteristicValue, callback: CharacteristicSetCallback, connection?: HAPConnection): void {
    if (this.disabled(callback)) {
      return
    }
    const write = this.decode(value, decodeUpdateSession, callback)
    if (!write) {
      return
    }
    const respond = (status: WebRTCStreamingStatus) => {
      const response = encodeWebRTCSessionStatusResponse(write.sessionID, status).toString('base64')
      this.remember(connection, Characteristic.WebRTCUpdateSession.UUID, response)
      callback(null, response)
    }
    const session = this.sessions.get(write.sessionID)
    if (!session) {
      respond(WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
      return
    }
    this.delegate.handleSessionUpdateRequest({ ...write, sensorUUID: this.sensor.sensorUUID }, once((error) => {
      if (error) {
        this.releaseSession(session)
      }
      respond(error ? WebRTCStreamingStatus.ERROR : WebRTCStreamingStatus.SUCCESS)
      if (error) {
        this.publishCount()
      }
    }))
  }

  private releaseSession(session: WebRTCSession): void {
    if (!this.sessions.delete(session.sessionID)) {
      return
    }
    session.connection.removeListener(HAPConnectionEvent.CLOSED, session.connectionClosed)
    session.connection.setMaxListeners(session.connection.getMaxListeners() - 1)
  }

  private stopSession(session: WebRTCSession, callback?: (error?: Error) => void): void {
    this.releaseSession(session)
    if (!callback) {
      this.publishCount()
    }
    this.delegate.handleEndRequest({ sessionID: session.sessionID, sensorUUID: this.sensor.sensorUUID }, (error) => {
      callback?.(error)
    })
  }

  /**
   * Ends an ongoing WebRTC session from this side.
   *
   * @param sessionID - id of the ongoing session
   */
  forceStopStreamingSession(sessionID: string): void {
    const session = this.sessions.get(sessionID)
    if (session) {
      this.releaseSession(session)
      this.publishCount()
    }
  }

  /**
   * @private
   */
  serialize(): ModernWebRTCManagementState {
    return { streamingEnabled: !!this.service.getCharacteristic(Characteristic.StreamingEnabled).value }
  }

  /**
   * @private
   */
  deserialize(state: ModernWebRTCManagementState): void {
    this.service.updateCharacteristic(Characteristic.StreamingEnabled, state.streamingEnabled)
  }

  handleFactoryReset(): void {
    for (const session of this.sessions.values()) {
      this.stopSession(session)
    }
    this.responses = new WeakMap()
    for (const type of this.sessionCharacteristics()) {
      this.service.updateCharacteristic(type, '')
    }
    this.service.updateCharacteristic(Characteristic.StreamingEnabled, true)
    this.publishCount()
  }

  destroy(): void {
    this.stateChangeDelegate = undefined
    for (const session of this.sessions.values()) {
      this.stopSession(session)
    }
    this.service.getCharacteristic(Characteristic.StreamingEnabled)
      .removeListener(CharacteristicEventTypes.CHANGE, this.enabledChanged)
    for (const type of this.sessionCharacteristics()) {
      this.service.getCharacteristic(type).updateValue('').removeOnGet().removeAllListeners(CharacteristicEventTypes.SET)
    }
    this.service.getCharacteristic(Characteristic.WebRTCNumberOfActiveSessions).removeOnGet()
  }
}
