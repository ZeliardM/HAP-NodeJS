/**
 * Publishes a recording's tracks as independently decodable resources, sealed under
 * the Camera Key's content key for the Home app to open. The recording management
 * keeps the upload-session numbers and dates each segment on the hub's clock, and
 * the publisher orders the transfers, reads ahead, retries and finalizes.
 */

import type { ModernRecordingSegmentEntry } from './ModernRecordingPlaylists.js'
import type { ModernRecordingTrack, ModernRecordingTrackFragment } from './ModernRecordingTracks.js'
import type { ModernRecordingCredentials, ModernRecordingRequestHeaders, ModernRecordingSendOutcome, ModernRecordingTransport, ModernRecordingTransportOptions } from './ModernRecordingTransport.js'

import { Buffer } from 'node:buffer'
import { setTimeout as sleep } from 'node:timers/promises'

import { ntpToDate } from '../../util/ntp.js'
import { ModernCMAFError } from './ModernCameraTLV.js'
import { keyUriOf, SEAL_IV_BYTES, SEAL_TAG_BYTES, sealSessionValue, sealWhole } from './ModernRecordingCrypto.js'
import { mediaPlaylist, multivariantPlaylist } from './ModernRecordingPlaylists.js'
import { ModernRecordingTrackError, ModernRecordingTrackSplitter } from './ModernRecordingTracks.js'
import { accepted, describeOutcome, openRecordingTransport } from './ModernRecordingTransport.js'

const FIRST_SEGMENT = 1001

/**
 * Units per second that declared durations are counted in. `EXTINF` is written
 * to five decimals, so counting whole units keeps every track's printed total
 * exactly the video's.
 */
const DECLARED_UNITS = 100_000

const PLAYLIST_TYPE = 'application/vnd.apple.mpegurl'
const MAX_SESSION_SECONDS = 300
const MAX_PREPARED_BYTES = 64 * 1024 * 1024
const MAX_JOINED_OBJECTS = 256

/**
 * What every transmitted object and session is sealed and labeled with.
 */
export interface ModernRecordingSealing {
  /**
   * The Camera Key's content key (`contentKeyOf`).
   */
  readonly contentKey: Buffer
  /**
   * That content key's Key ID, which the playlists name.
   */
  readonly keyID: bigint
  /**
   * The sensor's UUID, for the session's sensor data.
   */
  readonly sensorUUID: string
}

/**
 * Describes options passed to the {@link ModernRecordingPublisher}.
 */
export interface ModernRecordingPublisherOptions {
  /**
   * The content key and Key ID every object is sealed under.
   */
  readonly sealing: ModernRecordingSealing
  /**
   * The client certificate and key, and the server CAs, of the publishing point.
   */
  readonly credentials: ModernRecordingCredentials
  /**
   * How a publishing connection is opened. Replaced in tests.
   */
  readonly open?: (url: URL, credentials: ModernRecordingCredentials, options?: ModernRecordingTransportOptions) => ModernRecordingTransport
  /**
   * The publishing point's URL, under which each session is uploaded.
   */
  readonly publishingUrl: URL
  /**
   * The first session's number.
   */
  readonly sessionID: bigint
  /**
   * Reserves the number of the next session, when a long clip rolls over.
   */
  readonly nextSessionID?: () => Promise<bigint>
  /**
   * Called when a session starts.
   */
  readonly onSessionStart?: (id: bigint) => void
  /**
   * Called when a session was accepted in full.
   */
  readonly onSessionStop?: (id: bigint) => void
  /**
   * Called when a session failed, with its CMAF Error code.
   */
  readonly onSessionError?: (id: bigint, error: number) => void
  /**
   * The User-Agent every request carries.
   */
  readonly userAgent: string
  /**
   * Cancels the upload.
   */
  readonly signal?: AbortSignal
  /**
   * Where the publisher writes its lines, one per request, session and outcome.
   */
  readonly log: (message: string) => void
  /**
   * How a retry waits. Replaced in tests.
   */
  readonly wait?: (ms: number) => Promise<void>
  /**
   * The clock, in milliseconds since the epoch. Replaced in tests.
   */
  readonly now?: () => number
  /**
   * The highest peak bit rate, both tracks together, this camera's earlier
   * sessions sent. A session declares at least this.
   */
  readonly peakBitrate?: number
}

/**
 * One segment of a clip, in the clear. The initialization comes first, then the fragments in order.
 */
export interface ModernRecordingPublishSegment {
  /**
   * The initialization segment or a media fragment.
   */
  readonly kind: 'fragment' | 'initialization'
  /**
   * Its bytes, in the clear.
   */
  readonly data: Buffer
  /**
   * When it was recorded, in milliseconds since the epoch. A session the hub did not date takes it as its date.
   */
  readonly recordedAt?: number
  /**
   * The NTP time the hub dated a fragment's first video decode time by, when
   * known. It becomes every track's producer reference and, for a session's
   * first fragment, the session's date.
   */
  readonly anchor?: bigint
  /**
   * A fragment's position in its recording, which {@link ModernRecordingPublishSource.last} bounds.
   */
  readonly index?: number
}

/**
 * What a clip is published from.
 */
export interface ModernRecordingPublishSource {
  /**
   * The initialization, then each fragment in order.
   */
  segments: () => AsyncIterable<ModernRecordingPublishSegment>
  /**
   * The last fragment in the clip, by index, once the clip is bounded. A fragment
   * the publisher read ahead of a bound that came after it is not sent.
   */
  last?: () => number | undefined
}

/**
 * How an upload ended, as in {@link ModernUploadResult.end}.
 */
export type ModernRecordingPublishEnd = 'empty' | 'failed' | 'finished' | 'refused'

/**
 * How an upload ended, with the CMAF Error code reported for a failure.
 */
export interface ModernRecordingPublishResult {
  readonly end: ModernRecordingPublishEnd
  readonly error?: number
  readonly reason: string
}

interface Prepared {
  parts: ModernRecordingTrackFragment[]
  readonly objects: ModernRecordingPublishSegment[]
  /**
   * Each object's own tracks, so a segment a bound falls inside is rebuilt
   * without reading its objects again, as a camera may have reused their buffers.
   */
  readonly pieces: (readonly ModernRecordingTrackFragment[])[]
  /**
   * When its first picture was taken, as the hub dated it or else as recorded.
   */
  readonly date: Date
  /**
   * The seconds its video carries. A session is as long as its video, as every
   * track's declarations end where the video's do, and sound can be carried from
   * one fragment into the next.
   */
  seconds: number
}

/**
 * One segment as transmitted, as its sealed bytes and the seconds its samples carry.
 */
interface Rated {
  readonly bytes: number
  readonly seconds: number
}

interface Session {
  readonly id: bigint
  readonly startedAt: number
  readonly target: number
  readonly segments: Map<number, ModernRecordingSegmentEntry[]>
  readonly opened: Set<number>
  /**
   * Seconds of samples each track's accepted segments carry, for the closing summary.
   */
  readonly carried: Map<number, number>
  /**
   * Each track's accepted segments as transmitted, for the peak it sent.
   */
  readonly sent: Map<number, Rated[]>
  /**
   * The session's first picture, in seconds of source time. Every track's declarations start there.
   */
  readonly origin: number
  /**
   * How far each track's declarations reach, by track, in {@link DECLARED_UNITS} from the origin.
   */
  readonly declared: Map<number, number>
  summarized?: boolean
  seconds: number
  failure?: ModernRecordingPublishResult
  ended: boolean
}

/**
 * Uploads one clip's sessions, their playlists and their sealed objects in order, with
 * retries, and reports each session's outcome.
 */
export class ModernRecordingPublisher {
  private readonly options: ModernRecordingPublisherOptions
  private transport: ModernRecordingTransport | undefined
  private readonly activeConnections = new Map<ModernRecordingTransport, number>()
  private readonly retired = new Set<ModernRecordingTransport>()
  private readonly closedTransports = new WeakSet<ModernRecordingTransport>()
  private readonly closing: Promise<void>[] = []
  private session: Session | undefined
  private tracks: readonly ModernRecordingTrack[] = []
  private acceptedBytes = 0
  /**
   * The highest peak bit rate, both tracks together, any of this upload's sessions sent.
   */
  private sentPeak = 0
  private acceptedSegments = 0
  private retries = 0
  private readonly reportedErrors = new Set<bigint>()

  constructor(options: ModernRecordingPublisherOptions) {
    this.options = options
  }

  /**
   * The highest peak bit rate, both tracks together, this upload's closed sessions sent.
   */
  get peakBitrate(): number {
    return this.sentPeak
  }

  /**
   * Publishes the source to its end, or until the upload is cancelled.
   *
   * @param source - the clip to publish
   * @returns how the upload ended. It never rejects.
   */
  async run(source: ModernRecordingPublishSource): Promise<ModernRecordingPublishResult> {
    const iterator = source.segments()[Symbol.asyncIterator]()
    const { signal } = this.options
    const onAbort = (): void => {
      this.close(this.transport)
      for (const transport of this.retired) {
        this.close(transport)
      }
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    let result: ModernRecordingPublishResult
    try {
      result = await this.upload(iterator, source.last)
    } catch (error) {
      result = error instanceof ModernRecordingTrackError
        ? { end: 'failed', error: ModernCMAFError.INVALID_DATA, reason: 'the recording could not be split into supported tracks' }
        : { end: 'failed', error: ModernCMAFError.UNKNOWN, reason: 'a local recording or publication operation failed' }
      this.fail(this.session, result)
    } finally {
      // close only accepted track openings. Cancellation is stricter, as revoked
      // credentials must never be presented again by a cleanup connection
      if (this.session !== undefined && !this.session.ended && !this.isCancelled()) {
        await this.closeSession(this.session, true).catch(() => undefined)
      }
      signal?.removeEventListener('abort', onAbort)
      this.close(this.transport)
      this.transport = undefined
      for (const transport of this.retired) {
        this.close(transport)
      }
      this.retired.clear()
      await Promise.all(this.closing)
      const returned = iterator.return === undefined
        ? undefined
        : Promise.resolve().then(() => iterator.return!(undefined)).catch(() => undefined)
      if (returned !== undefined) {
        if (this.isCancelled()) {
          // a foreign async generator can be stuck inside its own awaited next. A
          // camera's clip ends on the abort, but any source gets a bound
          await bounded(returned, 1000)
        } else {
          await returned
        }
      }
    }
    if (this.isCancelled()) {
      result = this.cancellation()
      this.fail(this.session, result)
    }
    this.options.log(`Upload ${result.end}; ${String(this.acceptedSegments)} track segments, ${String(this.acceptedBytes)} clear bytes accepted; ${String(this.retries)} retries; ${result.reason}`)
    return result
  }

  private async upload(iterator: AsyncIterator<ModernRecordingPublishSegment>, bound?: () => number | undefined): Promise<ModernRecordingPublishResult> {
    if (this.isCancelled()) {
      return this.cancellation()
    }
    const first = await this.next(iterator)
    if (first.done === true) {
      return { end: 'empty', reason: 'the recording ended before initialization' }
    }
    if (first.value.kind !== 'initialization') {
      throw new ModernRecordingTrackError('The recording must begin with initialization')
    }
    const init = first.value
    const splitter = new ModernRecordingTrackSplitter(init.data)
    this.tracks = splitter.tracks
    if (!this.tracks.some(track => track.name === 'video') || this.tracks.some(track => track.codecs === undefined)) {
      throw new ModernRecordingTrackError('Every advertised track needs an actual codec')
    }
    const window: Prepared[] = []
    const timeline = new Map<number, bigint>()
    let ended = false
    const prepared = (segment: ModernRecordingPublishSegment, parts: readonly ModernRecordingTrackFragment[], date: Date): Prepared => {
      const video = parts.find(part => part.name === 'video')
      if (video === undefined) {
        throw new ModernRecordingTrackError('A segment needs video samples')
      }
      return {
        date,
        objects: [segment],
        parts: [...parts],
        pieces: [parts],
        seconds: video.seconds,
      }
    }
    const prepare = (segment: ModernRecordingPublishSegment): Prepared => prepared(segment, splitter.splitFragment(segment.data, segment.anchor),
      ntpToDate(segment.anchor) ?? new Date(segment.recordedAt ?? this.now()))
    const fill = async (): Promise<void> => {
      while (!ended && window.length < 3 && !this.isCancelled()) {
        const next = await this.next(iterator)
        if (next.done === true) {
          ended = true
          break
        }
        if (next.value.kind !== 'fragment') {
          throw new ModernRecordingTrackError('Unexpected initialization after media')
        }
        const prepared = prepare(next.value)
        for (const part of prepared.parts) {
          const previous = timeline.get(part.trackId)
          if (previous !== undefined && previous !== part.decodeTime) {
            throw new ModernRecordingTrackError('A track decode timeline is discontinuous')
          }
          timeline.set(part.trackId, part.decodeTime + part.durationTicks)
        }
        if (!prepared.parts.find(part => part.name === 'video')!.startsWithSyncSample) {
          const previous = window.at(-1)
          if (previous === undefined) {
            throw new ModernRecordingTrackError('Initial video sample is not independently decodable')
          }
          join(previous, prepared)
        } else {
          window.push(prepared)
        }
        const bytes = window.reduce((sum, entry) => sum + entry.parts.reduce((total, part) => total + part.data.length, 0), 0)
        if (bytes > MAX_PREPARED_BYTES || window.some(entry => entry.objects.length > MAX_JOINED_OBJECTS)) {
          throw new ModernRecordingTrackError('Prepared recording exceeds the bounded lookahead')
        }
      }
    }
    // the clip ends before the first fragment read ahead of its bound, which may
    // fall inside a segment that joined the fragments after it
    const trim = (): void => {
      const last = bound?.()
      if (last === undefined) {
        return
      }
      for (const [at, entry] of window.entries()) {
        const kept = entry.objects.findIndex(object => object.index !== undefined && object.index > last)
        if (kept !== -1) {
          window.length = at
          if (kept > 0) {
            const first = prepared(entry.objects[0], entry.pieces[0], entry.date)
            for (let piece = 1; piece < kept; piece += 1) {
              join(first, prepared(entry.objects[piece], entry.pieces[piece], entry.date))
            }
            window.push(first)
          }
          ended = true
          return
        }
      }
    }
    let id = this.options.sessionID
    for (;;) {
      await fill()
      trim()
      if (this.isCancelled()) {
        return this.cancellation()
      }
      let current = window.shift()
      if (current === undefined) {
        break
      }
      const follower = ended && window.length === 1
        ? window[0]
        : undefined
      let session = this.session
      if (session !== undefined && this.endsBefore(session, current, ended && window.length === 0, follower)) {
        if (this.options.nextSessionID === undefined) {
          throw new Error('A rollover needs a durable session reservation')
        }
        // reserve before finalizing the current session. A durable-store failure
        // remains an error on an active session, rather than following its Stop
        id = await this.options.nextSessionID()
        if (this.isCancelled()) {
          return this.cancellation()
        }
        await this.closeSession(session)
        if (session.failure !== undefined) {
          return session.failure
        }
        this.close(this.transport)
        this.transport = undefined
        session = undefined
        // a bound that came while the session closed may end the clip before what
        // was to open the next. One that comes while the next opens leaves it its
        // first segment, as a session cannot close without media
        window.unshift(current)
        trim()
        current = window.shift()
        if (current === undefined) {
          break
        }
      }
      if (session === undefined) {
        session = await this.beginSession(id, [current, ...window])
        this.session = session
        if (session.failure !== undefined) {
          return session.failure
        }
      }
      // each segment declares the time up to where its own samples end, on one
      // timeline from the session's first picture, since a fragment's sound can arrive
      // in the fragment before or after it. The ingest service pads every track
      // shorter than the longest, and the Home app cannot fetch that padding and
      // abandons the clip, so each track's last segment ends where the video does
      await Promise.all(current.parts.map(async (part) => {
        const from = session.declared.get(part.trackId) ?? 0
        const units = durationInUnits(part, session.origin, from)
        const declared = units / DECLARED_UNITS
        const entries = session.segments.get(part.trackId)!
        const uri = `segment_${String(FIRST_SEGMENT + entries.length)}.m4s`
        const track = this.tracks.find(track => track.trackId === part.trackId)!
        // sealed once, so a retry sends identical bytes
        const outcome = await this.sendWithRetry(`${prefix(session.id)}${wireName(track)}/${uri}`, this.seal(part.data), 'video/iso.segment', {
          'x-extinf-duration': declared.toFixed(5),
        })
        if (accepted(outcome)) {
          session.carried.set(part.trackId, (session.carried.get(part.trackId) ?? 0) + part.seconds)
          session.sent.get(part.trackId)!.push({ bytes: part.data.length + SEAL_IV_BYTES + SEAL_TAG_BYTES, seconds: part.seconds })
          entries.push({ seconds: declared, uri })
          session.declared.set(part.trackId, from + units)
          this.acceptedBytes += part.data.length
          this.acceptedSegments += 1
        } else {
          this.fail(session, endedBy(outcome, 'a media segment'))
        }
      }))
      if (session.failure !== undefined) {
        return session.failure
      }
      session.seconds += current.seconds
    }
    if (this.isCancelled()) {
      return this.cancellation()
    }
    if (this.session === undefined) {
      return { end: 'empty', reason: 'the recording ended before its first segment' }
    }
    await this.closeSession(this.session)
    return this.session.failure ?? { end: 'finished', reason: 'all track final playlists were accepted' }
  }

  private async beginSession(id: bigint, known: readonly Prepared[]): Promise<Session> {
    const firstVideo = known[0].parts.find(part => part.name === 'video')!
    const origin = Number(firstVideo.decodeTime) / firstVideo.timescale
    const session: Session = {
      ended: false,
      id,
      opened: new Set(),
      origin,
      seconds: 0,
      segments: new Map(this.tracks.map(track => [track.trackId, []])),
      declared: new Map(),
      carried: new Map(),
      sent: new Map(this.tracks.map(track => [track.trackId, []])),
      startedAt: this.now(),
      // RFC 8216 fixes the target at opening. Leave headroom over the prepared declarations.
      target: Math.ceil(longestDeclaredDuration(known, origin, { videoTrackId: firstVideo.trackId })) + 1,
    }
    // keep the affected session available even when initialization fails
    this.session = session
    this.options.onSessionStart?.(id)
    const video = this.tracks.find(track => track.name === 'video')!
    const audio = this.tracks.find(track => track.name === 'audio')
    const videoRate = bitrate(video, known, session.target)
    const audioRate = audio === undefined
      ? { average: 0, peak: 0 }
      : bitrate(audio, known, session.target)
    const { sealing } = this.options
    const master = Buffer.from(multivariantPlaylist({
      ...(audio === undefined
        ? {}
        : {
            audio: {
              ...(audio.channels === undefined
                ? {}
                : { channels: audio.channels }),
              mediaUri: 'audio1/index.m3u8',
            },
          }),
      averageBandwidth: videoRate.average + audioRate.average,
      // at least the highest peak this camera has sent, because the master is written
      // before most of its segments, and later segments can be larger than the
      // first. RFC 8216 §4.3.4.2 asks such a playlist for a representative rate
      bandwidth: Math.max(videoRate.peak + audioRate.peak, this.sentPeak, this.options.peakBitrate ?? 0),
      codecs: [
        video.codecs,
        ...(audio === undefined
          ? []
          : [audio.codecs]),
      ].join(','),
      mediaUri: 'high/index.m3u8',
      ...(video.resolution === undefined
        ? {}
        : { resolution: video.resolution }),
      session: {
        keyUri: keyUriOf(sealing.keyID),
        // the session's own first picture, at the precision the Home app parses
        sealedTimestamp: sealSessionValue(sealing.contentKey, sealing.keyID, known[0].date.toISOString()),
        sensorUUID: sealing.sensorUUID,
      },
    }))
    const opening = await this.sendWithRetry(`${prefix(id)}index.m3u8`, master, PLAYLIST_TYPE)
    if (!accepted(opening)) {
      this.fail(session, endedBy(opening, 'the master playlist'))
      return session
    }
    await Promise.all(this.tracks.map(async (track) => {
      const name = wireName(track)
      const playlist = await this.sendWithRetry(`${prefix(id)}${name}/index.m3u8`, this.playlist(session, track, false), PLAYLIST_TYPE)
      if (!accepted(playlist)) {
        this.fail(session, endedBy(playlist, 'an opening track playlist'))
        return
      }
      session.opened.add(track.trackId)
      const init = await this.sendWithRetry(`${prefix(id)}${name}/${name}.init`, this.seal(track.init), 'video/mp4')
      if (!accepted(init)) {
        this.fail(session, endedBy(init, 'a track initialization'))
      }
    }))
    return session
  }

  private async closeSession(session: Session, cleanup = false): Promise<void> {
    if (session.ended || this.isCancelled()) {
      return
    }
    if (!cleanup && this.tracks.some(track => session.segments.get(track.trackId)!.length === 0)) {
      this.fail(session, { end: 'failed', error: ModernCMAFError.INVALID_DATA, reason: 'an advertised track contained no media' })
    }
    // every track's last segment ends where the video's does, so every final
    // playlist declares the same total, to the unit it is written in
    const videoEnd = session.declared.get(this.tracks.find(track => track.name === 'video')!.trackId)
    for (const track of this.tracks) {
      const entries = session.segments.get(track.trackId)!
      const last = entries.at(-1)
      const end = session.declared.get(track.trackId)
      if (videoEnd !== undefined && last !== undefined && end !== undefined && end !== videoEnd) {
        const units = alignedDurationInUnits(Math.round(last.seconds * DECLARED_UNITS), end, videoEnd)
        // only the last segment is adjusted. A track that already runs past the
        // video's end before it has fragments that do not pair their tracks
        if (units < 1) {
          this.fail(session, { end: 'failed', error: ModernCMAFError.INVALID_DATA, reason: 'a track runs past the video\'s end by more than its last segment' })
          continue
        }
        const seconds = units / DECLARED_UNITS
        if (Math.round(seconds) > session.target) {
          this.fail(session, { end: 'failed', error: ModernCMAFError.INVALID_DATA, reason: 'the final track segment exceeds its playlist target duration' })
          continue
        }
        entries[entries.length - 1] = { ...last, seconds }
        session.declared.set(track.trackId, videoEnd)
      }
    }
    await Promise.all(this.tracks.filter(track => session.opened.has(track.trackId)).map(async (track) => {
      // failure cleanup is bounded to one attempt per outstanding track
      const path = `${prefix(session.id)}${wireName(track)}/index.m3u8`
      const body = this.playlist(session, track, true)
      const outcome = cleanup
        ? await this.send(path, body, PLAYLIST_TYPE)
        : await this.sendWithRetry(path, body, PLAYLIST_TYPE)
      if (accepted(outcome)) {
        session.opened.delete(track.trackId)
      } else {
        this.fail(session, endedBy(outcome, 'a final track playlist'))
      }
    }))
    if (session.failure === undefined && !this.isCancelled()) {
      session.ended = true
      this.options.onSessionStop?.(session.id)
      this.sentPeak = Math.max(this.sentPeak, [
        ...session.sent.values(),
      ].reduce((sum, segments) => sum + peakRate(segments, session.target), 0))
    }
    this.summarize(session)
  }

  /**
   * Logs one line per session, with each track's segments, the seconds of samples
   * they carry and the seconds its playlist declares. A declared total that differs
   * between tracks is a clip the Home app abandons.
   */
  private summarize(session: Session): void {
    if (session.summarized === true) {
      return
    }
    session.summarized = true
    const tracks = this.tracks.map((track) => {
      const entries = session.segments.get(track.trackId)!
      const declared = entries.reduce((sum, entry) => sum + entry.seconds, 0)
      return `${track.name} ${String(entries.length)} segment(s), ${(session.carried.get(track.trackId) ?? 0).toFixed(3)} s carried, ${declared.toFixed(5)} s declared`
    })
    this.options.log(`${prefix(session.id).slice(0, -1)}: ${tracks.join('; ')}`)
  }

  private playlist(session: Session, track: ModernRecordingTrack, ended: boolean): Buffer {
    const name = wireName(track)
    return Buffer.from(mediaPlaylist({
      ended,
      initUri: `${name}.init`,
      keyUri: keyUriOf(this.options.sealing.keyID),
      mediaSequence: FIRST_SEGMENT,
      segments: session.segments.get(track.trackId)!,
      targetDuration: session.target,
    }))
  }

  /**
   * One transmitted object, made of a fresh IV, the ciphertext and the tag.
   */
  private seal(clear: Buffer): Buffer {
    return sealWhole(this.options.sealing.contentKey, clear)
  }

  private endsBefore(session: Session, current: Prepared, finalSegment: boolean, lastFollower?: Prepared): boolean {
    const upcoming = lastFollower === undefined
      ? [current]
      : [current, lastFollower]
    if (Math.round(longestDeclaredDuration(upcoming, session.origin, { declared: session.declared })) > session.target) {
      return true
    }
    return !finalSegment && session.seconds > 0 && (this.now() - session.startedAt >= MAX_SESSION_SECONDS * 1000
      || session.seconds + current.seconds > MAX_SESSION_SECONDS
      || (lastFollower !== undefined && session.seconds + current.seconds + lastFollower.seconds > MAX_SESSION_SECONDS))
  }

  private async sendWithRetry(path: string, body: Buffer, type: string, headers: ModernRecordingRequestHeaders = {}): Promise<ModernRecordingSendOutcome> {
    let outcome: ModernRecordingSendOutcome = { error: 'the upload was cancelled', retryable: false }
    for (let attempt = 0; attempt < 3 && !this.isCancelled(); attempt += 1) {
      const transport = this.connection()
      outcome = await this.send(path, body, type, headers, transport)
      if (accepted(outcome) || !transient(outcome) || attempt === 2 || this.isCancelled()) {
        return outcome
      }
      // parallel track failures may refer to the same retired connection, so only its owner
      // retires it, and the retries share the replacement
      if (this.transport === transport) {
        this.retired.add(transport)
        this.transport = undefined
        if ((this.activeConnections.get(transport) ?? 0) === 0) {
          this.close(transport)
          this.retired.delete(transport)
        }
      }
      this.retries += 1
      // unref'd, as a pending retry is no reason for the process to stay up
      const wait = this.options.wait ?? (async (ms: number) => sleep(ms, undefined, this.options.signal === undefined
        ? { ref: false }
        : { ref: false, signal: this.options.signal }).catch(() => undefined))
      await wait(500)
    }
    return outcome
  }

  private async send(path: string, body: Buffer, type: string, headers: ModernRecordingRequestHeaders = {}, transport?: ModernRecordingTransport): Promise<ModernRecordingSendOutcome> {
    if (this.isCancelled()) {
      return { error: 'the upload was cancelled', retryable: false }
    }
    let outcome: ModernRecordingSendOutcome
    const own = transport ?? this.connection()
    this.activeConnections.set(own, (this.activeConnections.get(own) ?? 0) + 1)
    try {
      outcome = await own.send(path, body, type, { ...headers, 'user-agent': this.options.userAgent })
    } catch {
      outcome = { error: 'the transport failed without an outcome' }
    } finally {
      const active = (this.activeConnections.get(own) ?? 1) - 1
      if (active === 0) {
        this.activeConnections.delete(own)
        if (this.retired.delete(own)) {
          this.close(own)
        }
      } else {
        this.activeConnections.set(own, active)
      }
    }
    const line = `Upload ${path}, ${type}, ${String(body.length)} bytes: ${describeOutcome(outcome)}`
    this.options.log(line)
    return outcome
  }

  private async next(iterator: AsyncIterator<ModernRecordingPublishSegment>): Promise<IteratorResult<ModernRecordingPublishSegment>> {
    const signal = this.options.signal
    if (signal === undefined) {
      return iterator.next()
    }
    if (signal.aborted) {
      return { done: true, value: undefined }
    }
    return new Promise((resolve, reject) => {
      const abort = (): void => {
        resolve({ done: true, value: undefined })
      }
      signal.addEventListener('abort', abort, { once: true })
      void iterator.next().then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    })
  }

  private close(transport: ModernRecordingTransport | undefined): void {
    if (transport !== undefined && !this.closedTransports.has(transport)) {
      this.closedTransports.add(transport)
      try {
        this.closing.push(Promise.resolve(transport.close()).catch(() => undefined))
      } catch {
        // cleanup failures must not replace the publication outcome
      }
    }
  }

  private connection(): ModernRecordingTransport {
    this.transport ??= (this.options.open ?? openRecordingTransport)(this.options.publishingUrl, this.options.credentials)
    return this.transport
  }

  private fail(session: Session | undefined, failure: ModernRecordingPublishResult): void {
    if (this.isCancelled()) {
      failure = this.cancellation()
    }
    const id = session?.id ?? this.options.sessionID
    if (session !== undefined && session.failure === undefined) {
      session.failure = failure
    }
    if (!this.reportedErrors.has(id)) {
      this.reportedErrors.add(id)
      this.options.onSessionError?.(id, failure.error ?? ModernCMAFError.UNKNOWN)
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)()
  }

  private isCancelled(): boolean {
    return this.options.signal?.aborted === true
  }

  private cancellation(): ModernRecordingPublishResult {
    return { end: 'failed', error: ModernCMAFError.CANCELED, reason: 'the upload was cancelled' }
  }
}

function prefix(id: bigint): string {
  return `session_${String(id)}/`
}

function wireName(track: ModernRecordingTrack): string {
  return track.name === 'video'
    ? 'high'
    : 'audio1'
}

function durationInUnits(part: ModernRecordingTrackFragment, origin: number, from: number): number {
  const end = Math.round(((Number(part.decodeTime) + Number(part.durationTicks)) / part.timescale - origin) * DECLARED_UNITS)
  return Math.max(1, end - from)
}

function alignedDurationInUnits(units: number, end: number, videoEnd: number): number {
  return units + videoEnd - end
}

function longestDeclaredDuration(
  known: readonly Prepared[],
  origin: number,
  { declared, videoTrackId }: { declared?: ReadonlyMap<number, number>, videoTrackId?: number },
): number {
  const ends = new Map(declared)
  const last = new Map<number, number>()
  let longest = 0
  for (const { parts } of known) {
    for (const part of parts) {
      const from = ends.get(part.trackId) ?? 0
      const units = durationInUnits(part, origin, from)
      ends.set(part.trackId, from + units)
      last.set(part.trackId, units)
      longest = Math.max(longest, units)
    }
  }
  if (videoTrackId !== undefined) {
    // Set the opening target to fit the closing adjustment if these are all the segments.
    const videoEnd = ends.get(videoTrackId)!
    for (const [trackId, units] of last) {
      longest = Math.max(longest, alignedDurationInUnits(units, ends.get(trackId)!, videoEnd))
    }
  }
  return longest / DECLARED_UNITS
}

function bitrate(track: ModernRecordingTrack, known: readonly Prepared[], target: number): { average: number, peak: number } {
  // what is transmitted, as the sealing adds an IV and a tag to every object
  const segments = known.flatMap((entry) => {
    const part = entry.parts.find(part => part.trackId === track.trackId)
    return part === undefined
      ? []
      : [
          { bytes: part.data.length + SEAL_IV_BYTES + SEAL_TAG_BYTES, seconds: part.seconds },
        ]
  })
  return {
    average: rateOf(segments),
    peak: peakRate(segments, target),
  }
}

/**
 * The peak segment bit rate of RFC 8216 §4.3.4.2, which is the highest rate of any
 * run of contiguous segments lasting 0.5 to 1.5 target durations, or the whole
 * run's rate while no run is that long. It is not any one segment's, because a
 * keyframe-only fragment at a stream's start reads tens of megabits a second on its own.
 */
function peakRate(segments: readonly Rated[], target: number): number {
  let peak = 0
  for (let first = 0; first < segments.length; first += 1) {
    let bytes = 0
    let seconds = 0
    for (let last = first; last < segments.length; last += 1) {
      bytes += segments[last].bytes
      seconds += segments[last].seconds
      if (seconds > 1.5 * target) {
        break
      }
      if (seconds >= 0.5 * target) {
        peak = Math.max(peak, bytes * 8 / seconds)
      }
    }
  }
  return peak > 0
    ? peak
    : rateOf(segments)
}

function rateOf(segments: readonly Rated[]): number {
  const seconds = segments.reduce((sum, segment) => sum + segment.seconds, 0)
  return seconds > 0
    ? segments.reduce((sum, segment) => sum + segment.bytes, 0) * 8 / seconds
    : 0
}

function join(previous: Prepared, next: Prepared): void {
  for (const part of next.parts) {
    const index = previous.parts.findIndex(entry => entry.trackId === part.trackId)
    const old = previous.parts[index]
    if (old === undefined) {
      previous.parts.push(part)
    } else {
      previous.parts[index] = {
        ...old,
        data: Buffer.concat([old.data, part.data]),
        durationTicks: old.durationTicks + part.durationTicks,
        seconds: old.seconds + part.seconds,
        sampleBytes: old.sampleBytes + part.sampleBytes,
        sampleCount: old.sampleCount + part.sampleCount,
      }
    }
  }
  previous.objects.push(...next.objects)
  previous.pieces.push(...next.pieces)
  previous.seconds += next.seconds
}

function endedBy(outcome: ModernRecordingSendOutcome, what: string): ModernRecordingPublishResult {
  return {
    end: outcome.status === undefined || transient(outcome)
      ? 'failed'
      : 'refused',
    error: errorCodeOf(outcome),
    reason: `${what} was not accepted`,
  }
}

/**
 * Whether an outcome may be retried, as a failure below HTTP or a 5xx answer may.
 */
export function transient(outcome: ModernRecordingSendOutcome): boolean {
  return outcome.retryable !== false && (outcome.status === undefined || outcome.status >= 500)
}

/**
 * The CMAF Error code, as Apple's guide numbers them, for an outcome that was not an acceptance.
 */
export function errorCodeOf(outcome: ModernRecordingSendOutcome): number {
  const { error = '', status } = outcome
  if (status === undefined) {
    if (/ENOTFOUND|EAI_AGAIN/u.test(error)) {
      return ModernCMAFError.CANNOT_FIND_HOST
    }
    if (outcome.tls === undefined && /cert|verify|self_signed/iu.test(error)) {
      return ModernCMAFError.CERT_CONNECTION_FAILURE
    }
    return /no progress/u.test(error)
      ? ModernCMAFError.TIMEOUT
      : ModernCMAFError.CONNECTION_FAILED
  }
  switch (status) {
    case 400:
      return ModernCMAFError.HTTP_BAD_REQUEST
    case 401:
    case 403:
      return ModernCMAFError.HTTP_INVALID_TOKEN
    case 404:
      return ModernCMAFError.HTTP_NOT_FOUND
    case 412:
      return ModernCMAFError.HTTP_INIT_MISSING
    case 415:
      return ModernCMAFError.HTTP_UNSUPPORTED_MEDIA_TYPE
    case 503:
      return ModernCMAFError.HTTP_SERVICE_UNAVAILABLE
    default:
      return status >= 500
        ? ModernCMAFError.HTTP_INTERNAL_SERVER_ERROR
        : ModernCMAFError.UNKNOWN
  }
}

async function bounded(pending: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      pending,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
        timer.unref() // a bound, not work of its own
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
