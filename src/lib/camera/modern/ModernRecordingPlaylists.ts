/**
 * The multivariant and per-track HLS playlists of a recording session, in
 * HLS 11 with independent segments, an `aud` audio group, and `EVENT` playlists
 * closed by `ENDLIST`.
 *
 * - The multivariant playlist names the session's key with `EXT-X-SESSION-KEY`
 *   (`METHOD=AES-256-GCM`, `URI="hksv3:<Key ID>.key"`), the sensor with the
 *   `com.apple.homekit.sensor-id` session data, and the recording's date, its
 *   only source, with the sealed `com.apple.encrypted-datetime.timestamp`. A key
 *   URI the Home app cannot parse discards the whole playlist.
 * - Each media playlist names the same key with `EXT-X-KEY` before `EXT-X-MAP`,
 *   so the initialization segment is sealed like every other object.
 * - `EXT-X-MEDIA-SEQUENCE` states the first segment's own number. Segments are
 *   named from 1001. Without the tag HLS numbers the first 0, and the service
 *   then serves no track playlist for the session.
 */

import { SEAL_METHOD } from './ModernRecordingCrypto.js'

/**
 * The session data that names the sensor in a multivariant playlist.
 */
export const SENSOR_ID_DATA_ID = 'com.apple.homekit.sensor-id'

/**
 * The session data that carries the session's sealed date.
 */
export const ENCRYPTED_TIMESTAMP_DATA_ID = 'com.apple.encrypted-datetime.timestamp'

/**
 * What a session's multivariant playlist states about the session.
 */
export interface ModernRecordingSessionMetadata {
  /**
   * The `keyUriOf` of the content key every object is sealed under.
   */
  readonly keyUri: string
  /**
   * `sealSessionValue` over the session's ISO 8601 start.
   */
  readonly sealedTimestamp: string
  /**
   * The sensor's UUID, as the Sensor UUID characteristic carries it.
   */
  readonly sensorUUID: string
}

/**
 * Everything a session's multivariant playlist states.
 */
export interface ModernRecordingMultivariantInput {
  /**
   * The audio rendition, when the session has one.
   */
  readonly audio?: { readonly channels?: number, readonly mediaUri: string }
  /**
   * The peak bit rate, both tracks together, as RFC 8216 measures it.
   */
  readonly bandwidth: number
  /**
   * The average bit rate, both tracks together.
   */
  readonly averageBandwidth: number
  /**
   * The RFC 6381 codecs of every track.
   */
  readonly codecs: string
  /**
   * The video playlist.
   */
  readonly mediaUri: string
  /**
   * The video's size, when known.
   */
  readonly resolution?: { readonly height: number, readonly width: number }
  readonly session: ModernRecordingSessionMetadata
}

/**
 * The multivariant playlist of a session.
 */
export function multivariantPlaylist(input: ModernRecordingMultivariantInput): string {
  const { session } = input
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:11',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    `#EXT-X-SESSION-KEY:METHOD=${SEAL_METHOD},URI=${quote(session.keyUri)}`,
    `#EXT-X-SESSION-DATA:DATA-ID=${quote(SENSOR_ID_DATA_ID)},VALUE=${quote(session.sensorUUID)}`,
    `#EXT-X-SESSION-DATA:DATA-ID=${quote(ENCRYPTED_TIMESTAMP_DATA_ID)},VALUE=${quote(session.sealedTimestamp)}`,
    '',
  ]
  if (input.audio !== undefined) {
    lines.push(`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Camera Audio",DEFAULT=YES${input.audio.channels === undefined
      ? ''
      : `,CHANNELS="${String(input.audio.channels)}"`},URI=${quote(input.audio.mediaUri)}`, '')
  }
  const attributes = [
    `BANDWIDTH=${String(Math.max(1, Math.ceil(input.bandwidth)))}`,
    `AVERAGE-BANDWIDTH=${String(Math.max(1, Math.ceil(input.averageBandwidth)))}`,
    ...(input.resolution === undefined
      ? []
      : [`RESOLUTION=${String(input.resolution.width)}x${String(input.resolution.height)}`]),
    `CODECS=${quote(input.codecs)}`,
    ...(input.audio === undefined
      ? []
      : ['AUDIO="aud"']),
  ]
  lines.push(`#EXT-X-STREAM-INF:${attributes.join(',')}`, input.mediaUri, '')
  return lines.join('\n')
}

function quote(value: string): string {
  if (value.length === 0 || /["\r\n]/u.test(value)) {
    throw new Error('Invalid HLS quoted attribute')
  }
  return `"${value}"`
}

/**
 * One segment as a media playlist lists it.
 */
export interface ModernRecordingSegmentEntry {
  /**
   * How long it plays.
   */
  readonly seconds: number
  /**
   * Its object's name.
   */
  readonly uri: string
}

/**
 * Everything a track's media playlist states.
 */
export interface ModernRecordingMediaPlaylistInput {
  /**
   * Whether this is the final playlist, closed by `ENDLIST`.
   */
  readonly ended: boolean
  /**
   * The initialization segment's object.
   */
  readonly initUri: string
  /**
   * The content key's URI, as the multivariant playlist names it.
   */
  readonly keyUri: string
  /**
   * The first segment's number, which its object name carries.
   */
  readonly mediaSequence: number
  readonly segments: readonly ModernRecordingSegmentEntry[]
  /**
   * The target duration established in the opening playlist.
   */
  readonly targetDuration: number
}

/**
 * The media playlist of one track of a session.
 */
export function mediaPlaylist(input: ModernRecordingMediaPlaylistInput): string {
  const { targetDuration } = input
  if (!Number.isSafeInteger(targetDuration) || targetDuration < 1) {
    throw new RangeError('Invalid HLS target duration')
  }
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:11',
    `#EXT-X-TARGETDURATION:${String(targetDuration)}`,
    `#EXT-X-MEDIA-SEQUENCE:${String(input.mediaSequence)}`,
    '#EXT-X-PLAYLIST-TYPE:EVENT',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    `#EXT-X-KEY:METHOD=${SEAL_METHOD},URI=${quote(input.keyUri)}`,
    `#EXT-X-MAP:URI=${quote(input.initUri)}`,
  ]
  for (const segment of input.segments) {
    const duration = segment.seconds.toFixed(5)
    if (Math.round(Number(duration)) > targetDuration) {
      throw new RangeError('A media segment exceeds the HLS target duration')
    }
    lines.push(`#EXTINF:${duration},`, segment.uri)
  }
  if (input.ended) {
    lines.push('#EXT-X-ENDLIST')
  }
  lines.push('')
  return lines.join('\n')
}
