import type { CharacteristicValue } from '../../../types.js'
import type { CharacteristicSetCallback } from '../../Characteristic.js'
import type { StateChangeDelegate } from '../../controller/Controller.js'
import type { CameraMultiTierRTPStreamManagement } from '../../definitions/index.js'
import type { HAPConnection } from '../../util/eventedhttp.js'
import type {
  ModernImagingSensor,
  ModernPrepareStreamRequest,
  ModernPrepareStreamResponse,
  ModernRTPStreamingDelegate,
  ModernRTPStreamingOptions,
  ModernStreamingRequest,
} from './ModernCameraOptions.js'

import { Buffer } from 'node:buffer'
import net from 'node:net'

import createDebug from 'debug'

import { Characteristic, CharacteristicEventTypes } from '../../Characteristic.js'
import { HAPStatus } from '../../HAPServer.js'
import { Service } from '../../Service.js'
import { HAPConnectionEvent } from '../../util/eventedhttp.js'
import { HapStatusError } from '../../util/hapStatusError.js'
import { once } from '../../util/once.js'
import * as tlv from '../../util/tlv.js'
import * as uuid from '../../util/uuid.js'
import { SRTPCryptoSuites, StreamRequestTypes } from '../RTPStreamManagement.js'
import {
  decodeRTPStreamingControl,
  encodeModernStreamAdvertisement,
  encodeRTPStreamingControlResponse,
  RTPStreamingCommand,
  RTPStreamingStatus,
} from './ModernCameraTLV.js'

const debug = createDebug('HAP-NodeJS:ModernCamera:RTPStreamManagement')
const SETUP_ENDPOINTS_ERROR = tlv.encode(2, 2).toString('base64')

interface SetupEndpointsResponse {
  value: string
}

interface RTPSession {
  sessionID: string
  started: boolean
  connection: HAPConnection
  connectionClosed: () => void
  setupResponse: SetupEndpointsResponse
}

/**
 * @private
 */
export interface ModernRTPStreamManagementState {
  streamingEnabled: boolean
}

/**
 * The imaging sensor's local RTP streaming, and which HomeKit controller connection holds each session.
 */
export class ModernRTPStreamManagement {
  /**
   * The sensor's Camera Multi-Tier RTP Stream Management service.
   */
  readonly service: CameraMultiTierRTPStreamManagement
  private readonly sessions = new Map<string, RTPSession>()
  private stateChangeDelegate?: StateChangeDelegate
  private setupResponses = new WeakMap<HAPConnection, SetupEndpointsResponse>()
  private controlResponse = ''
  private readonly enabledChanged = () => {
    this.refreshStatus()
    this.stateChangeDelegate?.()
  }

  constructor(
    private readonly sensor: ModernImagingSensor,
    private readonly options: ModernRTPStreamingOptions,
    private readonly delegate: ModernRTPStreamingDelegate,
    private readonly globallyActive: () => boolean,
    service?: CameraMultiTierRTPStreamManagement,
  ) {
    this.service = service ?? new Service.CameraMultiTierRTPStreamManagement(sensor.name ?? '', sensor.sensorUUID)
    const advertisement = encodeModernStreamAdvertisement(sensor.rtp)
    this.service.updateCharacteristic(Characteristic.SensorUUID, uuid.write(sensor.sensorUUID).toString('base64'))
    this.service.updateCharacteristic(Characteristic.SupportedVideoStreamTiers, advertisement.video.toString('base64'))
    this.service.updateCharacteristic(Characteristic.SupportedAudioStreamTiers, advertisement.audio.toString('base64'))
    this.service.updateCharacteristic(Characteristic.SupportedRTPConfiguration,
      tlv.encode(2, SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80).toString('base64'))
    this.service.getCharacteristic(Characteristic.StreamingEnabled)
      .updateValue(true)
      .on(CharacteristicEventTypes.CHANGE, this.enabledChanged)
    const setupEndpoints = this.service.getCharacteristic(Characteristic.SetupEndpoints)
    setupEndpoints.readValueForConnection = true
    setupEndpoints.updateValue(SETUP_ENDPOINTS_ERROR)
      .onGet((_context, connection) => {
        if (connection && this.statusActive()) {
          return this.setupResponses.get(connection)?.value ?? SETUP_ENDPOINTS_ERROR
        }
        return SETUP_ENDPOINTS_ERROR
      })
      .on(CharacteristicEventTypes.SET, (value: CharacteristicValue, callback: CharacteristicSetCallback, _context, connection) => {
        if (!connection) {
          callback(HAPStatus.INVALID_VALUE_IN_REQUEST)
          return
        }
        this.handleSetup(value, connection, callback)
      })
    this.service.getCharacteristic(Characteristic.RTPStreamingControl)
      .updateValue('')
      .onGet(() => this.controlResponse)
      .on(CharacteristicEventTypes.SET, this.handleControl.bind(this))
    for (const type of [Characteristic.SetupEndpoints, Characteristic.RTPStreamingControl, Characteristic.StatusActive]) {
      this.service.getCharacteristic(type).persistValue = false
    }
    this.refreshStatus()
  }

  /**
   * @private
   */
  setupStateChangeDelegate(delegate?: StateChangeDelegate): void {
    this.stateChangeDelegate = delegate
  }

  /**
   * Whether the stream management is active, which it is while streaming is enabled here and
   * allowed by the camera's operating mode.
   */
  statusActive(): boolean {
    return !!this.service.getCharacteristic(Characteristic.StreamingEnabled).value && this.globallyActive()
  }

  /**
   * Updates Status Active after a change of either.
   */
  refreshStatus(): void {
    this.service.updateCharacteristic(Characteristic.StatusActive, this.statusActive())
  }

  private disabled(callback: CharacteristicSetCallback): boolean {
    if (this.statusActive()) {
      return false
    }
    callback(new HapStatusError(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE))
    return true
  }

  private parseSetup(value: CharacteristicValue, connection: HAPConnection): ModernPrepareStreamRequest {
    if (typeof value !== 'string') {
      throw new TypeError('Setup Endpoints must be a TLV string')
    }
    const objects = tlv.decodeWithLists(Buffer.from(value, 'base64'))
    const field = (entries: Record<number, Buffer | Buffer[]>, type: number, length?: number): Buffer => {
      const bytes = entries[type]
      if (!Buffer.isBuffer(bytes) || (length !== undefined && bytes.length !== length)) {
        throw new Error(`Missing or malformed Setup Endpoints field ${type}`)
      }
      return bytes
    }
    const sessionID = uuid.unparse(field(objects, 1, 16))
    const address = tlv.decodeWithLists(field(objects, 3))
    const version = field(address, 1, 1)[0]
    if (version !== 0 && version !== 1) {
      throw new Error('Invalid Setup Endpoints address version')
    }
    const endpoint = (type: number, portType: number) => {
      const entries = tlv.decodeWithLists(field(objects, type))
      const suite = field(entries, 1, 1)[0]
      if (suite !== SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80) {
        throw new Error('Modern RTP requires AES_CM_128_HMAC_SHA1_80')
      }
      return {
        port: field(address, portType, 2).readUInt16LE(0),
        srtpCryptoSuite: suite,
        srtp_key: field(entries, 2),
        srtp_salt: field(entries, 3),
      }
    }
    return {
      sessionID,
      sensorUUID: this.sensor.sensorUUID,
      sourceAddress: connection.localAddress,
      targetAddress: field(address, 2).toString('utf8'),
      addressVersion: version === 1
        ? 'ipv6'
        : 'ipv4',
      video: endpoint(4, 3),
      audio: endpoint(5, 4),
    }
  }

  private handleSetup(value: CharacteristicValue, connection: HAPConnection, callback: CharacteristicSetCallback): void {
    if (this.disabled(callback)) {
      return
    }
    let request: ModernPrepareStreamRequest
    try {
      request = this.parseSetup(value, connection)
    } catch (error) {
      debug('[%s] Invalid Setup Endpoints: %s', this.sensor.name || this.sensor.sensorUUID, error.message)
      callback(HAPStatus.INVALID_VALUE_IN_REQUEST)
      return
    }
    // Setup Endpoints reads carry no session ID. Each connection reads the answer to its latest write.
    const setupResponse = { value: SETUP_ENDPOINTS_ERROR }
    this.setupResponses.set(connection, setupResponse)
    if (this.sessions.has(request.sessionID) || this.sessions.size >= (this.options.cameraStreamCount ?? 1)) {
      setupResponse.value = tlv.encode(1, uuid.write(request.sessionID), 2, 1).toString('base64')
      callback()
      return
    }

    const session: RTPSession = {
      sessionID: request.sessionID,
      started: false,
      connection,
      connectionClosed: () => this.stopSession(session),
      setupResponse,
    }
    this.sessions.set(session.sessionID, session)
    connection.setMaxListeners(connection.getMaxListeners() + 1)
    connection.on(HAPConnectionEvent.CLOSED, session.connectionClosed)

    // as in CameraController, the delegate is called in a later tick, so a synchronous throw rejects the promise
    Promise.resolve().then(() => {
      this.delegate.prepareStream(request, once((error, response) => {
        if (!error && this.sessions.get(session.sessionID) === session) {
          try {
            setupResponse.value = this.encodeSetupResponse(request, response!, connection)
          } catch (invalidResponse) {
            error = invalidResponse
          }
        }
        if (error) {
          this.releaseSession(session)
        }
        callback(error)
      }))
    }).catch((error) => {
      this.releaseSession(session)
      callback(error)
    })
  }

  private encodeSetupResponse(
    request: ModernPrepareStreamRequest,
    response: ModernPrepareStreamResponse,
    connection: HAPConnection,
  ): string {
    if (!response || !response.video || !response.audio) {
      throw new Error('Both prepared RTP endpoints are required')
    }
    const address = response.addressOverride ?? connection.getLocalAddress(request.addressVersion)
    if (response.addressOverride && !net.isIP(response.addressOverride)) {
      throw new Error('Prepared endpoint address must be an IP address')
    }
    if (response.addressOverride
      && (net.isIPv4(address)
        ? 'ipv4'
        : 'ipv6') !== request.addressVersion) {
      throw new Error('Incoming and outgoing IP address versions must match')
    }
    const srtp = (endpoint: ModernPrepareStreamResponse['video']) => {
      if (!Number.isInteger(endpoint.port) || endpoint.port < 0 || endpoint.port > 65535
        || !Number.isInteger(endpoint.ssrc) || endpoint.ssrc < 0 || endpoint.ssrc > 0xFFFFFFFF) {
        throw new Error('Prepared RTP port or SSRC is invalid')
      }
      if (!Buffer.isBuffer(endpoint.srtp_key) || !Buffer.isBuffer(endpoint.srtp_salt)) {
        throw new TypeError('Prepared SRTP endpoints must supply key and salt')
      }
      return tlv.encode(1, SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80, 2, endpoint.srtp_key, 3, endpoint.srtp_salt)
    }
    return tlv.encode(
      1, uuid.write(request.sessionID), 2, 0,
      3, tlv.encode(1, request.addressVersion === 'ipv6'
        ? 1
        : 0, 2, address,
      3, tlv.writeUInt16(response.video.port), 4, tlv.writeUInt16(response.audio.port)),
      4, srtp(response.video), 5, srtp(response.audio),
      6, tlv.writeUInt32(response.video.ssrc), 7, tlv.writeUInt32(response.audio.ssrc),
    ).toString('base64')
  }

  private handleControl(value: CharacteristicValue, callback: CharacteristicSetCallback): void {
    if (this.disabled(callback)) {
      return
    }
    let write: ReturnType<typeof decodeRTPStreamingControl>
    try {
      if (typeof value !== 'string') {
        throw new TypeError('RTP Streaming Control must be a TLV string')
      }
      write = decodeRTPStreamingControl(Buffer.from(value, 'base64'))
    } catch (error) {
      callback(HAPStatus.INVALID_VALUE_IN_REQUEST)
      return
    }
    const respond = (status: RTPStreamingStatus) => {
      const response = encodeRTPStreamingControlResponse(write.sessionID, status).toString('base64')
      this.controlResponse = response
      callback(null, response)
    }
    const session = this.sessions.get(write.sessionID)
    if (!session) {
      respond(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
      return
    }
    if (write.command === RTPStreamingCommand.END) {
      const started = session.started
      this.stopSession(session, once(error => respond(error
        ? RTPStreamingStatus.ERROR
        : started ? RTPStreamingStatus.SUCCESS : RTPStreamingStatus.NO_SUCH_STREAM)))
      return
    }

    const streamCallback = once((error?: Error) => {
      if (!error) {
        session.started = true
      }
      respond(error ? RTPStreamingStatus.ERROR : RTPStreamingStatus.SUCCESS)
      if (error) {
        this.releaseSession(session)
      }
    })
    const dispatch = () => {
      const video = this.sensor.rtp.video.tiers.find(tier => tier.tierID === write.videoTier)
      const audio = this.sensor.rtp.audio.tiers.find(tier => tier.tierID === write.audioTier)
      if (!video || !audio || write.videoSSRC === undefined || write.audioSSRC === undefined) {
        streamCallback(new Error('RTP Start must select declared video and audio tiers and SSRCs'))
        return
      }
      const request: ModernStreamingRequest = {
        sessionID: session.sessionID,
        sensorUUID: this.sensor.sensorUUID,
        type: session.started ? StreamRequestTypes.RECONFIGURE : StreamRequestTypes.START,
        video: {
          ...video,
          codec: this.sensor.rtp.video.codec,
          pt: this.sensor.rtp.video.pt,
          ssrc: write.videoSSRC,
        },
        audio: {
          ...audio,
          codec: this.sensor.rtp.audio.codec,
          pt: this.sensor.rtp.audio.pt,
          ssrc: write.audioSSRC,
        },
      }
      this.delegate.handleStreamRequest(request, streamCallback)
    }
    if (session.started) {
      dispatch()
    } else {
      // as in CameraController's START, a parsing or invocation error is caught here (RECONFIGURE's is not)
      try {
        dispatch()
      } catch (error) {
        streamCallback(error)
      }
    }
  }

  private releaseSession(session: RTPSession): void {
    if (this.sessions.get(session.sessionID) !== session) {
      return
    }
    this.sessions.delete(session.sessionID)
    session.connection.removeListener(HAPConnectionEvent.CLOSED, session.connectionClosed)
    session.connection.setMaxListeners(session.connection.getMaxListeners() - 1)
    if (this.setupResponses.get(session.connection) === session.setupResponse) {
      this.setupResponses.delete(session.connection)
    }
  }

  private stopSession(session: RTPSession, callback?: (error?: Error) => void): void {
    this.releaseSession(session)
    this.delegate.handleStreamRequest({
      sessionID: session.sessionID,
      sensorUUID: this.sensor.sensorUUID,
      type: StreamRequestTypes.STOP,
    }, error => callback?.(error))
  }

  /**
   * Ends an ongoing RTP session from this side.
   *
   * @param sessionID - id of the ongoing session
   */
  forceStopStreamingSession(sessionID: string): void {
    const session = this.sessions.get(sessionID)
    if (session) {
      this.releaseSession(session)
    }
  }

  /**
   * @private
   */
  serialize(): ModernRTPStreamManagementState {
    return { streamingEnabled: !!this.service.getCharacteristic(Characteristic.StreamingEnabled).value }
  }

  /**
   * @private
   */
  deserialize(state: ModernRTPStreamManagementState): void {
    this.service.updateCharacteristic(Characteristic.StreamingEnabled, state.streamingEnabled)
    this.refreshStatus()
  }

  handleFactoryReset(): void {
    for (const session of this.sessions.values()) {
      this.stopSession(session)
    }
    this.setupResponses = new WeakMap()
    this.controlResponse = ''
    this.service.updateCharacteristic(Characteristic.SetupEndpoints, SETUP_ENDPOINTS_ERROR)
    this.service.updateCharacteristic(Characteristic.RTPStreamingControl, '')
    this.service.updateCharacteristic(Characteristic.StreamingEnabled, true)
    this.refreshStatus()
  }

  destroy(): void {
    this.stateChangeDelegate = undefined
    for (const session of this.sessions.values()) {
      this.stopSession(session)
    }
    this.service.getCharacteristic(Characteristic.StreamingEnabled)
      .removeListener(CharacteristicEventTypes.CHANGE, this.enabledChanged)
    this.service.getCharacteristic(Characteristic.SetupEndpoints)
      .updateValue(SETUP_ENDPOINTS_ERROR)
      .removeOnGet()
      .removeAllListeners(CharacteristicEventTypes.SET)
    this.service.getCharacteristic(Characteristic.RTPStreamingControl).removeOnGet().removeAllListeners(CharacteristicEventTypes.SET)
  }
}
