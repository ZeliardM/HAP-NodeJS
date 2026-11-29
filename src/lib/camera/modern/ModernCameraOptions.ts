import type { Buffer } from 'node:buffer'

import type { SnapshotRequestCallback, StreamRequestCallback } from '../../controller/CameraController.js'
import type { HDSProtocolSpecificErrorReason } from '../../datastream/index.js'
import type { PrepareStreamRequest, SnapshotRequest, SourceResponse, StreamRequestTypes } from '../RTPStreamManagement.js'

import { Service } from '../../Service.js'
import * as uuid from '../../util/uuid.js'
import { SRTPCryptoSuites } from '../RTPStreamManagement.js'
import {
  ModernAudioCodecType,
  ModernBufferActivity,
  ModernBufferStopAction,
  ModernBufferUploadCommand,
  ModernCMAFError,
  ModernSensorIntent,
  ModernSensorType,
  ModernVideoCodecType,
  ModernVideoQuality,
  ModernZoneApplicationMethod,
} from './ModernCameraTLV.js'

export {
  ModernAudioCodecType,
  ModernBufferActivity,
  ModernBufferStopAction,
  ModernBufferUploadCommand,
  ModernCMAFError,
  ModernSensorIntent,
  ModernSensorType,
  ModernVideoCodecType,
  ModernVideoQuality,
  ModernZoneApplicationMethod,
}

/**
 * The kind of an event in the home hub's event queue, which HAP-NodeJS fills from the recording
 * and the Motion Sensor.
 *
 * @group Camera
 */
export enum ModernBufferEventType {
  /**
   * An upload session started.
   */
  SESSION_START = 1,
  /**
   * An upload session stopped.
   */
  SESSION_STOP = 2,
  /**
   * The Motion Sensor reported motion, or that it ended.
   */
  MOTION = 3,
  /**
   * An upload session failed.
   */
  ERROR = 4,
}

/**
 * Describes options passed to the {@link ModernCameraController}.
 *
 * @group Camera
 */
export interface ModernCameraControllerOptions {
  /**
   * Delegate which answers the snapshot requests of HomeKit controllers, through the image
   * resource request and over HDS.
   */
  snapshots: { delegate: ModernSnapshotDelegate }
  /**
   * The live view transports and their delegates. RTP serves HomeKit controllers on the local
   * network, and WebRTC serves viewing through a home hub.
   */
  streaming: {
    rtp: { options: ModernRTPStreamingOptions, delegate: ModernRTPStreamingDelegate }
    webrtc: { options: ModernWebRTCStreamingOptions, delegate: ModernWebRTCStreamingDelegate }
  }
  /**
   * The version of the camera capabilities data, an integer from 0 through 255. It is the
   * first field of the Camera Capabilities characteristic.
   */
  capabilities: { version: number }
  /**
   * The camera's imaging sensor, with its identity, its dimensions and the streams it offers
   * on each transport.
   */
  imagingSensor: ModernImagingSensor
  /**
   * This config section configures optional sensors for the camera.
   *
   * You may either supply the {@link Service} or set a `boolean` flag to have the controller
   * create and maintain it. A supplied service stays yours to manage (creating, restoring,
   * adding to the accessory, ...).
   */
  sensors?: { motion?: Service | boolean, occupancy?: Service | boolean }
  /**
   * When supplied, the camera has a {@link Service.Microphone}. Set `twoWayAudio` to add a
   * {@link Service.Speaker} as well, for talking through the camera. Leave it out for a camera
   * without audio.
   */
  audio?: { twoWayAudio?: boolean }
  /**
   * Options regarding modern recording (HomeKit Secure Video 3).
   */
  recording: ModernRecordingOptions
  /**
   * Optional characteristics of the {@link Service.CameraGlobalOperatingMode} service:
   * Manually Disabled (added to the capabilities service as well), Night Vision and
   * Third Party Camera Active.
   */
  operatingMode?: {
    exposeManuallyDisabled?: boolean
    exposeNightVision?: boolean
    exposeThirdPartyCameraActive?: boolean
  }
  /**
   * Optional characteristics of the motion sensor: Motion Enabled and Contributing Sensors.
   * Both require `sensors.motion`.
   */
  motion?: { exposeMotionEnabled?: boolean, exposeContributingSensors?: boolean }
  /**
   * When supplied, the {@link Service.CameraMotionZones} service is added, and the delegate
   * hears the zones a HomeKit controller configures and whether they are active.
   */
  zones?: { delegate: ModernCameraZonesDelegate }
}

/**
 * Describes the RTP live view offered to HomeKit controllers on the local network.
 *
 * @group Camera
 */
export interface ModernRTPStreamingOptions {
  /**
   * Amount of parallel RTP streams the camera is capable of running. Apple's guide asks for five.
   *
   * Default value: 1
   */
  cameraStreamCount?: number
  /**
   * The SRTP crypto suites the camera supports. The modern camera services require
   * {@link SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80}.
   */
  supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80]
}

/**
 * Describes the WebRTC live view offered for viewing through a home hub.
 *
 * @group Camera
 */
export interface ModernWebRTCStreamingOptions {
  /**
   * Amount of parallel WebRTC sessions, from 1 through 255. Apple's guide asks for six.
   */
  maxSessions: number
}

/**
 * Options regarding modern recording. HAP-NodeJS keeps the recording identity, answers the home
 * hub's upload commands and makes the uploads, while the camera supplies the media.
 *
 * @group Camera
 */
export interface ModernRecordingOptions {
  /**
   * Delegate which supplies the home hub's analysis stream and the fragments a clip is published from.
   */
  media: { delegate: ModernRecordingMediaDelegate }
  /**
   * The User-Agent of each request to the home hub's ingest service, sent as
   * `HKSV/3.0 <software> (<vendor>; <model>; <firmware>)`. Read at each upload, so it
   * follows changes to the accessory information.
   */
  userAgent: () => ModernIngestUserAgent
  /**
   * Called after the camera was reset, once HAP-NodeJS has forgotten its recording identity.
   */
  onFactoryReset?: () => void
}

/**
 * The parts of the ingest User-Agent. Characters the format cannot carry are replaced.
 *
 * @group Camera
 */
export interface ModernIngestUserAgent {
  /**
   * The accessory software and its version, like `HomeHelper-1.0`.
   */
  software: string
  /**
   * The accessory's manufacturer.
   */
  vendor: string
  /**
   * The accessory's model.
   */
  model: string
  /**
   * As the accessory information's Firmware Revision states it.
   */
  firmwareVersion: string
}

/**
 * A Buffer Upload command and how HAP-NodeJS answered it, with a Clip ID or with a refusal.
 * Emitted as the controller's `recording-upload-command` event.
 *
 * @group Camera
 */
export interface ModernUploadCommandResult {
  /**
   * The home hub's upload session.
   */
  sessionID: bigint
  /**
   * The command: Start, Start-and-Stop or Stop.
   */
  command: ModernBufferUploadCommand
  /**
   * The Clip ID HAP-NodeJS answered with. Absent when it refused the command.
   */
  clipID?: bigint
  /**
   * Why HAP-NodeJS refused the command.
   */
  refusal?: string
}

/**
 * How a clip's upload ended. Emitted as the controller's `recording-upload` event.
 *
 * @group Camera
 */
export interface ModernUploadResult {
  /**
   * The home hub's upload session.
   */
  sessionID: bigint
  /**
   * The Clip ID the upload was answered with.
   */
  clipID: bigint
  /**
   * How the upload ended: `finished` once every track's final playlist was accepted,
   * `refused` when the ingest service turned it down, `empty` when the recording ended
   * before there was anything to publish, or `failed`.
   */
  end: 'empty' | 'failed' | 'finished' | 'refused'
  /**
   * How the upload ended, described in words for a log.
   */
  reason: string
  /**
   * The error reported to the home hub for a failed or refused upload.
   */
  error?: ModernCMAFError
}

/**
 * The camera's imaging sensor, as the Camera Capabilities and stream management services
 * describe it.
 *
 * @group Camera
 */
export interface ModernImagingSensor {
  /**
   * Identifies the sensor. The stream management services, snapshots and recordings name it by this UUID.
   */
  sensorUUID: string
  /**
   * Names the stream management services, and the camera in HAP-NodeJS's debug output.
   */
  name?: string
  /**
   * The sensor's full image size, in pixels.
   */
  dimensions: { width: number, height: number }
  sensorType: ModernSensorType
  sensorIntent: ModernSensorIntent
  /**
   * The video formats the sensor produces, as the Camera Capabilities service lists them.
   */
  videoStreamCapabilities: ModernVideoCapability[]
  /**
   * What the sensor offers over RTP: codecs, payload types and tiers.
   */
  rtp: ModernStreamAdvertisement
  /**
   * What the sensor offers over WebRTC: codecs, payload types and tiers.
   */
  webrtc: ModernStreamAdvertisement
}

/**
 * @group Camera
 */
export interface ModernVideoCapability {
  identifier: string
  quality: ModernVideoQuality
  width: number
  height: number
  fps: number
  averageBitrateKbps: number
  peakBitrateKbps: number
}

/**
 * The video and audio a sensor offers on one transport.
 *
 * @group Camera
 */
export interface ModernStreamAdvertisement {
  video: { codec: ModernVideoCodecType, pt: number, tiers: ModernVideoStreamTier[] }
  audio: { codec: ModernAudioCodecType, pt: number, tiers: [ModernAudioStreamTier] }
}

/**
 * One video tier of a transport. A HomeKit controller selects the tier of each stream.
 *
 * @group Camera
 */
export interface ModernVideoStreamTier {
  tierID: number
  quality: ModernVideoQuality
  width: number
  height: number
  fps: number
  targetAverageBitrateKbps: number
}

/**
 * The audio tier of a transport. Its audio fields are named as in {@link AudioInfo}, and
 * {@link ModernAudioInfo} adds the codec, payload type and SSRC for a stream request.
 *
 * @group Camera
 */
export interface ModernAudioStreamTier {
  tierID: number
  targetAverageBitrateBps: number
  /**
   * In kHz.
   */
  sample_rate: 16 | 24 | 32 | 48
  /**
   * In bits per sample.
   */
  bit_depth: 8 | 16 | 24
  /**
   * In milliseconds.
   */
  packet_time: 20
  /**
   * The number of channels.
   */
  channel: 1
}

/**
 * The motion zones a HomeKit controller configured.
 *
 * @group Camera
 */
export interface ModernCameraZones {
  version: 2
  zones: Array<{
    method: ModernZoneApplicationMethod
    polygons: Array<{ identifier: string, vertices: Array<{ x: number, y: number }> }>
  }>
}

/**
 * The UUIDs of the sensors that contribute to the motion sensor's detection.
 *
 * @group Camera
 */
export type ModernContributingSensors = string[]

/**
 * Delegate which hears the motion zones a HomeKit controller configures.
 *
 * @group Camera
 */
export interface ModernCameraZonesDelegate {
  /**
   * Called with the zones a HomeKit controller wrote, or with `undefined` once they are
   * removed. Also called on restore, when zones were saved.
   */
  updateZonesConfiguration(configuration: ModernCameraZones | undefined): void
  /**
   * Called when the zones are switched on or off. Also called on restore, when they were on.
   */
  updateZonesActive(active: boolean): void
}

/**
 * @group Camera
 */
export interface ModernSnapshotRequest extends SnapshotRequest {
  /**
   * The imaging sensor an HDS snapshot asks for, when it names one.
   */
  sensorUUID?: string
}

/**
 * Delegate which answers snapshot requests.
 *
 * @group Camera
 */
export interface ModernSnapshotDelegate {
  /**
   * This method is called when a HomeKit controller requests a snapshot image of the camera.
   * The handler must respect the image height and width given in the {@link ModernSnapshotRequest},
   * and the returned Buffer (via the callback) must be encoded in jpeg.
   *
   * HAP-NodeJS warns about a slow handler after 8 seconds and fails the request 17 seconds later.
   *
   * @param request - Request containing the image size and, over HDS, the sensor.
   * @param callback - Callback supplied with the resulting Buffer.
   */
  handleSnapshotRequest(request: ModernSnapshotRequest, callback: SnapshotRequestCallback): void
}

/**
 * @group Camera
 */
export interface ModernPrepareStreamRequest extends Omit<PrepareStreamRequest, 'video' | 'audio'> {
  /**
   * The imaging sensor the stream is for.
   */
  sensorUUID: string
  video: Omit<PrepareStreamRequest['video'], 'proxy_rtp' | 'proxy_rtcp'>
  audio: Omit<PrepareStreamRequest['audio'], 'proxy_rtp' | 'proxy_rtcp'>
}

/**
 * @group Camera
 */
export interface ModernSourceResponse extends SourceResponse { srtp_key: Buffer, srtp_salt: Buffer }

/**
 * @group Camera
 */
export interface ModernPrepareStreamResponse {
  /**
   * When set, replaces the local address HAP-NodeJS would otherwise send to the HomeKit
   * controller as the RTP endpoint.
   */
  addressOverride?: string
  video: ModernSourceResponse
  audio: ModernSourceResponse
}

/**
 * @group Camera
 */
export type ModernPrepareStreamCallback = (error?: Error, response?: ModernPrepareStreamResponse) => void
/**
 * @group Camera
 */
export type ModernVideoInfo = ModernVideoStreamTier & { codec: ModernVideoCodecType, pt: number, ssrc: number }

/**
 * @group Camera
 */
export type ModernAudioInfo = ModernAudioStreamTier & { codec: ModernAudioCodecType, pt: number, ssrc: number }

/**
 * @group Camera
 */
export type ModernStreamingRequest
  = | { sessionID: string, sensorUUID: string, type: StreamRequestTypes.START, video: ModernVideoInfo, audio: ModernAudioInfo }
    | { sessionID: string, sensorUUID: string, type: StreamRequestTypes.RECONFIGURE, video: ModernVideoInfo, audio: ModernAudioInfo }
    | { sessionID: string, sensorUUID: string, type: StreamRequestTypes.STOP }
/**
 * Delegate which prepares, starts, reconfigures and stops the sessions of the RTP live view.
 *
 * @group Camera
 */
export interface ModernRTPStreamingDelegate {
  /**
   * Called when a HomeKit controller sets up a stream. Prepare its ports and keys, and answer
   * with where the camera sends from.
   */
  prepareStream(request: ModernPrepareStreamRequest, callback: ModernPrepareStreamCallback): void
  /**
   * Called to start, reconfigure or stop a prepared stream, with the tiers the HomeKit
   * controller selected.
   */
  handleStreamRequest(request: ModernStreamingRequest, callback: StreamRequestCallback): void
}

/**
 * @group Camera
 */
export type ModernOperationCallback = (error?: Error) => void
/**
 * @group Camera
 */
export type ModernResultCallback<T> = (error?: Error, response?: T) => void
/**
 * @group Camera
 */
export interface ModernWebRTCSessionRequest { sessionID: string, sensorUUID: string }

/**
 * @group Camera
 */
export interface ModernICECandidate { candidate: string, sdpMid?: string, sdpMLineIndex?: number }

/**
 * @group Camera
 */
export interface ModernSFrameKey { key: Buffer, kid: bigint }

/**
 * @group Camera
 */
export interface ModernWebRTCOfferOptions { sframeEnabled: boolean }

/**
 * @group Camera
 */
export interface ModernWebRTCOffer {
  sdpOffer: string
  additionalCandidates?: ModernICECandidate[]
  sframeConfiguration?: ModernSFrameKey
}

/**
 * @group Camera
 */
export interface ModernWebRTCReofferResult { sdpAnswer: string, sframeConfiguration?: ModernSFrameKey }

/**
 * Delegate which handles WebRTC live view sessions, for viewing through a home hub.
 *
 * @group Camera
 */
export interface ModernWebRTCStreamingDelegate {
  /**
   * Called when a home hub asks for an offer to open a session. Answer with the camera's SDP offer.
   */
  handleOfferRequest(request: ModernWebRTCSessionRequest & { options: ModernWebRTCOfferOptions },
    callback: ModernResultCallback<ModernWebRTCOffer>): void
  /**
   * Called with the home hub's SDP answer to the camera's offer. Call back once the peer
   * connection and its transport security are established. The camera need not be sending
   * media yet.
   */
  handleAnswerRequest(request: ModernWebRTCSessionRequest & { sdpAnswer: string, additionalCandidates: ModernICECandidate[] },
    callback: ModernOperationCallback): void
  /**
   * Called when a home hub renegotiates a running session. Answer its offer with an SDP answer.
   */
  handleReofferRequest(request: ModernWebRTCSessionRequest & { sdpOffer: string, options: ModernWebRTCOfferOptions },
    callback: ModernResultCallback<ModernWebRTCReofferResult>): void
  /**
   * Called when the home hub adds or removes SFrame keys for the media a session receives.
   */
  handleSessionUpdateRequest(request: ModernWebRTCSessionRequest & { receiveKeysToAdd: ModernSFrameKey[], receiveKIDsToRemove: bigint[] },
    callback: ModernOperationCallback): void
  /**
   * Called when a home hub ends a session.
   */
  handleEndRequest(request: ModernWebRTCSessionRequest, callback: ModernOperationCallback): void
}

/**
 * One packet of the home hub's analysis stream, which sends the initialization, then
 * media fragments, then a final packet with `isLast`. The home hub dates the stream
 * by the `prft` box of its first media fragment and the media durations after
 * it, and the hub's upload commands name times on that chain.
 *
 * @group Camera
 */
export interface ModernRecordingPacket {
  /**
   * The packet's bytes.
   */
  data: Buffer
  /**
   * Set on the last packet, which may carry no data.
   */
  isLast: boolean
  /**
   * Where a media fragment sits in its recording. HAP-NodeJS dates it as the home hub
   * does and selects clips by it, so a media fragment without one cannot be selected.
   */
  fragment?: ModernFragmentReference
}

/**
 * A recorded fragment, by the delegate's recording key and its position in that recording.
 *
 * @group Camera
 */
export interface ModernFragmentReference {
  /**
   * The delegate's key for the recording. HAP-NodeJS only compares it.
   */
  recording: number
  /**
   * Counted from 0 in recording order, with no gaps.
   */
  index: number
}

/**
 * What a home hub's Buffer Upload Start asks for.
 *
 * @group Camera
 */
export interface ModernClipRequest {
  /**
   * The first fragment of a timed Start. Absent for an untimed one, which takes the current recording or starts one.
   */
  from?: ModernFragmentReference
  /**
   * The home hub's upload session.
   */
  sessionID: bigint
  /**
   * Set when the command was a Start-and-Stop.
   */
  startAndStop: boolean
}

/**
 * A clip's media in the clear, as `data`: its initialization segment, or a media
 * fragment with `index`, the fragment's position in its recording, as the analysis
 * stream sent it. `recordedAt` is when it was recorded, in milliseconds since the epoch.
 *
 * @group Camera
 */
export type ModernClipSegment
  = | { kind: 'initialization', data: Buffer, recordedAt?: number }
    | { kind: 'fragment', data: Buffer, index: number, recordedAt?: number }

/**
 * A recording HAP-NodeJS is publishing part of. It is kept until {@link release}.
 *
 * @group Camera
 */
export interface ModernRecordingClip {
  /**
   * The initialization, then each fragment from the requested one on, in order,
   * as it is recorded. Ends once the recording has ended and every fragment has
   * been yielded, or when `signal` aborts, which it does once HAP-NodeJS needs no
   * more of them, as when a Stop has bounded the clip or the upload has ended.
   */
  segments(signal: AbortSignal): AsyncIterable<ModernClipSegment>
  /**
   * Resolves once the camera has stopped recording.
   */
  readonly recordingEnded: Promise<void>
  /**
   * Called for the home hub's untimed Stop, or an untimed Start-and-Stop. End the recording now.
   */
  stopRecording(reason: string): void
  /**
   * Called once HAP-NodeJS has finished with the clip, published or not.
   */
  release(): void
}

/**
 * A home hub's Buffer Activity command, which gives its verdict on a span of the analysis stream.
 *
 * @group Camera
 */
export interface ModernBufferActivityRequest { start: bigint, duration: bigint, activity: ModernBufferActivity }

/**
 * The camera's side of modern recording, which supplies media only. HAP-NodeJS keeps
 * the recording identity, answers the home hub's upload commands and publishes the clips.
 *
 * The analysis stream and the clips carry the same fragmented MP4 media. The
 * initialization holds one H.264 or HEVC video track and, optionally, one AAC
 * audio track. Each media fragment carries video in one or more `moof` and
 * `mdat` pairs, each optionally after `styp` and `prft` boxes, with offsets
 * relative to its `moof` (default-base-is-moof), and each track's decode timeline
 * continues from one fragment to the next. A clip must start on a fragment that
 * begins with a video sync sample. Fragments are counted from 0 in each
 * recording, and a clip yields each one with the index the analysis stream
 * sent it with.
 *
 * @example
 * ```ts
 * const delegate: ModernRecordingMediaDelegate = {
 *   updateRecordingActive: active => camera.setRecordingAllowed(active),
 *   async* handleRecordingStreamRequest(streamId, signal) {
 *     yield { data: camera.initialization, isLast: false }
 *     for await (const fragment of camera.fragments(signal)) {
 *       yield { data: fragment.data, isLast: false, fragment: { recording: fragment.recording, index: fragment.index } }
 *     }
 *     yield { data: Buffer.alloc(0), isLast: true }
 *   },
 *   closeRecordingStream: streamId => camera.stopAnalysis(streamId),
 *   openClip: async request => camera.clip(request.from),
 * }
 * ```
 *
 * @group Camera
 */
export interface ModernRecordingMediaDelegate {
  /**
   * Called when the home allows or stops this camera's recording. Also called on restore,
   * when recording was allowed.
   */
  updateRecordingActive(active: boolean): void
  /**
   * Called when recordings start or stop including audio. Also called on restore, when they
   * included it.
   */
  updateRecordingAudioActive?(active: boolean): void
  /**
   * Called when the home hub opens its analysis stream. Yield the initialization, then media
   * fragments with their {@link ModernFragmentReference}, then a final packet.
   */
  handleRecordingStreamRequest(streamId: number, signal?: AbortSignal): AsyncGenerator<ModernRecordingPacket>
  /**
   * Called when the home hub acknowledged the end of an analysis stream.
   */
  acknowledgeStream?(streamId: number): void
  /**
   * Called when an analysis stream closed, by the home hub with its reason, or without a
   * reason when its connection ended.
   */
  closeRecordingStream(streamId: number, reason: HDSProtocolSpecificErrorReason | undefined): void
  /**
   * Called when a Buffer Upload Start asks for part of a recording. Reject to refuse it, which
   * spends no session number. Keep what the clip needs until it is released.
   */
  openClip(request: ModernClipRequest): Promise<ModernRecordingClip>
  /**
   * Called with the home hub's verdict on a span it analyzed, for diagnostics. HAP-NodeJS applies the verdict itself.
   */
  handleBufferActivity?(request: ModernBufferActivityRequest): void
}

/**
 * An event in the home hub's event queue: an upload session's start, stop or failure, or a
 * change of motion.
 *
 * @group Camera
 */
export type ModernRecordingEvent
  = | { type: ModernBufferEventType.SESSION_START, cmafSessionID: bigint }
    | { type: ModernBufferEventType.SESSION_STOP, cmafSessionID: bigint }
    | { type: ModernBufferEventType.MOTION, active: boolean }
    | { type: ModernBufferEventType.ERROR, cmafSessionID: bigint, error: ModernCMAFError }

function integer(value: number, max: number, field: string, min = 0): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer from ${min} through ${max}`)
  }
}
function enumeration(value: number, allowed: readonly number[], field: string): void {
  if (!allowed.includes(value)) {
    throw new Error(`Invalid ${field}`)
  }
}
function dimensions(value: { width: number, height: number }, field: string): void {
  if (!value) {
    throw new Error(`Missing ${field}`)
  }
  integer(value.width, 65535, `${field}.width`, 1)
  integer(value.height, 65535, `${field}.height`, 1)
}
function identity(value: string, field: string): void {
  if (typeof value !== 'string' || !uuid.isValid(value)) {
    throw new Error(`Invalid ${field} UUID`)
  }
}
function methods(value: unknown, fields: string[], group: string): void {
  for (const field of fields) {
    if (!value || typeof (value as Record<string, unknown>)[field] !== 'function') {
      throw new TypeError(`${group}.${field} must be a function`)
    }
  }
}

/**
 * Checks a modern camera's options and throws for one that is invalid. Where they fall short of
 * Apple's guide, it warns and leaves them as they are.
 */
export function validateModernCameraOptions(options: ModernCameraControllerOptions): void {
  if (!options?.capabilities) {
    throw new Error('Missing camera capabilities declaration')
  }
  integer(options.capabilities.version, 255, 'capabilities.version')
  const sensor = options.imagingSensor
  if (!sensor) {
    throw new Error('Missing imagingSensor declaration')
  }
  identity(sensor.sensorUUID, 'imagingSensor.sensorUUID')
  dimensions(sensor.dimensions, 'imagingSensor.dimensions')
  enumeration(sensor.sensorType, [0, 1, 255], 'sensor type')
  enumeration(sensor.sensorIntent, [0, 1, 2, 255], 'sensor intent')
  if (sensor.name !== undefined && typeof sensor.name !== 'string') {
    throw new TypeError('imagingSensor.name must be a string')
  }
  if (!Array.isArray(sensor.videoStreamCapabilities) || sensor.videoStreamCapabilities.length === 0) {
    throw new Error('Missing videoStreamCapabilities')
  }
  const identifiers = new Set<string>()
  for (const capability of sensor.videoStreamCapabilities) {
    identity(capability.identifier, 'video capability')
    const key = capability.identifier.toUpperCase()
    if (identifiers.has(key)) {
      throw new Error('Duplicate video capability UUID')
    }
    identifiers.add(key)
    dimensions(capability, 'video capability')
    enumeration(capability.quality, [1, 2, 3, 4], 'video capability quality')
    integer(capability.fps, 255, 'video capability fps', 1)
    integer(capability.averageBitrateKbps, 0xFFFFFFFF, 'video capability average bitrate', 1)
    integer(capability.peakBitrateKbps, 0xFFFFFFFF, 'video capability peak bitrate', 1)
    if (capability.peakBitrateKbps < capability.averageBitrateKbps) {
      throw new Error('Video capability peak bitrate is below its average bitrate')
    }
  }
  for (const transport of ['rtp', 'webrtc'] as const) {
    const advertisement = sensor[transport]
    if (!advertisement?.video || !advertisement.audio) {
      throw new Error(`Missing explicit ${transport} advertisement`)
    }
    enumeration(advertisement.video.codec, [1, 2], `${transport} video codec`)
    enumeration(advertisement.audio.codec, [3], `${transport} audio codec`)
    integer(advertisement.video.pt, 255, `${transport} video payload type`)
    integer(advertisement.audio.pt, 255, `${transport} audio payload type`)
    if (!Array.isArray(advertisement.video.tiers) || advertisement.video.tiers.length === 0) {
      throw new Error(`Missing ${transport} video tiers`)
    }
    if (!Array.isArray(advertisement.audio.tiers) || advertisement.audio.tiers.length !== 1) {
      throw new Error(`${transport} must declare exactly one audio tier`)
    }
    const tiers = new Set<number>()
    for (const tier of advertisement.video.tiers) {
      integer(tier.tierID, 0xFFFFFFFF, `${transport} video tier ID`)
      if (tiers.has(tier.tierID)) {
        throw new Error(`Duplicate ${transport} video tier ID`)
      }
      tiers.add(tier.tierID)
      enumeration(tier.quality, [1, 2, 3, 4], `${transport} video quality`)
      dimensions(tier, `${transport} video tier`)
      integer(tier.fps, 255, `${transport} video tier fps`, 1)
      integer(tier.targetAverageBitrateKbps, 0xFFFFFFFF, `${transport} video bitrate`, 1)
    }
    const audio = advertisement.audio.tiers[0]
    integer(audio.tierID, 0xFFFFFFFF, `${transport} audio tier ID`)
    integer(audio.targetAverageBitrateBps, 0xFFFFFFFF, `${transport} audio bitrate`, 1)
    enumeration(audio.sample_rate, [16, 24, 32, 48], `${transport} audio sample rate`)
    enumeration(audio.bit_depth, [8, 16, 24], `${transport} audio bit depth`)
    enumeration(audio.packet_time, [20], `${transport} audio packet time`)
    enumeration(audio.channel, [1], `${transport} audio channels`)
  }
  if (!options.streaming?.rtp?.options || !options.streaming.webrtc?.options) {
    throw new Error('Both RTP and WebRTC bindings are required')
  }
  const suites = options.streaming.rtp.options.supportedCryptoSuites
  if (!Array.isArray(suites) || suites.length !== 1 || suites[0] !== SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80) {
    throw new Error('Modern RTP requires AES_CM_128_HMAC_SHA1_80')
  }
  const rtpCount = options.streaming.rtp.options.cameraStreamCount === undefined
    ? 1
    : options.streaming.rtp.options.cameraStreamCount
  integer(rtpCount, Number.MAX_SAFE_INTEGER, 'RTP cameraStreamCount', 1)
  integer(options.streaming.webrtc.options.maxSessions, 255, 'WebRTC maxSessions', 1)
  methods(options.snapshots?.delegate, ['handleSnapshotRequest'], 'snapshots')
  methods(options.streaming.rtp.delegate, ['prepareStream', 'handleStreamRequest'], 'RTP')
  methods(options.streaming.webrtc.delegate, [
    'handleOfferRequest',
    'handleAnswerRequest',
    'handleReofferRequest',
    'handleSessionUpdateRequest',
    'handleEndRequest',
  ], 'WebRTC')
  methods(options.recording?.media?.delegate, [
    'updateRecordingActive',
    'handleRecordingStreamRequest',
    'closeRecordingStream',
    'openClip',
  ],
  'recording.media')
  if (typeof options.recording?.userAgent !== 'function') {
    throw new TypeError('recording.userAgent must be a function')
  }
  if (options.zones) {
    methods(options.zones.delegate, ['updateZonesConfiguration', 'updateZonesActive'], 'zones')
  }
  if (options.recording.onFactoryReset !== undefined && typeof options.recording.onFactoryReset !== 'function') {
    throw new TypeError('recording.onFactoryReset must be a function')
  }
  for (const group of [options.audio, options.operatingMode, options.motion]) {
    if (group !== undefined && (!group || typeof group !== 'object')) {
      throw new TypeError('audio, operatingMode and motion must be objects')
    }
    for (const value of Object.values(group ?? {})) {
      if (value !== undefined && typeof value !== 'boolean') {
        throw new TypeError('The audio, operatingMode and motion options must be boolean')
      }
    }
  }
  for (const value of Object.values(options.sensors ?? {})) {
    if (typeof value !== 'boolean' && !(value instanceof Service) && value !== undefined) {
      throw new TypeError('sensors.motion and sensors.occupancy must be a Service or a boolean')
    }
  }
  if ((options.motion?.exposeMotionEnabled || options.motion?.exposeContributingSensors) && !options.sensors?.motion) {
    throw new Error('motion.exposeMotionEnabled and motion.exposeContributingSensors need sensors.motion')
  }
  // a camera below Apple's guide still works, so these warn rather than throw
  const name = sensor.name || sensor.sensorUUID
  const guide = 'Apple\'s HomeKit Secure Video Open Source Compatibility Guide'
  if (rtpCount < 5) {
    console.warn(`[${name}] Allows ${String(rtpCount)} RTP stream(s); ${guide} asks for five`)
  }
  if (options.streaming.webrtc.options.maxSessions < 6) {
    console.warn(`[${name}] Allows ${String(options.streaming.webrtc.options.maxSessions)} WebRTC session(s); ${guide} asks for six`)
  }
  if ([sensor.rtp, sensor.webrtc].some(value => value.video.codec !== ModernVideoCodecType.H265)) {
    console.warn(`[${name}] Does not stream H.265 on both RTP and WebRTC; ${guide} requires it`)
  }
  if ([sensor.rtp, sensor.webrtc].some(value => value.video.tiers.length < 3)) {
    console.warn(`[${name}] Offers fewer than three video tiers on RTP or WebRTC; ${guide} asks for three`)
  }
  if ([sensor.rtp, sensor.webrtc].some(value => value.audio.tiers[0].sample_rate !== 48)) {
    console.warn(`[${name}] Does not offer 48 kHz Opus audio on both RTP and WebRTC; ${guide} asks for it`)
  }
}
