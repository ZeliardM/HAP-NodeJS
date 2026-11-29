import type { ModernCameraZones, ModernImagingSensor, ModernStreamAdvertisement } from './ModernCameraOptions.js'

import { Buffer } from 'node:buffer'

import * as tlv from '../../util/tlv.js'
import * as uuid from '../../util/uuid.js'

// Apple HomeKit Secure Video Open Source Compatibility Guide, section 4. uint64
// values stay bigint, and repeated nested values are separated by TLV delimiters

function integer(value: number, max: number): void {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new RangeError('Invalid modern camera unsigned integer')
  }
}

function readUInt8(buffer: Buffer, allowed?: readonly number[]): number {
  if (buffer.length !== 1) {
    throw new Error('Invalid modern camera uint8 width')
  }
  const value = buffer[0]
  if (allowed && !allowed.includes(value)) {
    throw new Error('Invalid modern camera enumeration')
  }
  return value
}

function readCompactUInt32(buffer: Buffer): number {
  if (![1, 2, 4].includes(buffer.length)) {
    throw new Error('Invalid modern camera uint32 width')
  }
  return tlv.readVariableUIntLE(buffer)
}

function readUInt16(buffer: Buffer): number {
  if (buffer.length !== 2) {
    throw new Error('Invalid modern camera uint16 width')
  }
  return buffer.readUInt16LE(0)
}

function readFixedUInt32(buffer: Buffer): number {
  if (buffer.length !== 4) {
    throw new Error('Invalid modern camera uint32 width')
  }
  return buffer.readUInt32LE(0)
}

function writeUInt16(value: number): Buffer {
  integer(value, 65535)
  return tlv.writeUInt16(value)
}

function writeUInt32(value: number): Buffer {
  integer(value, 0xFFFFFFFF)
  return tlv.writeUInt32(value)
}

function data(value: Buffer, description: string): Buffer {
  if (!Buffer.isBuffer(value) || !value.length) {
    throw new Error(`Missing or invalid ${description}`)
  }
  return value
}

function readUUID(buffer: Buffer): string {
  if (buffer.length !== 16) {
    throw new Error('Invalid modern camera UUID width')
  }
  return uuid.unparse(buffer)
}

function writeUUID(value: string): Buffer {
  if (!uuid.isValid(value)) {
    throw new Error('Invalid modern camera UUID')
  }
  return uuid.write(value)
}

function writeEnum(value: number, allowed: readonly number[]): Buffer {
  if (!allowed.includes(value)) {
    throw new Error('Invalid modern camera enumeration')
  }
  return Buffer.from([value])
}

function writeUInt8(value: number): Buffer {
  integer(value, 255)
  const buffer = Buffer.alloc(1)
  buffer.writeUInt8(value, 0)
  return buffer
}

function writeUInt64(value: bigint): Buffer {
  const buffer = Buffer.alloc(8)
  if (typeof value !== 'bigint') {
    throw new TypeError('uint64 values must be bigint')
  }
  buffer.writeBigUInt64LE(value, 0)
  return buffer
}

function readUInt64(buffer: Buffer): bigint {
  if (buffer.length === 0 || buffer.length > 8) {
    throw new RangeError(`a uint64 field must hold 1 to 8 bytes, not ${buffer.length}`)
  }
  let value = 0n
  for (let index = buffer.length - 1; index >= 0; index--) {
    value = (value << 8n) | BigInt(buffer[index])
  }
  return value
}

function writeBool(value: boolean): Buffer {
  if (typeof value !== 'boolean') {
    throw new TypeError('Modern camera boolean must be boolean')
  }
  return Buffer.from([
    value ? 1 : 0,
  ])
}

function readBool(buffer: Buffer): boolean {
  return readUInt8(buffer, [0, 1]) === 1
}

function asBufferList(entry: Buffer | Buffer[] | undefined): Buffer[] {
  if (entry === undefined) {
    return []
  }
  return (Array.isArray(entry)
    ? entry
    : [entry]).filter(buffer => buffer.length > 0)
}

function requiredList(entry: Buffer | Buffer[] | undefined, description: string): Buffer[] {
  if (entry === undefined) {
    throw new Error(`Missing ${description}`)
  }
  return asBufferList(entry)
}

function expect(entry: Buffer | Buffer[] | undefined, description: string): Buffer {
  if (entry === undefined || Array.isArray(entry)) {
    throw new Error(`Invalid modern camera TLV: missing or malformed ${description}`)
  }
  return entry
}

function optional(entry: Buffer | Buffer[] | undefined, description: string): Buffer | undefined {
  if (entry === undefined) {
    return undefined
  }
  if (Array.isArray(entry)) {
    throw new TypeError(`Invalid modern camera TLV: unexpectedly repeated ${description}`)
  }
  return entry
}

// ---------------------------------- stream tiers (guide §4.3, §4.4, §4.23, §4.24) ----------------------------------

/**
 * The video codec of a stream tier.
 *
 * @group Camera
 */
export enum ModernVideoCodecType {
  H264 = 1,
  H265 = 2,
}

/**
 * How a video tier ranks against the sensor's others, from highest to low.
 *
 * @group Camera
 */
export enum ModernVideoQuality {
  HIGHEST = 1,
  HIGH = 2,
  MEDIUM = 3,
  LOW = 4,
}

/**
 * The audio codec of a stream tier. The modern camera services stream Opus only.
 *
 * @group Camera
 */
export enum ModernAudioCodecType {
  OPUS = 3,
}

export enum AudioTierSampleRate {
  KHZ_16 = 1,
  KHZ_24 = 2,
  KHZ_32 = 3,
  KHZ_48 = 4,
}

export enum AudioTierBitDepth {
  BIT_8 = 1,
  BIT_16 = 2,
  BIT_24 = 3,
}

enum StreamTiersTypes { // shared by video and audio tier characteristics
  CODEC = 0x01,
  PAYLOAD_TYPE = 0x02,
  TIERS = 0x03,
}

enum VideoStreamTierTypes {
  IDENTIFIER = 0x01,
  QUALITY = 0x02,
  TARGET_AVERAGE_BITRATE = 0x03,
  WIDTH = 0x04,
  HEIGHT = 0x05,
  FRAME_RATE = 0x06,
}

enum AudioStreamTierTypes {
  IDENTIFIER = 0x01,
  TARGET_AVERAGE_BITRATE = 0x02,
  SAMPLE_RATE = 0x03,
  BIT_DEPTH = 0x04,
  PACKET_TIME = 0x05,
  NUMBER_OF_CHANNELS = 0x06,
}

export interface WireVideoStreamTier {
  identifier: number
  quality: ModernVideoQuality
  targetAverageBitrate: number
  width: number
  height: number
  frameRate: number
}

export interface SupportedVideoStreamTiersValue {
  codec: ModernVideoCodecType
  payloadType: number
  tiers: WireVideoStreamTier[]
}

export interface WireAudioStreamTier {
  identifier: number
  targetAverageBitrate: number
  sampleRate: AudioTierSampleRate
  bitDepth: AudioTierBitDepth
  packetTime: number
  numberOfChannels: number
}

export interface SupportedAudioStreamTiersValue {
  codec: ModernAudioCodecType
  payloadType: number
  tiers: WireAudioStreamTier[]
}

function encodeVideoStreamTier(tier: WireVideoStreamTier): Buffer {
  return tlv.encode(
    VideoStreamTierTypes.IDENTIFIER, writeUInt32(tier.identifier),
    VideoStreamTierTypes.QUALITY, writeEnum(tier.quality, [1, 2, 3, 4]),
    VideoStreamTierTypes.TARGET_AVERAGE_BITRATE, writeUInt32(tier.targetAverageBitrate),
    VideoStreamTierTypes.WIDTH, writeUInt16(tier.width),
    VideoStreamTierTypes.HEIGHT, writeUInt16(tier.height),
    VideoStreamTierTypes.FRAME_RATE, writeUInt8(tier.frameRate),
  )
}

function decodeVideoStreamTier(buffer: Buffer): WireVideoStreamTier {
  const entries = tlv.decodeWithLists(buffer)
  return {
    identifier: readFixedUInt32(expect(entries[VideoStreamTierTypes.IDENTIFIER], 'video tier identifier')),
    quality: readUInt8(expect(entries[VideoStreamTierTypes.QUALITY], 'video tier quality'), [1, 2, 3, 4]),
    targetAverageBitrate: readFixedUInt32(expect(entries[VideoStreamTierTypes.TARGET_AVERAGE_BITRATE], 'video tier bitrate')),
    width: readUInt16(expect(entries[VideoStreamTierTypes.WIDTH], 'video tier width')),
    height: readUInt16(expect(entries[VideoStreamTierTypes.HEIGHT], 'video tier height')),
    frameRate: readUInt8(expect(entries[VideoStreamTierTypes.FRAME_RATE], 'video tier frame rate')),
  }
}

export function encodeSupportedVideoStreamTiers(value: SupportedVideoStreamTiersValue): Buffer {
  if (!Array.isArray(value.tiers) || !value.tiers.length || new Set(value.tiers.map(tier => tier.identifier)).size !== value.tiers.length) {
    throw new Error('Missing or duplicate video tiers')
  }
  return tlv.encode(
    StreamTiersTypes.CODEC, writeEnum(value.codec, [1, 2]),
    StreamTiersTypes.PAYLOAD_TYPE, writeUInt8(value.payloadType),
    StreamTiersTypes.TIERS, value.tiers.map(encodeVideoStreamTier),
  )
}

export function decodeSupportedVideoStreamTiers(buffer: Buffer): SupportedVideoStreamTiersValue {
  const entries = tlv.decodeWithLists(buffer)
  const value = {
    codec: readUInt8(expect(entries[StreamTiersTypes.CODEC], 'video tiers codec'), [1, 2]),
    payloadType: readUInt8(expect(entries[StreamTiersTypes.PAYLOAD_TYPE], 'video tiers payload type')),
    tiers: requiredList(entries[StreamTiersTypes.TIERS], 'stream tiers').map(decodeVideoStreamTier),
  }
  encodeSupportedVideoStreamTiers(value)
  return value
}

function encodeAudioStreamTier(tier: WireAudioStreamTier): Buffer {
  return tlv.encode(
    AudioStreamTierTypes.IDENTIFIER, writeUInt32(tier.identifier),
    AudioStreamTierTypes.TARGET_AVERAGE_BITRATE, writeUInt32(tier.targetAverageBitrate),
    AudioStreamTierTypes.SAMPLE_RATE, writeEnum(tier.sampleRate, [1, 2, 3, 4]),
    AudioStreamTierTypes.BIT_DEPTH, writeEnum(tier.bitDepth, [1, 2, 3]),
    AudioStreamTierTypes.PACKET_TIME, writeEnum(tier.packetTime, [20]),
    AudioStreamTierTypes.NUMBER_OF_CHANNELS, writeEnum(tier.numberOfChannels, [1]),
  )
}

function decodeAudioStreamTier(buffer: Buffer): WireAudioStreamTier {
  const entries = tlv.decodeWithLists(buffer)
  return {
    identifier: readFixedUInt32(expect(entries[AudioStreamTierTypes.IDENTIFIER], 'audio tier identifier')),
    targetAverageBitrate: readFixedUInt32(expect(entries[AudioStreamTierTypes.TARGET_AVERAGE_BITRATE], 'audio tier bitrate')),
    sampleRate: readUInt8(expect(entries[AudioStreamTierTypes.SAMPLE_RATE], 'audio tier sample rate'), [1, 2, 3, 4]),
    bitDepth: readUInt8(expect(entries[AudioStreamTierTypes.BIT_DEPTH], 'audio tier bit depth'), [1, 2, 3]),
    packetTime: readUInt8(expect(entries[AudioStreamTierTypes.PACKET_TIME], 'audio tier packet time'), [20]),
    numberOfChannels: readUInt8(expect(entries[AudioStreamTierTypes.NUMBER_OF_CHANNELS], 'audio tier channels'), [1]),
  }
}

export function encodeSupportedAudioStreamTiers(value: SupportedAudioStreamTiersValue): Buffer {
  if (!Array.isArray(value.tiers) || value.tiers.length !== 1) {
    throw new Error('Exactly one audio tier is required')
  }
  return tlv.encode(
    StreamTiersTypes.CODEC, writeEnum(value.codec, [3]),
    StreamTiersTypes.PAYLOAD_TYPE, writeUInt8(value.payloadType),
    StreamTiersTypes.TIERS, value.tiers.map(encodeAudioStreamTier),
  )
}

export function decodeSupportedAudioStreamTiers(buffer: Buffer): SupportedAudioStreamTiersValue {
  const entries = tlv.decodeWithLists(buffer)
  const value = {
    codec: readUInt8(expect(entries[StreamTiersTypes.CODEC], 'audio tiers codec'), [3]),
    payloadType: readUInt8(expect(entries[StreamTiersTypes.PAYLOAD_TYPE], 'audio tiers payload type')),
    tiers: requiredList(entries[StreamTiersTypes.TIERS], 'stream tiers').map(decodeAudioStreamTier),
  }
  encodeSupportedAudioStreamTiers(value)
  return value
}

// ---------------------------------- camera capabilities (guide §4.5) ----------------------------------

/**
 * What kind of imaging sensor the Camera Capabilities service describes.
 *
 * @group Camera
 */
export enum ModernSensorType {
  UNKNOWN = 0,
  PRIMARY = 1,
  GENERIC = 255,
}

/**
 * What an imaging sensor is for, the camera's main view or a package view.
 *
 * @group Camera
 */
export enum ModernSensorIntent {
  UNKNOWN = 0,
  MAIN = 1,
  PACKAGE = 2,
  GENERIC = 255,
}

enum CameraCapabilitiesTypes {
  VERSION = 0x01,
  CAMERA_SENSORS = 0x02,
}

enum CameraSensorsTypes {
  CAMERA_SENSORS = 0x01,
}

enum SensorConfigurationTypes {
  SENSOR_DIMENSIONS = 0x01,
  SENSOR_UUID = 0x02,
  SENSOR_TYPE = 0x03,
  SENSOR_INTENT = 0x04,
  VIDEO_STREAM_CAPABILITIES = 0x05,
}

enum SensorDimensionsTypes {
  WIDTH = 0x01,
  HEIGHT = 0x02,
}

enum VideoStreamCapabilityTypes {
  IDENTIFIER = 0x01,
  VIDEO_QUALITY = 0x02,
  WIDTH = 0x03,
  HEIGHT = 0x04,
  FRAMES_PER_SECOND = 0x05,
  AVERAGE_BIT_RATE = 0x06,
  PEAK_BIT_RATE = 0x07,
}

export interface CameraVideoStreamCapability {
  identifier: string
  videoQuality: ModernVideoQuality
  width: number
  height: number
  framesPerSecond: number
  averageBitRate: number
  peakBitRate: number
}

export interface CameraSensorDescription {
  sensorUUID: string
  dimensions: {
    width: number
    height: number
  }
  sensorType: ModernSensorType
  sensorIntent: ModernSensorIntent
  videoStreamCapabilities: CameraVideoStreamCapability[]
}

export interface CameraCapabilitiesValue {
  version: number
  sensors: CameraSensorDescription[]
}

function encodeVideoStreamCapability(capability: CameraVideoStreamCapability): Buffer {
  return tlv.encode(
    VideoStreamCapabilityTypes.IDENTIFIER, writeUUID(capability.identifier),
    VideoStreamCapabilityTypes.VIDEO_QUALITY, writeEnum(capability.videoQuality, [1, 2, 3, 4]),
    VideoStreamCapabilityTypes.WIDTH, writeUInt16(capability.width),
    VideoStreamCapabilityTypes.HEIGHT, writeUInt16(capability.height),
    VideoStreamCapabilityTypes.FRAMES_PER_SECOND, writeUInt8(capability.framesPerSecond),
    VideoStreamCapabilityTypes.AVERAGE_BIT_RATE, writeUInt32(capability.averageBitRate),
    VideoStreamCapabilityTypes.PEAK_BIT_RATE, writeUInt32(capability.peakBitRate),
  )
}

function decodeVideoStreamCapability(buffer: Buffer): CameraVideoStreamCapability {
  const entries = tlv.decodeWithLists(buffer)
  return {
    identifier: readUUID(expect(entries[VideoStreamCapabilityTypes.IDENTIFIER], 'capability identifier')),
    videoQuality: readUInt8(expect(entries[VideoStreamCapabilityTypes.VIDEO_QUALITY], 'capability quality'), [1, 2, 3, 4]),
    width: readUInt16(expect(entries[VideoStreamCapabilityTypes.WIDTH], 'capability width')),
    height: readUInt16(expect(entries[VideoStreamCapabilityTypes.HEIGHT], 'capability height')),
    framesPerSecond: readUInt8(expect(entries[VideoStreamCapabilityTypes.FRAMES_PER_SECOND], 'capability fps')),
    averageBitRate: readFixedUInt32(expect(entries[VideoStreamCapabilityTypes.AVERAGE_BIT_RATE], 'capability average bit rate')),
    peakBitRate: readFixedUInt32(expect(entries[VideoStreamCapabilityTypes.PEAK_BIT_RATE], 'capability peak bit rate')),
  }
}

function encodeSensorConfiguration(sensor: CameraSensorDescription): Buffer {
  return tlv.encode(
    SensorConfigurationTypes.SENSOR_DIMENSIONS, tlv.encode(
      SensorDimensionsTypes.WIDTH, writeUInt16(sensor.dimensions.width),
      SensorDimensionsTypes.HEIGHT, writeUInt16(sensor.dimensions.height),
    ),
    SensorConfigurationTypes.SENSOR_UUID, writeUUID(sensor.sensorUUID),
    SensorConfigurationTypes.SENSOR_TYPE, writeEnum(sensor.sensorType, [0, 1, 255]),
    SensorConfigurationTypes.SENSOR_INTENT, writeEnum(sensor.sensorIntent, [0, 1, 2, 255]),
    SensorConfigurationTypes.VIDEO_STREAM_CAPABILITIES, sensor.videoStreamCapabilities.map(encodeVideoStreamCapability),
  )
}

function decodeSensorConfiguration(buffer: Buffer): CameraSensorDescription {
  const entries = tlv.decodeWithLists(buffer)
  const dimensions = tlv.decodeWithLists(expect(entries[SensorConfigurationTypes.SENSOR_DIMENSIONS], 'sensor dimensions'))
  return {
    sensorUUID: readUUID(expect(entries[SensorConfigurationTypes.SENSOR_UUID], 'sensor uuid')),
    dimensions: {
      width: readUInt16(expect(dimensions[SensorDimensionsTypes.WIDTH], 'sensor width')),
      height: readUInt16(expect(dimensions[SensorDimensionsTypes.HEIGHT], 'sensor height')),
    },
    sensorType: readUInt8(expect(entries[SensorConfigurationTypes.SENSOR_TYPE], 'sensor type'), [0, 1, 255]),
    sensorIntent: readUInt8(expect(entries[SensorConfigurationTypes.SENSOR_INTENT], 'sensor intent'), [0, 1, 2, 255]),
    videoStreamCapabilities: requiredList(entries[SensorConfigurationTypes.VIDEO_STREAM_CAPABILITIES], 'video stream capabilities')
      .map(decodeVideoStreamCapability),
  }
}

export function encodeCameraCapabilities(value: CameraCapabilitiesValue): Buffer {
  return tlv.encode(
    CameraCapabilitiesTypes.VERSION, writeUInt8(value.version),
    CameraCapabilitiesTypes.CAMERA_SENSORS, tlv.encode(
      CameraSensorsTypes.CAMERA_SENSORS, value.sensors.map(encodeSensorConfiguration),
    ),
  )
}

export function decodeCameraCapabilities(buffer: Buffer): CameraCapabilitiesValue {
  const entries = tlv.decodeWithLists(buffer)
  const sensorsContainer = tlv.decodeWithLists(expect(entries[CameraCapabilitiesTypes.CAMERA_SENSORS], 'camera sensors'))
  return {
    version: readUInt8(expect(entries[CameraCapabilitiesTypes.VERSION], 'capabilities version')),
    sensors: requiredList(sensorsContainer[CameraSensorsTypes.CAMERA_SENSORS], 'camera sensors').map(decodeSensorConfiguration),
  }
}

// ---------------------------------- contributing sensors (guide §4.6) ----------------------------------

enum ContributingSensorsTypes {
  SENSOR_LIST = 0x01,
}

enum ContributingSensorTypes {
  SENSOR_UUID = 0x01,
}

export function encodeContributingSensors(sensorUUIDs: string[]): Buffer {
  return tlv.encode(
    ContributingSensorsTypes.SENSOR_LIST,
    sensorUUIDs.map(sensorUUID => tlv.encode(ContributingSensorTypes.SENSOR_UUID, writeUUID(sensorUUID))),
  )
}

export function decodeContributingSensors(buffer: Buffer): string[] {
  const entries = tlv.decodeWithLists(buffer)
  return requiredList(entries[ContributingSensorsTypes.SENSOR_LIST], 'contributing sensors').map((entry) => {
    const sensor = tlv.decodeWithLists(entry)
    return readUUID(expect(sensor[ContributingSensorTypes.SENSOR_UUID], 'contributing sensor uuid'))
  })
}

// ---------------------------------- camera key management (guide §4.7, §4.8) ----------------------------------

enum CameraKeyTypes {
  KEY = 0x01,
  KEY_NUMBER = 0x02,
}

enum CameraKeyIDTypes {
  KEY_ID = 0x01,
}

export interface CameraKeyWrite {
  key: Buffer
  keyNumber: bigint
}

export function encodeCameraKey(value: CameraKeyWrite): Buffer {
  return tlv.encode(
    CameraKeyTypes.KEY, data(value.key, 'camera key'),
    CameraKeyTypes.KEY_NUMBER, writeUInt64(value.keyNumber),
  )
}

export function decodeCameraKey(buffer: Buffer): CameraKeyWrite {
  const entries = tlv.decodeWithLists(buffer)
  return {
    key: data(expect(entries[CameraKeyTypes.KEY], 'camera key'), 'camera key'),
    keyNumber: readUInt64(expect(entries[CameraKeyTypes.KEY_NUMBER], 'camera key number')),
  }
}

export function encodeCameraKeyID(keyID: bigint): Buffer {
  return tlv.encode(CameraKeyIDTypes.KEY_ID, writeUInt64(keyID))
}

export function decodeCameraKeyID(buffer: Buffer): bigint {
  const entries = tlv.decodeWithLists(buffer)
  return readUInt64(expect(entries[CameraKeyIDTypes.KEY_ID], 'camera key id'))
}

// ---------------------------------- buffer upload command (guide §4.9) ----------------------------------

/**
 * The command of a Buffer Upload write.
 *
 * @group Camera
 */
export enum ModernBufferUploadCommand {
  /**
   * Start uploading a clip, from the given time on.
   */
  START = 1,
  /**
   * Upload a span that has already happened.
   */
  START_AND_STOP = 2,
  /**
   * End the clip at the given time.
   */
  STOP = 3,
}

/**
 * How a Buffer Upload Stop ends a clip. A camera applies only `FINALIZE`.
 *
 * @group Camera
 */
export enum ModernBufferStopAction {
  PAUSE = 1,
  FINALIZE = 2,
}

enum BufferUploadCommandTypes {
  SESSION_ID = 0x01,
  COMMAND = 0x02,
  START = 0x03,
  STOP = 0x04,
  STOP_ACTION = 0x05,
}

enum BufferUploadResponseTypes {
  CLIP_ID = 0x01,
}

export interface BufferUploadCommandWrite {
  sessionID: bigint
  command: ModernBufferUploadCommand
  start?: bigint
  stop?: bigint
  stopAction?: ModernBufferStopAction
}

export function encodeBufferUploadCommand(value: BufferUploadCommandWrite): Buffer {
  const buffers: Buffer[] = [
    tlv.encode(BufferUploadCommandTypes.SESSION_ID, writeUInt64(value.sessionID)),
    tlv.encode(BufferUploadCommandTypes.COMMAND, writeEnum(value.command, [1, 2, 3])),
  ]
  if (value.start !== undefined) {
    buffers.push(tlv.encode(BufferUploadCommandTypes.START, writeUInt64(value.start)))
  }
  if (value.stop !== undefined) {
    buffers.push(tlv.encode(BufferUploadCommandTypes.STOP, writeUInt64(value.stop)))
  }
  if (value.stopAction !== undefined) {
    buffers.push(tlv.encode(BufferUploadCommandTypes.STOP_ACTION, writeEnum(value.stopAction, [1, 2])))
  }
  return Buffer.concat(buffers)
}

export function decodeBufferUploadCommand(buffer: Buffer): BufferUploadCommandWrite {
  const entries = tlv.decodeWithLists(buffer)
  const start = optional(entries[BufferUploadCommandTypes.START], 'upload start')
  const stop = optional(entries[BufferUploadCommandTypes.STOP], 'upload stop')
  const stopAction = optional(entries[BufferUploadCommandTypes.STOP_ACTION], 'upload stop action')
  return {
    sessionID: readUInt64(expect(entries[BufferUploadCommandTypes.SESSION_ID], 'upload session id')),
    command: readUInt8(expect(entries[BufferUploadCommandTypes.COMMAND], 'upload command'), [1, 2, 3]),
    start: start !== undefined
      ? readUInt64(start)
      : undefined,
    stop: stop !== undefined
      ? readUInt64(stop)
      : undefined,
    stopAction: stopAction !== undefined
      ? readUInt8(stopAction, [1, 2])
      : undefined,
  }
}

export function encodeBufferUploadResponse(clipID: bigint): Buffer {
  return tlv.encode(BufferUploadResponseTypes.CLIP_ID, writeUInt64(clipID))
}

export function decodeBufferUploadResponse(buffer: Buffer): bigint {
  const entries = tlv.decodeWithLists(buffer)
  return readUInt64(expect(entries[BufferUploadResponseTypes.CLIP_ID], 'upload clip id'))
}

// ---------------------------------- buffer activity command (guide §4.10) ----------------------------------

/**
 * A home hub's verdict on a span of the analysis stream.
 *
 * @group Camera
 */
export enum ModernBufferActivity {
  SHOULD_RECORD = 1,
  SHOULD_NOT_RECORD = 2,
}

enum BufferActivityCommandTypes {
  START = 0x01,
  DURATION = 0x02,
  ACTIVITY = 0x03,
}

export interface BufferActivityCommandWrite {
  start: bigint
  duration: bigint
  activity: ModernBufferActivity
}

export function encodeBufferActivityCommand(value: BufferActivityCommandWrite): Buffer {
  return tlv.encode(
    BufferActivityCommandTypes.START, writeUInt64(value.start),
    BufferActivityCommandTypes.DURATION, writeUInt64(value.duration),
    BufferActivityCommandTypes.ACTIVITY, writeEnum(value.activity, [1, 2]),
  )
}

export function decodeBufferActivityCommand(buffer: Buffer): BufferActivityCommandWrite {
  const entries = tlv.decodeWithLists(buffer)
  return {
    start: readUInt64(expect(entries[BufferActivityCommandTypes.START], 'activity start')),
    duration: readUInt64(expect(entries[BufferActivityCommandTypes.DURATION], 'activity duration')),
    activity: readUInt8(expect(entries[BufferActivityCommandTypes.ACTIVITY], 'activity'), [1, 2]),
  }
}

// ---------------------------------- buffer event command (guide §4.11) ----------------------------------

export enum BufferEventCommandType {
  QUERY = 1,
  ACKNOWLEDGE = 2,
}

export enum CameraBufferEventType {
  CMAF_SESSION_START = 1,
  CMAF_SESSION_STOP = 2,
  MOTION = 3,
  CMAF_ERROR = 4,
}

/**
 * The error a camera reports for a failed or refused upload, in the home hub's event queue
 * and in its upload results.
 *
 * @group Camera
 */
export enum ModernCMAFError {
  NONE = 0,
  UNKNOWN = 1,
  CANNOT_FIND_HOST = 2,
  CERT_CONNECTION_FAILURE = 3,
  CANNOT_CERTIFY = 4,
  INVALID_STATE = 5,
  REQUIRES_RETRY = 6,
  NO_RESPONSE = 7,
  MAX_SESSION_TIME_EXCEEDED = 8,
  CANCELED = 9,
  MP4_ERROR = 10,
  CONNECTION_FAILED = 11,
  TIMEOUT = 12,
  OUT_OF_RESOURCES = 13,
  INVALID_DATA = 14,
  HTTP_BAD_REQUEST = 15,
  HTTP_INVALID_TOKEN = 16,
  HTTP_CAMERA_ZONE_DISABLED = 17,
  HTTP_MISMATCHED_TOKEN = 18,
  HTTP_NOT_FOUND = 19,
  HTTP_INIT_MISSING = 20,
  HTTP_UNSUPPORTED_MEDIA_TYPE = 21,
  HTTP_BLOCKED = 22,
  HTTP_CERTIFICATE_EXPIRED = 23,
  HTTP_INTERNAL_SERVER_ERROR = 24,
  HTTP_SERVICE_UNAVAILABLE = 25,
  HTTP_CAMERA_ZONE_DOES_NOT_EXIST = 26,
}

enum BufferEventCommandTypes {
  COMMAND = 0x01,
  SEQUENCE_NUMBER = 0x02,
  LIMIT = 0x03,
}

enum BufferEventResponseTypes {
  EVENTS = 0x01,
}

enum CameraBufferEventTypes {
  SEQUENCE_NUMBER = 0x01,
  TYPE = 0x02,
  CMAF_SESSION_START = 0x03,
  CMAF_SESSION_STOP = 0x04,
  MOTION = 0x05,
  CMAF_ERROR = 0x06,
}

enum CMAFSessionEventTypes {
  CMAF_SESSION_ID = 0x01,
}

enum MotionEventTypes {
  ACTIVE = 0x01,
}

enum CMAFErrorEventTypes {
  CMAF_SESSION_ID = 0x01,
  CMAF_ERROR = 0x02,
}

export interface BufferEventCommandWrite {
  command: BufferEventCommandType
  sequenceNumber: bigint
  limit?: bigint
}

export interface CameraBufferEvent {
  sequenceNumber: bigint
  type: CameraBufferEventType
  cmafSessionStart?: { cmafSessionID: bigint }
  cmafSessionStop?: { cmafSessionID: bigint }
  motion?: { active: boolean }
  cmafError?: { cmafSessionID: bigint, error: ModernCMAFError }
}

export function encodeBufferEventCommand(value: BufferEventCommandWrite): Buffer {
  const buffers: Buffer[] = [
    tlv.encode(BufferEventCommandTypes.COMMAND, writeEnum(value.command, [1, 2])),
    tlv.encode(BufferEventCommandTypes.SEQUENCE_NUMBER, writeUInt64(value.sequenceNumber)),
  ]
  if (value.limit !== undefined) {
    buffers.push(tlv.encode(BufferEventCommandTypes.LIMIT, writeUInt64(value.limit)))
  }
  return Buffer.concat(buffers)
}

export function decodeBufferEventCommand(buffer: Buffer): BufferEventCommandWrite {
  const entries = tlv.decodeWithLists(buffer)
  const limit = optional(entries[BufferEventCommandTypes.LIMIT], 'event limit')
  return {
    command: readUInt8(expect(entries[BufferEventCommandTypes.COMMAND], 'event command'), [1, 2]),
    sequenceNumber: readUInt64(expect(entries[BufferEventCommandTypes.SEQUENCE_NUMBER], 'event sequence number')),
    limit: limit !== undefined
      ? readUInt64(limit)
      : undefined,
  }
}

function encodeCameraBufferEvent(event: CameraBufferEvent): Buffer {
  if (![1, 2, 3, 4].includes(event.type)) {
    throw new Error('Invalid Buffer event type')
  }
  if (event.type === CameraBufferEventType.CMAF_ERROR
    && (!Number.isInteger(event.cmafError?.error) || event.cmafError!.error < 0 || event.cmafError!.error > 26)) {
    throw new Error('Invalid CMAF error')
  }
  const buffers: Buffer[] = [
    tlv.encode(CameraBufferEventTypes.SEQUENCE_NUMBER, writeUInt64(event.sequenceNumber)),
    tlv.encode(CameraBufferEventTypes.TYPE, writeEnum(event.type, [1, 2, 3, 4])),
  ]

  switch (event.type) {
    case CameraBufferEventType.CMAF_SESSION_START:
      buffers.push(tlv.encode(
        CameraBufferEventTypes.CMAF_SESSION_START,
        tlv.encode(CMAFSessionEventTypes.CMAF_SESSION_ID, writeUInt64(event.cmafSessionStart!.cmafSessionID)),
      ))
      break
    case CameraBufferEventType.CMAF_SESSION_STOP:
      buffers.push(tlv.encode(
        CameraBufferEventTypes.CMAF_SESSION_STOP,
        tlv.encode(CMAFSessionEventTypes.CMAF_SESSION_ID, writeUInt64(event.cmafSessionStop!.cmafSessionID)),
      ))
      break
    case CameraBufferEventType.MOTION:
      buffers.push(tlv.encode(
        CameraBufferEventTypes.MOTION,
        tlv.encode(MotionEventTypes.ACTIVE, writeBool(event.motion!.active)),
      ))
      break
    case CameraBufferEventType.CMAF_ERROR:
      buffers.push(tlv.encode(
        CameraBufferEventTypes.CMAF_ERROR,
        tlv.encode(
          CMAFErrorEventTypes.CMAF_SESSION_ID, writeUInt64(event.cmafError!.cmafSessionID),
          CMAFErrorEventTypes.CMAF_ERROR, writeUInt8(event.cmafError!.error),
        ),
      ))
      break
  }

  return Buffer.concat(buffers)
}

function decodeCameraBufferEvent(buffer: Buffer): CameraBufferEvent {
  const entries = tlv.decodeWithLists(buffer)
  const event: CameraBufferEvent = {
    sequenceNumber: readUInt64(expect(entries[CameraBufferEventTypes.SEQUENCE_NUMBER], 'buffer event sequence number')),
    type: readUInt8(expect(entries[CameraBufferEventTypes.TYPE], 'buffer event type'), [1, 2, 3, 4]),
  }

  switch (event.type) {
    case CameraBufferEventType.CMAF_SESSION_START: {
      const payload = tlv.decodeWithLists(expect(entries[CameraBufferEventTypes.CMAF_SESSION_START], 'cmaf session start payload'))
      event.cmafSessionStart = {
        cmafSessionID: readUInt64(expect(payload[CMAFSessionEventTypes.CMAF_SESSION_ID], 'cmaf session id')),
      }
      break
    }
    case CameraBufferEventType.CMAF_SESSION_STOP: {
      const payload = tlv.decodeWithLists(expect(entries[CameraBufferEventTypes.CMAF_SESSION_STOP], 'cmaf session stop payload'))
      event.cmafSessionStop = {
        cmafSessionID: readUInt64(expect(payload[CMAFSessionEventTypes.CMAF_SESSION_ID], 'cmaf session id')),
      }
      break
    }
    case CameraBufferEventType.MOTION: {
      const payload = tlv.decodeWithLists(expect(entries[CameraBufferEventTypes.MOTION], 'motion payload'))
      event.motion = {
        active: readBool(expect(payload[MotionEventTypes.ACTIVE], 'motion active')),
      }
      break
    }
    case CameraBufferEventType.CMAF_ERROR: {
      const payload = tlv.decodeWithLists(expect(entries[CameraBufferEventTypes.CMAF_ERROR], 'cmaf error payload'))
      event.cmafError = {
        cmafSessionID: readUInt64(expect(payload[CMAFErrorEventTypes.CMAF_SESSION_ID], 'cmaf session id')),
        error: readUInt8(expect(payload[CMAFErrorEventTypes.CMAF_ERROR], 'cmaf error'),
          [
            0,
            1,
            2,
            3,
            4,
            5,
            6,
            7,
            8,
            9,
            10,
            11,
            12,
            13,
            14,
            15,
            16,
            17,
            18,
            19,
            20,
            21,
            22,
            23,
            24,
            25,
            26,
          ]),
      }
      break
    }
  }

  return event
}

export function encodeBufferEventResponse(events: CameraBufferEvent[]): Buffer {
  return tlv.encode(BufferEventResponseTypes.EVENTS, events.map(encodeCameraBufferEvent))
}

export function decodeBufferEventResponse(buffer: Buffer): CameraBufferEvent[] {
  const entries = tlv.decodeWithLists(buffer)
  return requiredList(entries[BufferEventResponseTypes.EVENTS], 'events').map(decodeCameraBufferEvent)
}

// ---------------------------------- publishing point (guide §4.13) ----------------------------------

enum PublishingPointTypes {
  URL = 0x01,
  SERVER_CA_CERTIFICATES = 0x02,
}

enum CertificateTypes {
  CERTIFICATE = 0x01,
}

export interface CameraRecordingPublishingPointValue {
  url: string
  serverCACertificates: Buffer[]
}

export function encodePublishingPoint(value: CameraRecordingPublishingPointValue): Buffer {
  if (typeof value.url !== 'string' || !value.url.endsWith('/')) {
    throw new Error('Publishing point URL must end in /')
  }
  // constructing the URL is the validation, as it throws for a malformed one
  // eslint-disable-next-line no-new
  new URL(value.url)
  if (!Array.isArray(value.serverCACertificates)
    || value.serverCACertificates.some(certificate => !Buffer.isBuffer(certificate) || !certificate.length)) {
    throw new Error('Missing publishing point CA certificates')
  }
  return tlv.encode(
    PublishingPointTypes.URL, value.url,
    PublishingPointTypes.SERVER_CA_CERTIFICATES,
    value.serverCACertificates.map(certificate => tlv.encode(CertificateTypes.CERTIFICATE, certificate)),
  )
}

export function decodePublishingPoint(buffer: Buffer): CameraRecordingPublishingPointValue {
  const entries = tlv.decodeWithLists(buffer)
  const value = {
    url: expect(entries[PublishingPointTypes.URL], 'publishing point url').toString('utf8'),
    serverCACertificates: requiredList(entries[PublishingPointTypes.SERVER_CA_CERTIFICATES], 'server CA certificates').map((entry) => {
      const certificate = tlv.decodeWithLists(entry)
      return expect(certificate[CertificateTypes.CERTIFICATE], 'server ca certificate')
    }),
  }
  encodePublishingPoint(value)
  return value
}

// ---------------------------------- camera zones (guide §4.14) ----------------------------------

/**
 * Which region motion counts in, the union of the zones' interiors or the intersection of their
 * exteriors.
 *
 * @group Camera
 */
export enum ModernZoneApplicationMethod {
  NORMAL = 1,
  INVERTED = 2,
}

export const CAMERA_ZONES_DATA_VERSION = 2

enum CameraZonesTypes {
  ZONE_DATA_VERSION = 0x01,
  ZONE_DATA = 0x02,
}

enum ZoneDataTypes {
  METHOD = 0x01,
  POLYGONS = 0x03,
}

enum PolygonTypes {
  IDENTIFIER = 0x01,
  VERTICES = 0x03,
}

export interface ZoneVertex {
  x: number
  y: number
}

export interface CameraZonePolygon {
  identifier: string
  vertices: ZoneVertex[]
}

export interface CameraZone {
  method: ModernZoneApplicationMethod
  polygons: CameraZonePolygon[]
}

export type CameraZonesValue = ModernCameraZones
export type CameraZonesInput = ModernCameraZones

function encodeZone(zone: CameraZone): Buffer {
  return tlv.encode(
    ZoneDataTypes.METHOD, writeEnum(zone.method, [1, 2]),
    ZoneDataTypes.POLYGONS, zone.polygons.map((polygon) => {
      const vertices = Buffer.alloc(polygon.vertices.length * 4)
      polygon.vertices.forEach((vertex, index) => {
        vertices.writeUInt16LE(vertex.x, index * 4)
        vertices.writeUInt16LE(vertex.y, index * 4 + 2)
      })
      return tlv.encode(PolygonTypes.IDENTIFIER, writeUUID(polygon.identifier), PolygonTypes.VERTICES, vertices)
    }),
  )
}

function decodeZone(entries: Record<number, Buffer>): CameraZone {
  const method = readUInt8(expect(entries[ZoneDataTypes.METHOD], 'zone method'), [1, 2])
  const polygonsBlob = expect(entries[ZoneDataTypes.POLYGONS], 'zone polygons')
  // decode rejects a truncated blob before decodeList reads the guide's concatenated records
  tlv.decode(polygonsBlob)
  const polygons = polygonsBlob.length
    ? tlv.decodeList(polygonsBlob, PolygonTypes.IDENTIFIER).map((polygon) => {
        const verticesBlob = expect(polygon[PolygonTypes.VERTICES], 'polygon vertices')
        if (verticesBlob.length % 4 !== 0) {
          throw new Error('Incomplete zone vertex coordinate pair')
        }
        const vertices: ZoneVertex[] = []
        for (let index = 0; index < verticesBlob.length; index += 4) {
          vertices.push({
            x: verticesBlob.readUInt16LE(index),
            y: verticesBlob.readUInt16LE(index + 2),
          })
        }
        return {
          identifier: readUUID(expect(polygon[PolygonTypes.IDENTIFIER], 'polygon identifier')),
          vertices,
        }
      })
    : []
  return { method, polygons }
}

function equalVertex(a: ZoneVertex, b: ZoneVertex): boolean {
  return a.x === b.x && a.y === b.y
}
function orientation(a: ZoneVertex, b: ZoneVertex, c: ZoneVertex): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}
function onSegment(a: ZoneVertex, b: ZoneVertex, c: ZoneVertex): boolean {
  return orientation(a, b, c) === 0 && c.x >= Math.min(a.x, b.x) && c.x <= Math.max(a.x, b.x)
    && c.y >= Math.min(a.y, b.y) && c.y <= Math.max(a.y, b.y)
}
function intersects(a: ZoneVertex, b: ZoneVertex, c: ZoneVertex, d: ZoneVertex): boolean {
  const abC = orientation(a, b, c)
  const abD = orientation(a, b, d)
  const cdA = orientation(c, d, a)
  const cdB = orientation(c, d, b)
  return (abC * abD < 0 && cdA * cdB < 0)
    || onSegment(a, b, c) || onSegment(a, b, d) || onSegment(c, d, a) || onSegment(c, d, b)
}

/**
 * Checks zones against the sensor's declared dimensions. The delegate's coordinates are not transformed.
 */
export function validateCameraZones(value: ModernCameraZones, dimensions?: { width: number, height: number }): void {
  if (value.version !== CAMERA_ZONES_DATA_VERSION || !Array.isArray(value.zones)) {
    throw new Error('Unsupported camera zone version or missing zone data')
  }
  for (const zone of value.zones) {
    if (![ModernZoneApplicationMethod.NORMAL, ModernZoneApplicationMethod.INVERTED].includes(zone.method) || !Array.isArray(zone.polygons)) {
      throw new Error('Invalid camera zone method or polygon list')
    }
    for (const polygon of zone.polygons) {
      writeUUID(polygon.identifier)
      if (!Array.isArray(polygon.vertices)) {
        throw new TypeError('Missing polygon vertices')
      }
      for (const vertex of polygon.vertices) {
        if (!Number.isInteger(vertex.x) || !Number.isInteger(vertex.y) || vertex.x < 0 || vertex.y < 0
          || vertex.x > (dimensions?.width ?? 65535) || vertex.y > (dimensions?.height ?? 65535)
          || vertex.x > 65535 || vertex.y > 65535) {
          throw new Error('Zone vertex outside the sensor plane')
        }
      }
      const vertices = polygon.vertices.slice()
      if (vertices.length > 1 && equalVertex(vertices[0], vertices[vertices.length - 1])) {
        vertices.pop()
      }
      if (new Set(vertices.map(vertex => `${vertex.x},${vertex.y}`)).size < 3) {
        throw new Error('Zone polygon needs three distinct vertices')
      }
      for (let index = 0; index < vertices.length; index++) {
        const a = vertices[index]
        const b = vertices[(index + 1) % vertices.length]
        const c = vertices[(index + 2) % vertices.length]
        if (equalVertex(a, b)
          || (orientation(a, b, c) === 0 && (a.x - b.x) * (c.x - b.x) + (a.y - b.y) * (c.y - b.y) > 0)) {
          throw new Error('Self-intersecting zone polygon')
        }
        for (let other = index + 1; other < vertices.length; other++) {
          if (other === index + 1 || (index === 0 && other === vertices.length - 1)) {
            continue
          }
          if (intersects(a, b, vertices[other], vertices[(other + 1) % vertices.length])) {
            throw new Error('Self-intersecting zone polygon')
          }
        }
      }
    }
  }
}

export function encodeCameraZones(value: ModernCameraZones): Buffer {
  validateCameraZones(value)
  return tlv.encode(CameraZonesTypes.ZONE_DATA_VERSION, writeUInt8(value.version),
    CameraZonesTypes.ZONE_DATA, Buffer.concat(value.zones.map(encodeZone)))
}

export function cameraZonesFromZoneData(version: number, zoneData: Buffer): ModernCameraZones {
  if (version !== CAMERA_ZONES_DATA_VERSION) {
    throw new Error('Unsupported camera zone data version')
  }
  tlv.decode(zoneData)
  const value: ModernCameraZones = {
    version,
    zones: zoneData.length
      ? tlv.decodeList(zoneData, ZoneDataTypes.METHOD).map(decodeZone)
      : [],
  }
  validateCameraZones(value)
  return value
}

export function decodeCameraZones(buffer: Buffer): ModernCameraZones {
  const entries = tlv.decodeWithLists(buffer)
  const version = readUInt8(expect(entries[CameraZonesTypes.ZONE_DATA_VERSION], 'zone data version'), [2])
  const zoneData = expect(entries[CameraZonesTypes.ZONE_DATA], 'zone data')
  return cameraZonesFromZoneData(version, zoneData)
}

// ---------------------------------- rtp streaming control (guide §4.16) ----------------------------------

export enum RTPStreamingCommand {
  END = 1,
  START = 2,
}

export enum RTPStreamingStatus {
  SUCCESS = 0,
  UNKNOWN_SESSION_IDENTIFIER = 1,
  NO_SUCH_STREAM = 2,
  BUSY = 3,
  ERROR = 4,
}

enum RTPStreamingControlTypes {
  SESSION_IDENTIFIER = 0x01,
  COMMAND = 0x02,
  VIDEO_TIER = 0x03,
  VIDEO_SSRC = 0x04,
  AUDIO_TIER = 0x05,
  AUDIO_SSRC = 0x06,
}

enum RTPStreamingControlResponseTypes {
  SESSION_IDENTIFIER = 0x01,
  STATUS = 0x02,
}

export type RTPStreamingControlWrite
  = | { sessionID: string, command: RTPStreamingCommand.START, videoTier: number, videoSSRC: number, audioTier: number, audioSSRC: number }
    | { sessionID: string, command: RTPStreamingCommand.END, videoTier?: never, videoSSRC?: never, audioTier?: never, audioSSRC?: never }

export function encodeRTPStreamingControl(value: RTPStreamingControlWrite): Buffer {
  if (value.command === RTPStreamingCommand.START) {
    for (const field of [
      value.videoTier,
      value.videoSSRC,
      value.audioTier,
      value.audioSSRC,
    ]) {
      integer(field, 0xFFFFFFFF)
    }
  }
  const buffers: Buffer[] = [
    tlv.encode(RTPStreamingControlTypes.SESSION_IDENTIFIER, writeUUID(value.sessionID)),
    tlv.encode(RTPStreamingControlTypes.COMMAND, writeEnum(value.command, [1, 2])),
  ]
  if (value.videoTier !== undefined) {
    buffers.push(tlv.encode(RTPStreamingControlTypes.VIDEO_TIER, writeUInt32(value.videoTier)))
  }
  if (value.videoSSRC !== undefined) {
    buffers.push(tlv.encode(RTPStreamingControlTypes.VIDEO_SSRC, writeUInt32(value.videoSSRC)))
  }
  if (value.audioTier !== undefined) {
    buffers.push(tlv.encode(RTPStreamingControlTypes.AUDIO_TIER, writeUInt32(value.audioTier)))
  }
  if (value.audioSSRC !== undefined) {
    buffers.push(tlv.encode(RTPStreamingControlTypes.AUDIO_SSRC, writeUInt32(value.audioSSRC)))
  }
  return Buffer.concat(buffers)
}

export function decodeRTPStreamingControl(buffer: Buffer): RTPStreamingControlWrite {
  const entries = tlv.decodeWithLists(buffer)
  const videoTier = optional(entries[RTPStreamingControlTypes.VIDEO_TIER], 'video tier')
  const videoSSRC = optional(entries[RTPStreamingControlTypes.VIDEO_SSRC], 'video ssrc')
  const audioTier = optional(entries[RTPStreamingControlTypes.AUDIO_TIER], 'audio tier')
  const audioSSRC = optional(entries[RTPStreamingControlTypes.AUDIO_SSRC], 'audio ssrc')
  const sessionID = readUUID(expect(entries[RTPStreamingControlTypes.SESSION_IDENTIFIER], 'rtp control session identifier'))
  const command = readUInt8(expect(entries[RTPStreamingControlTypes.COMMAND], 'rtp control command'), [1, 2])
  if (command === RTPStreamingCommand.END) {
    return { sessionID, command }
  }
  return {
    sessionID,
    command: RTPStreamingCommand.START,
    videoTier: readCompactUInt32(expect(videoTier, 'video tier')),
    videoSSRC: readCompactUInt32(expect(videoSSRC, 'video ssrc')),
    audioTier: readCompactUInt32(expect(audioTier, 'audio tier')),
    audioSSRC: readCompactUInt32(expect(audioSSRC, 'audio ssrc')),
  }
}

export function encodeRTPStreamingControlResponse(sessionID: string, status: RTPStreamingStatus): Buffer {
  return tlv.encode(
    RTPStreamingControlResponseTypes.SESSION_IDENTIFIER, writeUUID(sessionID),
    RTPStreamingControlResponseTypes.STATUS, writeUInt8(status),
  )
}

export function decodeRTPStreamingControlResponse(buffer: Buffer): { sessionID: string, status: RTPStreamingStatus } {
  const entries = tlv.decodeWithLists(buffer)
  return {
    sessionID: readUUID(expect(entries[RTPStreamingControlResponseTypes.SESSION_IDENTIFIER], 'rtp control response session')),
    status: readUInt8(expect(entries[RTPStreamingControlResponseTypes.STATUS], 'rtp control response status'), [0, 1, 2, 3, 4]),
  }
}

// ---------------------------------- webrtc (guide §4.17 - §4.22) ----------------------------------

export enum WebRTCSolicitOfferStatus {
  SUCCESS = 0,
  PRIVACY_MODE_ACTIVE = 1,
  ERROR = 2,
}

export enum WebRTCStreamingStatus {
  SUCCESS = 0,
  UNKNOWN_SESSION_IDENTIFIER = 1,
  BUSY = 2,
  ERROR = 3,
}

export enum WebRTCStreamingControlCommand {
  END = 1,
}

enum WebRTCOfferOptionsTypes {
  SFRAME_ENABLED = 0x01,
}

enum WebRTCSolicitOfferTypes {
  OPTIONS = 0x01,
}

enum WebRTCSolicitOfferResponseTypes {
  SESSION_IDENTIFIER = 0x01,
  SDP_OFFER = 0x02,
  ADDITIONAL_CANDIDATES = 0x03,
  STATUS = 0x04,
  SFRAME_CONFIGURATION = 0x05,
}

enum WebRTCICECandidateTypes {
  CANDIDATE = 0x01,
  SDP_MID = 0x02,
  SDP_MLINE_INDEX = 0x03,
}

enum SFrameKeyDataTypes {
  KEY = 0x01,
  KID = 0x02,
}

enum WebRTCProvideAnswerTypes {
  SESSION_IDENTIFIER = 0x01,
  SDP_ANSWER = 0x02,
  ADDITIONAL_CANDIDATES = 0x03,
}

enum WebRTCSessionStatusResponseTypes {
  SESSION_IDENTIFIER = 0x01,
  STATUS = 0x02,
}

enum WebRTCStreamingControlTypes {
  SESSION_IDENTIFIER = 0x01,
  COMMAND = 0x02,
}

enum WebRTCReofferTypes {
  SESSION_IDENTIFIER = 0x01,
  SDP_OFFER = 0x02,
  OPTIONS = 0x03,
}

enum WebRTCReofferResponseTypes {
  SESSION_IDENTIFIER = 0x01,
  SDP_ANSWER = 0x02,
  STATUS = 0x03,
  SFRAME_CONFIGURATION = 0x04,
}

enum WebRTCUpdateSessionTypes {
  SESSION_IDENTIFIER = 0x01,
  RECEIVE_KEYS_TO_ADD = 0x02,
  RECEIVE_KIDS_TO_REMOVE = 0x03,
}

enum SFrameKIDTypes {
  KID = 0x01,
}

export interface WebRTCOfferOptions {
  sframeEnabled: boolean
}

export interface WebRTCICECandidate {
  candidate: string
  sdpMid?: string
  sdpMLineIndex?: number
}

export interface SFrameKeyData {
  key: Buffer
  kid: bigint
}

function encodeICECandidate(candidate: WebRTCICECandidate): Buffer {
  const buffers: Buffer[] = [
    tlv.encode(WebRTCICECandidateTypes.CANDIDATE, candidate.candidate),
  ]
  if (candidate.sdpMid !== undefined) {
    buffers.push(tlv.encode(WebRTCICECandidateTypes.SDP_MID, candidate.sdpMid))
  }
  if (candidate.sdpMLineIndex !== undefined) {
    buffers.push(tlv.encode(WebRTCICECandidateTypes.SDP_MLINE_INDEX, writeUInt16(candidate.sdpMLineIndex)))
  }
  return Buffer.concat(buffers)
}

function decodeICECandidate(buffer: Buffer): WebRTCICECandidate {
  const entries = tlv.decodeWithLists(buffer)
  const sdpMid = optional(entries[WebRTCICECandidateTypes.SDP_MID], 'candidate sdp mid')
  const sdpMLineIndex = optional(entries[WebRTCICECandidateTypes.SDP_MLINE_INDEX], 'candidate sdp mline index')
  return {
    candidate: expect(entries[WebRTCICECandidateTypes.CANDIDATE], 'ice candidate').toString('utf8'),
    sdpMid: sdpMid !== undefined
      ? sdpMid.toString('utf8')
      : undefined,
    sdpMLineIndex: sdpMLineIndex !== undefined
      ? readUInt16(sdpMLineIndex)
      : undefined,
  }
}

function encodeSFrameKeyData(keyData: SFrameKeyData): Buffer {
  return tlv.encode(
    SFrameKeyDataTypes.KEY, data(keyData.key, 'SFrame key'),
    SFrameKeyDataTypes.KID, writeUInt64(keyData.kid),
  )
}

function decodeSFrameKeyData(buffer: Buffer): SFrameKeyData {
  const entries = tlv.decodeWithLists(buffer)
  return {
    key: data(expect(entries[SFrameKeyDataTypes.KEY], 'sframe key'), 'SFrame key'),
    kid: readUInt64(expect(entries[SFrameKeyDataTypes.KID], 'sframe kid')),
  }
}

function encodeOfferOptions(options: WebRTCOfferOptions): Buffer {
  return tlv.encode(WebRTCOfferOptionsTypes.SFRAME_ENABLED, writeBool(options.sframeEnabled))
}

function decodeOfferOptions(buffer: Buffer): WebRTCOfferOptions {
  const entries = tlv.decodeWithLists(buffer)
  return {
    sframeEnabled: readBool(expect(entries[WebRTCOfferOptionsTypes.SFRAME_ENABLED], 'sframe enabled')),
  }
}

export function encodeSolicitOffer(options: WebRTCOfferOptions): Buffer {
  return tlv.encode(WebRTCSolicitOfferTypes.OPTIONS, encodeOfferOptions(options))
}

export function decodeSolicitOffer(buffer: Buffer): WebRTCOfferOptions {
  // an empty solicitation states no encryption preference, so the delegate chooses the media protection
  if (!buffer.length) {
    return { sframeEnabled: false }
  }
  const entries = tlv.decodeWithLists(buffer)
  return decodeOfferOptions(expect(entries[WebRTCSolicitOfferTypes.OPTIONS], 'solicit offer options'))
}

export interface WebRTCSolicitOfferResponse {
  sessionID?: string
  sdpOffer?: string
  additionalCandidates?: WebRTCICECandidate[]
  status: WebRTCSolicitOfferStatus
  sframeConfiguration?: SFrameKeyData
}

export function encodeSolicitOfferResponse(response: WebRTCSolicitOfferResponse): Buffer {
  if (response.status === WebRTCSolicitOfferStatus.SUCCESS && (!response.sessionID || !response.sdpOffer)) {
    throw new Error('Successful Offer requires session identity and SDP')
  }
  const buffers: Buffer[] = []
  if (response.sessionID !== undefined) {
    buffers.push(tlv.encode(WebRTCSolicitOfferResponseTypes.SESSION_IDENTIFIER, writeUUID(response.sessionID)))
  }
  if (response.sdpOffer !== undefined) {
    buffers.push(tlv.encode(WebRTCSolicitOfferResponseTypes.SDP_OFFER, response.sdpOffer))
  }
  if (response.additionalCandidates !== undefined && response.additionalCandidates.length > 0) {
    buffers.push(tlv.encode(WebRTCSolicitOfferResponseTypes.ADDITIONAL_CANDIDATES, response.additionalCandidates.map(encodeICECandidate)))
  }
  buffers.push(tlv.encode(WebRTCSolicitOfferResponseTypes.STATUS, writeUInt8(response.status)))
  if (response.sframeConfiguration !== undefined) {
    buffers.push(tlv.encode(WebRTCSolicitOfferResponseTypes.SFRAME_CONFIGURATION, encodeSFrameKeyData(response.sframeConfiguration)))
  }
  return Buffer.concat(buffers)
}

export function decodeSolicitOfferResponse(buffer: Buffer): WebRTCSolicitOfferResponse {
  const entries = tlv.decodeWithLists(buffer)
  const sessionID = optional(entries[WebRTCSolicitOfferResponseTypes.SESSION_IDENTIFIER], 'solicit response session')
  const sdpOffer = optional(entries[WebRTCSolicitOfferResponseTypes.SDP_OFFER], 'solicit response sdp offer')
  const sframeConfiguration = optional(entries[WebRTCSolicitOfferResponseTypes.SFRAME_CONFIGURATION], 'solicit response sframe configuration')
  const response = {
    sessionID: sessionID !== undefined
      ? readUUID(sessionID)
      : undefined,
    sdpOffer: sdpOffer !== undefined
      ? sdpOffer.toString('utf8')
      : undefined,
    additionalCandidates: asBufferList(entries[WebRTCSolicitOfferResponseTypes.ADDITIONAL_CANDIDATES]).map(decodeICECandidate),
    status: readUInt8(expect(entries[WebRTCSolicitOfferResponseTypes.STATUS], 'solicit response status'), [0, 1, 2]),
    sframeConfiguration: sframeConfiguration !== undefined
      ? decodeSFrameKeyData(sframeConfiguration)
      : undefined,
  }
  encodeSolicitOfferResponse(response)
  return response
}

export interface WebRTCProvideAnswerWrite {
  sessionID: string
  sdpAnswer: string
  additionalCandidates: WebRTCICECandidate[]
}

export function encodeProvideAnswer(value: WebRTCProvideAnswerWrite): Buffer {
  const buffers: Buffer[] = [
    tlv.encode(WebRTCProvideAnswerTypes.SESSION_IDENTIFIER, writeUUID(value.sessionID)),
    tlv.encode(WebRTCProvideAnswerTypes.SDP_ANSWER, value.sdpAnswer),
  ]
  if (value.additionalCandidates.length > 0) {
    buffers.push(tlv.encode(WebRTCProvideAnswerTypes.ADDITIONAL_CANDIDATES, value.additionalCandidates.map(encodeICECandidate)))
  }
  return Buffer.concat(buffers)
}

export function decodeProvideAnswer(buffer: Buffer): WebRTCProvideAnswerWrite {
  const entries = tlv.decodeWithLists(buffer)
  return {
    sessionID: readUUID(expect(entries[WebRTCProvideAnswerTypes.SESSION_IDENTIFIER], 'provide answer session')),
    sdpAnswer: data(expect(entries[WebRTCProvideAnswerTypes.SDP_ANSWER], 'sdp answer'), 'SDP answer').toString('utf8'),
    additionalCandidates: asBufferList(entries[WebRTCProvideAnswerTypes.ADDITIONAL_CANDIDATES]).map(decodeICECandidate),
  }
}

export function encodeWebRTCSessionStatusResponse(sessionID: string | undefined, status: WebRTCStreamingStatus): Buffer {
  const buffers: Buffer[] = []
  if (sessionID !== undefined) {
    buffers.push(tlv.encode(WebRTCSessionStatusResponseTypes.SESSION_IDENTIFIER, writeUUID(sessionID)))
  }
  buffers.push(tlv.encode(WebRTCSessionStatusResponseTypes.STATUS, writeUInt8(status)))
  return Buffer.concat(buffers)
}

export function decodeWebRTCSessionStatusResponse(buffer: Buffer): { sessionID?: string, status: WebRTCStreamingStatus } {
  const entries = tlv.decodeWithLists(buffer)
  const sessionID = optional(entries[WebRTCSessionStatusResponseTypes.SESSION_IDENTIFIER], 'status response session')
  return {
    sessionID: sessionID !== undefined
      ? readUUID(sessionID)
      : undefined,
    status: readUInt8(expect(entries[WebRTCSessionStatusResponseTypes.STATUS], 'status response status'), [0, 1, 2, 3]),
  }
}

export interface WebRTCStreamingControlWrite {
  sessionID: string
  command: WebRTCStreamingControlCommand
}

export function encodeWebRTCStreamingControl(value: WebRTCStreamingControlWrite): Buffer {
  return tlv.encode(
    WebRTCStreamingControlTypes.SESSION_IDENTIFIER, writeUUID(value.sessionID),
    WebRTCStreamingControlTypes.COMMAND, writeEnum(value.command, [1]),
  )
}

export function decodeWebRTCStreamingControl(buffer: Buffer): WebRTCStreamingControlWrite {
  const entries = tlv.decodeWithLists(buffer)
  return {
    sessionID: readUUID(expect(entries[WebRTCStreamingControlTypes.SESSION_IDENTIFIER], 'streaming control session')),
    command: readUInt8(expect(entries[WebRTCStreamingControlTypes.COMMAND], 'streaming control command'), [1]),
  }
}

export interface WebRTCReofferWrite {
  sessionID: string
  sdpOffer: string
  options: WebRTCOfferOptions
}

export function encodeReoffer(value: WebRTCReofferWrite): Buffer {
  return tlv.encode(
    WebRTCReofferTypes.SESSION_IDENTIFIER, writeUUID(value.sessionID),
    WebRTCReofferTypes.SDP_OFFER, value.sdpOffer,
    WebRTCReofferTypes.OPTIONS, encodeOfferOptions(value.options),
  )
}

export function decodeReoffer(buffer: Buffer): WebRTCReofferWrite {
  const entries = tlv.decodeWithLists(buffer)
  return {
    sessionID: readUUID(expect(entries[WebRTCReofferTypes.SESSION_IDENTIFIER], 'reoffer session')),
    sdpOffer: data(expect(entries[WebRTCReofferTypes.SDP_OFFER], 'reoffer sdp offer'), 'SDP offer').toString('utf8'),
    options: decodeOfferOptions(expect(entries[WebRTCReofferTypes.OPTIONS], 'reoffer options')),
  }
}

export interface WebRTCReofferResponse {
  sessionID?: string
  sdpAnswer?: string
  status: WebRTCStreamingStatus
  sframeConfiguration?: SFrameKeyData
}

export function encodeReofferResponse(response: WebRTCReofferResponse): Buffer {
  if (response.status === WebRTCStreamingStatus.SUCCESS && (!response.sessionID || !response.sdpAnswer)) {
    throw new Error('Successful Reoffer requires session identity and SDP')
  }
  const buffers: Buffer[] = []
  if (response.sessionID !== undefined) {
    buffers.push(tlv.encode(WebRTCReofferResponseTypes.SESSION_IDENTIFIER, writeUUID(response.sessionID)))
  }
  if (response.sdpAnswer !== undefined) {
    buffers.push(tlv.encode(WebRTCReofferResponseTypes.SDP_ANSWER, response.sdpAnswer))
  }
  buffers.push(tlv.encode(WebRTCReofferResponseTypes.STATUS, writeUInt8(response.status)))
  if (response.sframeConfiguration !== undefined) {
    buffers.push(tlv.encode(WebRTCReofferResponseTypes.SFRAME_CONFIGURATION, encodeSFrameKeyData(response.sframeConfiguration)))
  }
  return Buffer.concat(buffers)
}

export function decodeReofferResponse(buffer: Buffer): WebRTCReofferResponse {
  const entries = tlv.decodeWithLists(buffer)
  const sessionID = optional(entries[WebRTCReofferResponseTypes.SESSION_IDENTIFIER], 'reoffer response session')
  const sdpAnswer = optional(entries[WebRTCReofferResponseTypes.SDP_ANSWER], 'reoffer response answer')
  const sframeConfiguration = optional(entries[WebRTCReofferResponseTypes.SFRAME_CONFIGURATION], 'reoffer response sframe')
  const response = {
    sessionID: sessionID !== undefined
      ? readUUID(sessionID)
      : undefined,
    sdpAnswer: sdpAnswer !== undefined
      ? sdpAnswer.toString('utf8')
      : undefined,
    status: readUInt8(expect(entries[WebRTCReofferResponseTypes.STATUS], 'reoffer response status'), [0, 1, 2, 3]),
    sframeConfiguration: sframeConfiguration !== undefined
      ? decodeSFrameKeyData(sframeConfiguration)
      : undefined,
  }
  encodeReofferResponse(response)
  return response
}

export interface WebRTCUpdateSessionWrite {
  sessionID: string
  receiveKeysToAdd: SFrameKeyData[]
  receiveKIDsToRemove: bigint[]
}

export function encodeUpdateSession(value: WebRTCUpdateSessionWrite): Buffer {
  const buffers: Buffer[] = [
    tlv.encode(WebRTCUpdateSessionTypes.SESSION_IDENTIFIER, writeUUID(value.sessionID)),
  ]
  if (value.receiveKeysToAdd.length > 0) {
    buffers.push(tlv.encode(WebRTCUpdateSessionTypes.RECEIVE_KEYS_TO_ADD, value.receiveKeysToAdd.map(encodeSFrameKeyData)))
  }
  if (value.receiveKIDsToRemove.length > 0) {
    buffers.push(tlv.encode(
      WebRTCUpdateSessionTypes.RECEIVE_KIDS_TO_REMOVE,
      value.receiveKIDsToRemove.map(kid => tlv.encode(SFrameKIDTypes.KID, writeUInt64(kid))),
    ))
  }
  return Buffer.concat(buffers)
}

export function decodeUpdateSession(buffer: Buffer): WebRTCUpdateSessionWrite {
  const entries = tlv.decodeWithLists(buffer)
  return {
    sessionID: readUUID(expect(entries[WebRTCUpdateSessionTypes.SESSION_IDENTIFIER], 'update session identifier')),
    receiveKeysToAdd: asBufferList(entries[WebRTCUpdateSessionTypes.RECEIVE_KEYS_TO_ADD]).map(decodeSFrameKeyData),
    receiveKIDsToRemove: asBufferList(entries[WebRTCUpdateSessionTypes.RECEIVE_KIDS_TO_REMOVE]).map((entry) => {
      const kid = tlv.decodeWithLists(entry)
      return readUInt64(expect(kid[SFrameKIDTypes.KID], 'sframe kid to remove'))
    }),
  }
}

// ---------------------------------- client certificate management (guide §4.25 - §4.27) ----------------------------------

enum ClientCSRTypes {
  NONCE = 0x01,
}

enum ClientCSRResponseTypes {
  CSR = 0x01,
  NONCE_SIGNATURE = 0x02,
}

enum ClientCertificateTypes {
  CLIENT_CERTIFICATE = 0x01,
  CA = 0x02,
}

enum ClientCertificateStatusTypes {
  NEEDS_UPDATE = 0x01,
}

export function encodeClientCSRRequest(nonce: Buffer): Buffer {
  if (!Buffer.isBuffer(nonce) || nonce.length !== 32) {
    throw new Error('CSR nonce must be 32 bytes')
  }
  return tlv.encode(ClientCSRTypes.NONCE, nonce)
}

export function decodeClientCSRRequest(buffer: Buffer): Buffer {
  const entries = tlv.decodeWithLists(buffer)
  const nonce = expect(entries[ClientCSRTypes.NONCE], 'csr nonce')
  if (nonce.length !== 32) {
    throw new Error('CSR nonce must be 32 bytes')
  }
  return nonce
}

export interface ClientCSRResponse {
  csr: Buffer
  nonceSignature: Buffer
}

export function encodeClientCSRResponse(response: ClientCSRResponse): Buffer {
  if (!Buffer.isBuffer(response.csr) || !response.csr.length
    || !Buffer.isBuffer(response.nonceSignature) || !response.nonceSignature.length || response.nonceSignature.length > 128) {
    throw new Error('Invalid CSR result')
  }
  return tlv.encode(
    ClientCSRResponseTypes.CSR, response.csr,
    ClientCSRResponseTypes.NONCE_SIGNATURE, response.nonceSignature,
  )
}

export function decodeClientCSRResponse(buffer: Buffer): ClientCSRResponse {
  const entries = tlv.decodeWithLists(buffer)
  const response = {
    csr: expect(entries[ClientCSRResponseTypes.CSR], 'csr'),
    nonceSignature: expect(entries[ClientCSRResponseTypes.NONCE_SIGNATURE], 'csr nonce signature'),
  }
  encodeClientCSRResponse(response)
  return response
}

export interface ClientCertificateWrite {
  clientCertificate: Buffer
  ca: Buffer
}

export function encodeClientCertificate(value: ClientCertificateWrite): Buffer {
  return tlv.encode(
    ClientCertificateTypes.CLIENT_CERTIFICATE, data(value.clientCertificate, 'client certificate'),
    ClientCertificateTypes.CA, data(value.ca, 'client certificate CA'),
  )
}

export function decodeClientCertificate(buffer: Buffer): ClientCertificateWrite {
  const entries = tlv.decodeWithLists(buffer)
  return {
    clientCertificate: data(expect(entries[ClientCertificateTypes.CLIENT_CERTIFICATE], 'client certificate'), 'client certificate'),
    ca: data(expect(entries[ClientCertificateTypes.CA], 'client certificate ca'), 'client certificate CA'),
  }
}

export function encodeClientCertificateStatus(needsUpdate: boolean): Buffer {
  return tlv.encode(ClientCertificateStatusTypes.NEEDS_UPDATE, writeBool(needsUpdate))
}

export function decodeClientCertificateStatus(buffer: Buffer): boolean {
  const entries = tlv.decodeWithLists(buffer)
  return readBool(expect(entries[ClientCertificateStatusTypes.NEEDS_UPDATE], 'certificate needs update'))
}

/**
 * Encodes the audio tier's sample rate and bit depth as the enumeration values of Apple's guide.
 */
export function encodeModernStreamAdvertisement(advertisement: ModernStreamAdvertisement): { video: Buffer, audio: Buffer } {
  return {
    video: encodeSupportedVideoStreamTiers({
      codec: advertisement.video.codec,
      payloadType: advertisement.video.pt,
      tiers: advertisement.video.tiers.map(tier => ({
        identifier: tier.tierID,
        quality: tier.quality,
        width: tier.width,
        height: tier.height,
        frameRate: tier.fps,
        targetAverageBitrate: tier.targetAverageBitrateKbps,
      })),
    }),
    audio: encodeSupportedAudioStreamTiers({
      codec: advertisement.audio.codec,
      payloadType: advertisement.audio.pt,
      tiers: advertisement.audio.tiers.map(tier => ({
        identifier: tier.tierID,
        targetAverageBitrate: tier.targetAverageBitrateBps,
        sampleRate: { 16: 1, 24: 2, 32: 3, 48: 4 }[tier.sample_rate],
        bitDepth: { 8: 1, 16: 2, 24: 3 }[tier.bit_depth],
        packetTime: tier.packet_time,
        numberOfChannels: tier.channel,
      })),
    }),
  }
}

export function encodeModernCameraCapabilities(version: number, sensor: ModernImagingSensor): Buffer {
  return encodeCameraCapabilities({
    version,
    sensors: [
      {
        sensorUUID: sensor.sensorUUID,
        dimensions: sensor.dimensions,
        sensorType: sensor.sensorType,
        sensorIntent: sensor.sensorIntent,
        videoStreamCapabilities: sensor.videoStreamCapabilities.map(capability => ({
          identifier: capability.identifier,
          videoQuality: capability.quality,
          width: capability.width,
          height: capability.height,
          framesPerSecond: capability.fps,
          averageBitRate: capability.averageBitrateKbps,
          peakBitRate: capability.peakBitrateKbps,
        })),
      },
    ],
  })
}
