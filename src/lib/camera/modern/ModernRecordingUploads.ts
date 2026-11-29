import type {
  ModernIngestUserAgent,
  ModernRecordingClip,
  ModernRecordingEvent,
  ModernRecordingMediaDelegate,
  ModernUploadCommandResult,
  ModernUploadResult,
} from './ModernCameraOptions.js'
import type { BufferUploadCommandWrite, CameraRecordingPublishingPointValue, ClientCertificateWrite } from './ModernCameraTLV.js'
import type { ModernRecordingIdentityManagement } from './ModernRecordingIdentity.js'
import type { ModernRecordingLedgers, ModernStreamLedger } from './ModernRecordingLedgers.js'
import type { ModernRecordingPublishResult, ModernRecordingPublishSegment } from './ModernRecordingPublisher.js'
import type { ModernRecordingCredentials, ModernRecordingTransport, ModernRecordingTransportOptions } from './ModernRecordingTransport.js'

import { ModernBufferEventType } from './ModernCameraOptions.js'
import { ModernBufferStopAction, ModernBufferUploadCommand, ModernCMAFError } from './ModernCameraTLV.js'
import { contentKeyOf, keyIDOf } from './ModernRecordingCrypto.js'
import { describeReference, describeTime, deviation, entryAt } from './ModernRecordingLedgers.js'
import { ModernRecordingPublisher } from './ModernRecordingPublisher.js'
import { formatUserAgent } from './ModernRecordingTransport.js'

/**
 * How long a timed clip whose recording and analysis stream have both ended
 * waits for the hub's Stop or a confirmation of its next fragment. The hub sends
 * its last Should Record span and its Stop soon after the stream closes, and this
 * bounds the wait when it does not.
 */
export const STOP_WAIT_MS = 5_000

/**
 * Uploads kept to answer their Stop. When the map is full, the oldest finished one is forgotten
 * (a Stop for it is then answered with clip 0). A running upload is never forgotten.
 */
const MAX_UPLOAD_COMMANDS = 64

/**
 * @private
 */
export interface ModernRecordingUploadsContext {
  /**
   * The camera's media.
   */
  readonly delegate: ModernRecordingMediaDelegate
  /**
   * The recording identity, with the Camera Key and the session numbering.
   */
  readonly identity: ModernRecordingIdentityManagement
  /**
   * The analysis streams' ledgers, which timed commands are resolved on.
   */
  readonly ledgers: ModernRecordingLedgers
  /**
   * The current publishing point.
   */
  readonly publishingPoint: () => CameraRecordingPublishingPointValue | undefined
  /**
   * The current client certificate.
   */
  readonly certificate: () => ClientCertificateWrite | undefined
  /**
   * Whether the home allows recording.
   */
  readonly recordingActive: () => boolean
  /**
   * The imaging sensor the playlists name.
   */
  readonly sensorUUID: string
  /**
   * The ingest User-Agent's parts.
   */
  readonly userAgent: () => ModernIngestUserAgent
  /**
   * Queues an event for the home hub.
   */
  readonly report: (event: ModernRecordingEvent) => void
  /**
   * Each command applied or refused.
   */
  readonly onCommand: (result: ModernUploadCommandResult) => void
  /**
   * How each clip's upload ended.
   */
  readonly onUpload: (result: ModernUploadResult) => void
  /**
   * Writes a debug line about the camera. The publisher's lines go here too.
   */
  readonly log: (message: string) => void
  /**
   * The clock, in milliseconds since the epoch.
   */
  readonly now: () => number
  /**
   * How a publishing connection is opened. Replaced in tests.
   */
  readonly open?: (url: URL, credentials: ModernRecordingCredentials, options?: ModernRecordingTransportOptions) => ModernRecordingTransport
  /**
   * How a retry waits. Replaced in tests.
   */
  readonly wait?: (ms: number) => Promise<void>
}

/**
 * The hub's claim on part of a recording.
 */
interface Upload {
  readonly abort: AbortController
  /**
   * Ends the camera's segments: with the upload, or once a clip a Stop bounded has published its last fragment.
   */
  readonly segments: AbortController
  readonly clipID: bigint
  readonly sessionID: bigint
  readonly clip: ModernRecordingClip
  readonly startAndStop: boolean
  /**
   * The stream its times were read on. Absent for an untimed command.
   */
  readonly ledger?: ModernStreamLedger
  /**
   * The Start's raw time, to recognize a repeat.
   */
  readonly requestedStart?: bigint
  /**
   * The first fragment in the clip, by recording index.
   */
  readonly first: number
  /**
   * The last, once a Stop or Start-and-Stop bounds the clip.
   */
  last?: number
  /**
   * The last fragment handed on for publishing. One the publisher read ahead of a later bound is not sent.
   */
  published?: number
  stopped: boolean
  running: boolean
  recordingEnded: boolean
  readonly changed: (() => void)[]
  done?: Promise<void>
  /**
   * The factory resets counted when the hub wrote its Start. An upload from before the latest one no longer reports.
   */
  readonly resets: number
}

/**
 * Applies the hub's Buffer Upload commands to what the analysis streams were
 * sent, and publishes each claimed clip. The Hub Session ID is the command and
 * deduplication key, and the Clip ID is the first upload-session number reserved
 * for it, and later sessions of a long clip take their own numbers.
 *
 * @private
 */
export class ModernRecordingUploads {
  private readonly bySession = new Map<bigint, Upload>()
  private commands: Promise<unknown> = Promise.resolve()
  private closed = false
  private resets = 0
  /**
   * The highest peak bit rate, both tracks together, this camera's clips have
   * sent since it started. Every later session's master declares at least this.
   */
  private peakBitrate = 0

  constructor(private readonly context: ModernRecordingUploadsContext) {}

  /**
   * Applies a Buffer Upload command and answers with its Clip ID. Commands are
   * applied one at a time, so each sees the state the previous one left.
   */
  handle(request: BufferUploadCommandWrite): Promise<bigint> {
    // read now, as a factory reset also ends the commands still waiting their turn
    const resets = this.resets
    const next = this.commands.catch(() => undefined).then(async () => {
      try {
        const clipID = await this.apply(request, resets)
        this.notify(() => this.context.onCommand({ clipID, command: request.command, sessionID: request.sessionID }))
        return clipID
      } catch (error) {
        this.notify(() => this.context.onCommand({
          command: request.command,
          refusal: (error as Error).message,
          sessionID: request.sessionID,
        }))
        throw error
      }
    })
    this.commands = next
    return next
  }

  /**
   * Forgets the oldest upload that has finished, to make room for another.
   *
   * @returns false when every upload is still running
   */
  private forgetFinished(): boolean {
    for (const [sessionID, upload] of this.bySession) {
      if (!upload.running) {
        this.bySession.delete(sessionID)
        return true
      }
    }
    return false
  }

  /**
   * A listener's failure never changes what HAP applied.
   */
  private notify(call: () => void): void {
    try {
      call()
    } catch (error) {
      this.context.log(`A recording event listener failed: ${(error as Error).message}`)
    }
  }

  /**
   * A changed or cleared publishing point or certificate revokes every running upload.
   */
  async cancelAll(reason: string, forget: boolean): Promise<void> {
    const uploads = [
      ...this.bySession.values(),
    ].filter(upload => upload.running)
    for (const upload of uploads) {
      upload.abort.abort(reason)
    }
    await Promise.all(uploads.map(async upload => upload.done))
    if (forget) {
      this.bySession.clear()
    }
  }

  /**
   * A factory reset cancels every upload without waiting for it. The hub's event
   * queue starts again, so none of them reports to it any more.
   */
  reset(): void {
    this.resets++
    const uploads = [
      ...this.bySession.values(),
    ].filter(upload => upload.running)
    this.bySession.clear()
    for (const upload of uploads) {
      upload.abort.abort('the camera was reset')
    }
  }

  async destroy(): Promise<void> {
    this.closed = true
    await this.cancelAll('the accessory was torn down', true)
    await this.commands.catch(() => undefined)
  }

  /**
   * Wakes every upload waiting on a fragment's confirmation or its recording's end.
   */
  wake(): void {
    for (const upload of this.bySession.values()) {
      wakeUpload(upload)
    }
  }

  private async apply(request: BufferUploadCommandWrite, resets: number): Promise<bigint> {
    const { log } = this.context
    const command = Number(request.command)
    const sessionID = request.sessionID
    const stopAction = request.stopAction === undefined
      ? undefined
      : Number(request.stopAction)
    const times = [
      request.start === undefined
        ? undefined
        : `start ${describeTime(request.start)}`,
      request.stop === undefined
        ? undefined
        : `stop ${describeTime(request.stop)}`,
      stopAction === undefined
        ? undefined
        : `stop action ${stopAction === ModernBufferStopAction.FINALIZE
          ? 'finalize'
          : stopAction === ModernBufferStopAction.PAUSE
            ? 'pause'
            : String(stopAction)}`,
    ].filter(part => part !== undefined).join(', ')
    const heard = `Upload command ${commandName(command)} for session ${String(sessionID)}${times === ''
      ? ''
      : ` (${times})`}`

    if (resets !== this.resets) {
      log(`${heard}; refused: the camera was reset after the hub wrote it`)
      throw new Error('The camera was reset')
    }
    if (stopAction !== undefined && (command !== ModernBufferUploadCommand.STOP || stopAction !== ModernBufferStopAction.FINALIZE)) {
      throw new Error('The requested Buffer Upload Stop Action cannot be applied')
    }
    const claimed = this.bySession.get(sessionID)
    if (command === ModernBufferUploadCommand.STOP) {
      return this.stop(claimed, request, heard)
    }
    if (command !== ModernBufferUploadCommand.START && command !== ModernBufferUploadCommand.START_AND_STOP) {
      log(`${heard}; not a known command`)
      throw new Error(`Unknown upload command ${String(command)}`)
    }
    if (claimed !== undefined) {
      if (claimed.requestedStart !== request.start) {
        log(`${heard}; a repeat naming a different start, refused`)
        throw new Error('A repeated Buffer Upload Start names a different start')
      }
      log(`${heard}; a repeat, answered clip ${String(claimed.clipID)} again`)
      return claimed.clipID
    }
    const refusal = this.refusal()
    if (refusal !== undefined) {
      log(`${heard}; refused: ${refusal}`)
      throw new Error(refusal)
    }
    if (this.bySession.size >= MAX_UPLOAD_COMMANDS && !this.forgetFinished()) {
      throw new Error('Too many uploads are running')
    }
    const startAndStop = command === ModernBufferUploadCommand.START_AND_STOP

    // the clip is chosen and claimed from the camera before a number is
    // reserved, so a refusal spends none
    let ledger: ModernStreamLedger | undefined
    let first = 0
    let last: number | undefined
    let from = 'its start'
    let reference: { recording: number, index: number } | undefined
    if (request.start !== undefined) {
      const selection = this.context.ledgers.select(request.start, startAndStop
        ? request.stop
        : undefined)
      if (selection === undefined) {
        log(`${heard}; refused: its start is on no stream this camera sent`)
        throw new Error('The requested start is on no stream this camera sent')
      }
      ledger = selection.ledger
      first = selection.first.index
      last = selection.last?.index
      reference = { index: first, recording: selection.first.recording }
      from = `${describeReference(reference)} on stream ${String(ledger.streamId)} (${deviation(selection.first.start, request.start)} from the requested start)`
        + `${last === undefined
          ? ''
          : `, through fragment ${String(last)}`}`
    }
    let clip: ModernRecordingClip
    try {
      clip = await this.context.delegate.openClip({
        ...(reference === undefined
          ? {}
          : { from: reference }),
        sessionID,
        startAndStop,
      })
    } catch (error) {
      log(`${heard}; refused by the camera: ${(error as Error).message}`)
      throw error
    }
    let clipID: bigint
    try {
      const point = this.context.publishingPoint()
      if (this.closed) {
        throw new Error('The recording management is closed')
      }
      // a reset while the camera opened the clip ends the command, even once the hub has provisioned again
      if (resets !== this.resets) {
        throw new Error('The camera was reset')
      }
      if (point === undefined) {
        throw new Error('The publishing point was cleared')
      }
      clipID = this.context.identity.reserve(point.url)
      const afterReservation = this.refusal()
      if (afterReservation !== undefined) {
        throw new Error(afterReservation)
      }
      // an untimed Start-and-Stop names a span that has already happened, so the
      // recording ends here, and the clip is what was recorded of it
      if (startAndStop && request.start === undefined) {
        clip.stopRecording('the hub\'s Start-and-Stop')
      }
    } catch (error) {
      clip.release()
      throw error
    }

    const upload: Upload = {
      abort: new AbortController(),
      changed: [],
      clip,
      clipID,
      first,
      ...(last === undefined
        ? {}
        : { last }),
      ...(ledger === undefined
        ? {}
        : { ledger }),
      recordingEnded: false,
      ...(request.start === undefined
        ? {}
        : { requestedStart: request.start }),
      resets,
      running: true,
      segments: new AbortController(),
      sessionID,
      startAndStop,
      stopped: false,
    }
    upload.abort.signal.addEventListener('abort', () => upload.segments.abort(upload.abort.signal.reason), { once: true })
    this.bySession.set(sessionID, upload)
    void clip.recordingEnded.then(() => {
      upload.recordingEnded = true
      wakeUpload(upload)
    }, () => undefined)
    log(`${heard}; answered clip ${String(clipID)}, uploading from ${from}`)
    upload.done = this.run(upload).catch((error: unknown) => {
      log(`The upload for session ${String(sessionID)} failed: ${(error as Error).message}`)
    }).finally(() => {
      upload.running = false
      // a reset may have mapped a new upload to this session since this one was cancelled
      if ((upload.startAndStop || upload.stopped) && this.bySession.get(sessionID) === upload) {
        this.bySession.delete(sessionID)
      }
      try {
        clip.release()
      } catch (error) {
        log(`Releasing clip ${String(clipID)} failed: ${(error as Error).message}`)
      }
    })
    return clipID
  }

  private stop(claimed: Upload | undefined, request: BufferUploadCommandWrite, heard: string): bigint {
    const { log } = this.context
    if (claimed === undefined) {
      log(`${heard}; no such upload, answered clip 0`)
      return 0n
    }
    claimed.stopped = true
    if (!claimed.running) {
      // its clip was released when it finished. A running upload's mapping goes when it ends
      log(`${heard}; answered clip ${String(claimed.clipID)}, whose upload had already finished`)
      this.bySession.delete(claimed.sessionID)
      return claimed.clipID
    }
    if (request.stop !== undefined && claimed.ledger !== undefined) {
      // a Stop names the end of media the hub was already sent. It bounds the
      // clip, and the recording carries on as its stream decides
      const last = entryAt(claimed.ledger, request.stop, 'end')
      if (last === undefined) {
        log(`${heard}; answered clip ${String(claimed.clipID)}, but its time is before the stream's first fragment: the clip keeps its first fragment only`)
        this.bound(claimed, claimed.first)
      } else {
        this.bound(claimed, Math.max(claimed.first, last.index))
        log(`${heard}; answered clip ${String(claimed.clipID)}, ending at fragment ${String(claimed.last)}`
          + ` (${deviation(last.end, request.stop)} from the requested end)`)
      }
    } else {
      try {
        claimed.clip.stopRecording('the hub stopped the upload')
        log(`${heard}; answered clip ${String(claimed.clipID)}, ending the recording with its last fragment`)
      } catch (error) {
        // the recording's lifetime is the camera's, but the clip ends now, as the hub asked
        const published = claimed.published
        this.bound(claimed, published ?? claimed.first, true)
        log(`${heard}; answered clip ${String(claimed.clipID)}, ending ${published === undefined
          ? 'before its first fragment'
          : `at fragment ${String(published)}`}, as the camera could not end its recording: ${(error as Error).message}`)
      }
    }
    return claimed.clipID
  }

  /**
   * Bounds a clip at fragment `last`. A clip that has published that fragment, or one
   * ending `now`, ends without waiting for a fragment the camera may never send.
   */
  private bound(upload: Upload, last: number, now = false): void {
    upload.last = last
    if (now || (upload.published !== undefined && upload.published >= last)) {
      upload.segments.abort('the clip has published all it will')
    }
    wakeUpload(upload)
  }

  /**
   * Why nothing can be uploaded now, or `undefined` when it can.
   */
  private refusal(): string | undefined {
    if (this.closed) {
      return 'the recording management is closed'
    }
    if (!this.context.recordingActive()) {
      return 'recording is not allowed for this camera in the Home app'
    }
    const { identity } = this.context
    const point = this.context.publishingPoint()
    const missing = [
      point === undefined
        ? 'publishing point'
        : undefined,
      identity.privateKey === undefined
        ? 'certificate request key'
        : undefined,
      this.context.certificate() === undefined
        ? 'client certificate'
        : undefined,
      identity.cameraKey === undefined
        ? 'Camera Key'
        : undefined,
    ].filter(part => part !== undefined)
    if (missing.length > 0) {
      return `not provisioned: no ${missing.join(', no ')}`
    }
    return URL.canParse(point!.url)
      ? undefined
      : 'the publishing point\'s URL does not parse'
  }

  /**
   * Publishes the clip a command selected, sealed under the Camera Key's content key.
   */
  private async run(upload: Upload): Promise<void> {
    const { identity, log } = this.context
    const point = this.context.publishingPoint()
    const certificate = this.context.certificate()
    const cameraKey = identity.cameraKey
    const privateKey = identity.privateKey
    const report = (event: ModernRecordingEvent): void => {
      if (upload.resets === this.resets) {
        this.context.report(event)
      }
    }
    let result: ModernRecordingPublishResult
    if (point === undefined || certificate === undefined || cameraKey === undefined || privateKey === undefined) {
      result = { end: 'failed', error: ModernCMAFError.INVALID_STATE, reason: 'the camera is no longer provisioned' }
      report({ cmafSessionID: upload.clipID, error: ModernCMAFError.INVALID_STATE, type: ModernBufferEventType.ERROR })
    } else {
      // ratchet 0 of the key the hub wrote, typed `content`, which is what the Home app
      // derives from the Key ID the playlists name
      const contentKey = contentKeyOf(cameraKey.key)
      try {
        const uploader = new ModernRecordingPublisher({
          credentials: {
            ca: certificate.ca,
            certificate: certificate.clientCertificate,
            privateKey,
            serverCAs: point.serverCACertificates,
          },
          log: this.context.log,
          nextSessionID: async () => {
            upload.abort.signal.throwIfAborted()
            return identity.reserve(point.url)
          },
          now: this.context.now,
          onSessionError: (id, error) => report({ cmafSessionID: id, error, type: ModernBufferEventType.ERROR }),
          onSessionStart: id => report({ cmafSessionID: id, type: ModernBufferEventType.SESSION_START }),
          onSessionStop: id => report({ cmafSessionID: id, type: ModernBufferEventType.SESSION_STOP }),
          ...(this.context.open === undefined
            ? {}
            : { open: this.context.open }),
          ...(this.peakBitrate > 0
            ? { peakBitrate: this.peakBitrate }
            : {}),
          publishingUrl: new URL(point.url),
          sealing: {
            contentKey,
            keyID: keyIDOf(cameraKey.keyNumber, 'content'),
            sensorUUID: this.context.sensorUUID,
          },
          sessionID: upload.clipID,
          signal: upload.abort.signal,
          userAgent: formatUserAgent(this.context.userAgent()),
          ...(this.context.wait === undefined
            ? {}
            : { wait: this.context.wait }),
        })
        result = await uploader.run({
          last: () => upload.last,
          segments: () => this.range(upload),
        })
        this.peakBitrate = Math.max(this.peakBitrate, uploader.peakBitrate)
      } finally {
        contentKey.fill(0)
      }
    }
    log(`The upload for session ${String(upload.sessionID)} (clip ${String(upload.clipID)}) ${result.end}: ${result.reason}`)
    this.notify(() => this.context.onUpload({
      clipID: upload.clipID,
      end: result.end,
      ...(result.error === undefined
        ? {}
        : { error: result.error }),
      reason: result.reason,
      sessionID: upload.sessionID,
    }))
  }

  /**
   * The initialization, then the clip's fragments as they are recorded. A timed
   * clip takes only fragments the hub has confirmed, by a Should Record span or a
   * Stop, because a camera records ahead of the hub's analysis. Without a Stop it
   * ends at the last confirmed fragment once its recording and stream have ended
   * and {@link STOP_WAIT_MS} has passed.
   */
  private async* range(upload: Upload): AsyncGenerator<ModernRecordingPublishSegment> {
    const { ledgers, log } = this.context
    const signal = upload.abort.signal
    const iterator = upload.clip.segments(upload.segments.signal)[Symbol.asyncIterator]()
    const aborted = new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve()
      } else {
        signal.addEventListener('abort', () => resolve(), { once: true })
      }
    })
    let initialized = false
    let stopWait: ReturnType<typeof setTimeout> | undefined
    let stopWaitOver = false
    try {
      for (;;) {
        const next = await nextOrAbort(iterator, upload.segments.signal)
        if (next.done === true) {
          return
        }
        const segment = next.value
        if (segment.kind === 'initialization') {
          if (initialized) {
            // a second initialization cannot continue the same clip
            return
          }
          initialized = true
          yield {
            data: segment.data,
            kind: 'initialization',
            ...(segment.recordedAt === undefined
              ? {}
              : { recordedAt: segment.recordedAt }),
          }
          continue
        }
        const index = segment.index
        // a camera written in JavaScript can still leave the index out
        if (index === undefined || !initialized) {
          throw new Error('The camera sent a clip fragment without its index or initialization')
        }
        if (index < upload.first) {
          continue
        }
        for (;;) {
          if (signal.aborted || (upload.last !== undefined && index > upload.last)) {
            return
          }
          if (upload.last !== undefined || upload.ledger === undefined || index === upload.first || ledgers.confirmed(upload.ledger, index)) {
            break
          }
          if (upload.recordingEnded && !upload.ledger.attached) {
            if (stopWaitOver) {
              log(`Clip ${String(upload.clipID)} ends before fragment ${String(index)}: its stream closed and no Stop or `
                + `confirmation of fragment ${String(index)} came within ${String(STOP_WAIT_MS / 1000)} s`)
              return
            }
            if (stopWait === undefined) {
              stopWait = setTimeout(() => {
                stopWaitOver = true
                wakeUpload(upload)
              }, STOP_WAIT_MS)
              stopWait.unref()
            }
          }
          await Promise.race([
            ledgers.changed(),
            new Promise<void>(resolve => upload.changed.push(resolve)),
            aborted,
          ])
        }
        const anchor = upload.ledger?.entries.find(entry => entry.index === index)?.start
        upload.published = index
        yield {
          data: segment.data,
          index,
          kind: 'fragment',
          ...(anchor === undefined
            ? {}
            : { anchor }),
          ...(segment.recordedAt === undefined
            ? {}
            : { recordedAt: segment.recordedAt }),
        }
        if (upload.last !== undefined && index >= upload.last) {
          return
        }
      }
    } finally {
      clearTimeout(stopWait)
      // the signal tells a camera whose source has not ended that the clip has. The
      // source may be waiting on its next fragment, so it is released without waiting
      upload.segments.abort('the clip has ended')
      void Promise.resolve().then(async () => iterator.return?.(undefined)).catch(() => undefined)
    }
  }
}

function wakeUpload(upload: Upload): void {
  for (const wake of upload.changed.splice(0)) {
    wake()
  }
}

async function nextOrAbort<T>(iterator: AsyncIterator<T>, signal: AbortSignal): Promise<IteratorResult<T>> {
  if (signal.aborted) {
    return { done: true, value: undefined }
  }
  return new Promise((resolve, reject) => {
    const abort = (): void => resolve({ done: true, value: undefined })
    signal.addEventListener('abort', abort, { once: true })
    void iterator.next().then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function commandName(command: number): string {
  switch (command) {
    case ModernBufferUploadCommand.START:
      return 'Start'
    case ModernBufferUploadCommand.START_AND_STOP:
      return 'Start-and-Stop'
    case ModernBufferUploadCommand.STOP:
      return 'Stop'
    default:
      return String(command)
  }
}
