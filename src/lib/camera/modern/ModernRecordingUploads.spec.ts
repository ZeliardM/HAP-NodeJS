import type { ModernClipSegment, ModernUploadCommandResult, ModernUploadResult } from './ModernCameraOptions.js'

import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { modernHDSSession, settleHDS } from '../../../test-utils/modernHDS.js'
import {
  after,
  captureRecordingDebug,
  captureTimers,
  datedStream,
  EPOCH,
  issueCertificate,
  openssl,
  ScriptedCamera,
  standInEndpoint,
} from '../../../test-utils/modernRecording.js'
import { Characteristic } from '../../Characteristic.js'
import { Topics } from '../../datastream/index.js'
import { HAPStatus } from '../../HAPServer.js'
import { ModernBufferActivity, ModernBufferStopAction, ModernBufferUploadCommand, ModernCMAFError } from './ModernCameraOptions.js'
import {
  BufferEventCommandType,
  CameraBufferEventType,
  decodeBufferEventResponse,
  decodeBufferUploadResponse,
  decodeClientCSRResponse,
  encodeBufferActivityCommand,
  encodeBufferEventCommand,
  encodeBufferUploadCommand,
  encodeCameraKey,
  encodeClientCertificate,
  encodeClientCSRRequest,
  encodePublishingPoint,
} from './ModernCameraTLV.js'
import { contentKeyOf, openWhole } from './ModernRecordingCrypto.js'
import { ModernRecordingManagement } from './ModernRecordingManagement.js'

import '../../definitions/index.js'

const SENSOR = '1f8b31d0-6f2e-4a0e-9d9a-2b8e5f6c1a44'
const CAMERA_KEY = Buffer.alloc(32, 7)
const URL_TEXT = 'https://ingest.invalid/upload/secret-token/'

interface Harness {
  camera: ScriptedCamera
  commands: ModernUploadCommandResult[]
  results: ModernUploadResult[]
  endpoint: ReturnType<typeof standInEndpoint>
  management: ModernRecordingManagement
  lines: string[]
  stream: (id: number) => Promise<ReturnType<typeof modernHDSSession>>
  activity: (start: bigint, ms: number, should?: boolean) => Promise<void>
  command: (request: { sessionID: bigint, command: ModernBufferUploadCommand, start?: bigint, stop?: bigint, stopAction?: ModernBufferStopAction }) => Promise<bigint>
  events: () => Promise<{ type: number, id?: bigint }[]>
  provision: () => Promise<void>
}

const built: ModernRecordingManagement[] = []
let debugOutput: ReturnType<typeof captureRecordingDebug>

/**
 * Provisions the camera as a home hub does: publishing point, Camera Key, certificate, then Active.
 */
async function provision(management: ModernRecordingManagement): Promise<void> {
  await management.bufferManagementService.getCharacteristic(Characteristic.CameraRecordingPublishingPoint).handleSetRequest(encodePublishingPoint({
    url: URL_TEXT,
    serverCACertificates: [
      Buffer.from('server-ca'),
    ],
  }).toString('base64'))
  await management.keyManagementService.getCharacteristic(Characteristic.CameraKey).handleSetRequest(encodeCameraKey({ key: CAMERA_KEY, keyNumber: 1n }).toString('base64'))
  const response = await management.clientCertificateService.getCharacteristic(Characteristic.CameraClientCSR)
    .handleSetRequest(encodeClientCSRRequest(randomBytes(32)).toString('base64'))
  const issued = issueCertificate(decodeClientCSRResponse(Buffer.from(response as string, 'base64')).csr)
  await management.clientCertificateService.getCharacteristic(Characteristic.CameraClientCertificate)
    .handleSetRequest(encodeClientCertificate(issued).toString('base64'))
  await management.recordingManagementService.getCharacteristic(Characteristic.Active).handleSetRequest(true)
}

beforeEach(() => {
  debugOutput = captureRecordingDebug()
})

afterEach(() => {
  for (const management of built.splice(0)) {
    management.destroy()
  }
  debugOutput.restore()
})

async function provisioned(decide?: (path: string) => { status: number } | Promise<{ status: number }>): Promise<Harness> {
  const camera = new ScriptedCamera()
  const endpoint = standInEndpoint(decide)
  const lines = debugOutput.lines
  const management = new ModernRecordingManagement({
    media: { delegate: camera },
    userAgent: () => ({
      firmwareVersion: '1.0',
      model: 'Camera',
      software: 'HAP-NodeJS-test-1.0',
      vendor: 'Synthetic',
    }),
  }, () => true, async () => Buffer.from('image'), { sensorUUID: SENSOR }, undefined, {
    open: endpoint.open,
    wait: async () => undefined,
  })
  built.push(management)
  const commands: ModernUploadCommandResult[] = []
  const results: ModernUploadResult[] = []
  management.on('upload-command', result => commands.push(result))
  management.on('upload', result => results.push(result))
  management.setupStateChangeDelegate(() => undefined)
  management.setupStateSaveDelegate(() => undefined)
  await provision(management)
  return {
    activity: async (start, ms, should = true) => {
      await management.bufferManagementService.getCharacteristic(Characteristic.BufferActivityCommand).handleSetRequest(encodeBufferActivityCommand({
        activity: should ? ModernBufferActivity.SHOULD_RECORD : ModernBufferActivity.SHOULD_NOT_RECORD,
        duration: BigInt(ms),
        start,
      }).toString('base64'))
    },
    camera,
    commands,
    results,
    command: async (request) => {
      const wire = await management.bufferManagementService.getCharacteristic(Characteristic.BufferUploadCommand)
        .handleSetRequest(encodeBufferUploadCommand(request).toString('base64'))
      return decodeBufferUploadResponse(Buffer.from(wire as string, 'base64'))
    },
    endpoint,
    events: async () => decodeBufferEventResponse(Buffer.from(await management.bufferManagementService.getCharacteristic(Characteristic.BufferEventCommand)
      .handleSetRequest(encodeBufferEventCommand({ command: BufferEventCommandType.QUERY, sequenceNumber: 0n }).toString('base64')) as string, 'base64'))
      .map(event => ({
        type: event.type,
        ...(event.type === CameraBufferEventType.CMAF_SESSION_START
          ? { id: event.cmafSessionStart!.cmafSessionID }
          : {}),
        ...(event.type === CameraBufferEventType.CMAF_SESSION_STOP
          ? { id: event.cmafSessionStop!.cmafSessionID }
          : {}),
        ...(event.type === CameraBufferEventType.CMAF_ERROR
          ? { id: event.cmafError!.cmafSessionID }
          : {}),
      })),
    lines,
    management,
    provision: async () => provision(management),
    stream: async (id) => {
      const session = modernHDSSession(management.dataStreamManagement)
      session.request(Topics.OPEN, { streamId: id, target: 'controller', type: 'ipcamera.recording' })
      await settleHDS()
      return session
    },
  }
}

/**
 * The media segments a session sent, in order, opened under the Camera Key's content key.
 */
function segmentsOf(endpoint: ReturnType<typeof standInEndpoint>, session: bigint): Buffer[] {
  const content = contentKeyOf(CAMERA_KEY)
  return endpoint.paths
    .filter(path => path.startsWith(`session_${String(session)}/high/segment_`))
    .map(path => openWhole(content, endpoint.bodies.get(path)!))
}

/**
 * Each sent fragment's `mfhd` sequence, which the scripted camera numbers from 1.
 */
function seeds(segments: Buffer[]): number[] {
  return segments.map(segment => segment.readUInt32BE(segment.indexOf('mfhd') + 8))
}

/**
 * Settles once the camera has been told how the session's clip ended.
 */
function finished(harness: Harness, session: bigint) {
  return vi.waitFor(() => {
    expect(harness.results.some(result => result.sessionID === session)).toBe(true)
  }, { timeout: 8_000 })
}

describe.skipIf(openssl === undefined)('modernRecordingUploads', () => {
  it('should start at the fragment holding a timed Start, number the clip and upload what the hub confirms through its Stop', async () => {
    const harness = await provisioned()
    const id = harness.camera.start(datedStream([2000, 2000, 2000, 2000], EPOCH))
    harness.camera.replay = 4
    await harness.stream(1)
    const clip = await harness.command({
      sessionID: 70n,
      command: ModernBufferUploadCommand.START,
      start: after(EPOCH, 2000),
    })
    expect(clip).toBe(1n)
    expect(harness.camera.opened).toEqual([
      {
        from: { index: 1, recording: id },
        sessionID: 70n,
        startAndStop: false,
      },
    ])
    await harness.activity(after(EPOCH, 2000), 4000)
    expect(await harness.command({
      sessionID: 70n,
      command: ModernBufferUploadCommand.STOP,
      stop: after(EPOCH, 6000),
      stopAction: ModernBufferStopAction.FINALIZE,
    }))
      .toBe(1n)
    await finished(harness, 70n)
    expect(seeds(segmentsOf(harness.endpoint, 1n))).toEqual([2, 3])
    expect(harness.endpoint.paths).toContain('session_1/index.m3u8')
    expect(harness.endpoint.headers.get('session_1/index.m3u8')?.['user-agent']).toBe('HKSV/3.0 HAP-NodeJS-test-1.0 (Synthetic; Camera; 1.0)')
    expect(harness.camera.released).toEqual([id])
    expect((await harness.events()).filter(event => event.type !== CameraBufferEventType.MOTION)).toEqual([
      { id: 1n, type: CameraBufferEventType.CMAF_SESSION_START },
      { id: 1n, type: CameraBufferEventType.CMAF_SESSION_STOP },
    ])
    expect(harness.lines.join('\n')).toMatch(/answered clip 1, uploading from recording 1 fragment 1 on stream 1 \(\+0\.0 ms from the requested start\)/)
    expect(harness.lines.join('\n')).not.toContain('secret-token')
    expect(harness.commands).toEqual([
      { clipID: 1n, command: ModernBufferUploadCommand.START, sessionID: 70n },
      { clipID: 1n, command: ModernBufferUploadCommand.STOP, sessionID: 70n },
    ])
    expect(harness.results).toEqual([
      {
        clipID: 1n,
        end: 'finished',
        reason: 'all track final playlists were accepted',
        sessionID: 70n,
      },
    ])
  })

  it('should date a stream by its first fragment and the durations after it, not each fragment\'s own prft', async () => {
    const harness = await provisioned()
    const id = harness.camera.start(datedStream([2000, 2000, 2000, 2000], EPOCH))
    harness.camera.replay = 2
    await harness.stream(1)
    // the stream began at fragment 2, whose own prft is the anchor; fragment 3 is dated 2 s after it
    await harness.command({
      sessionID: 1n,
      command: ModernBufferUploadCommand.START_AND_STOP,
      start: after(EPOCH + 2n * (3n << 31n), 2000),
      stop: after(EPOCH + 2n * (3n << 31n), 4000),
    })
    expect(harness.camera.opened[0]?.from).toEqual({ index: 3, recording: id })
  })

  it('should refuse a Start on no stream this camera sent, opening no clip and spending no number', async () => {
    const harness = await provisioned()
    harness.camera.start(datedStream([2000], EPOCH))
    await harness.stream(1)
    await expect(harness.command({
      sessionID: 2n,
      command: ModernBufferUploadCommand.START,
      start: after(EPOCH, 60_000),
    }))
      .rejects
      .toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(harness.camera.opened).toEqual([])
    expect(harness.management.serialize().uploadSessions?.last).toBe('0')
    expect(harness.lines.join('\n')).toMatch(/refused: its start is on no stream this camera sent/)
    expect(harness.commands).toEqual([
      { command: ModernBufferUploadCommand.START, refusal: 'The requested start is on no stream this camera sent', sessionID: 2n },
    ])
  })

  it('should forget the oldest finished upload to make room, and refuse a Start only when every upload is running', async () => {
    const harness = await provisioned()
    harness.camera.start(datedStream([2000, 2000], EPOCH))
    await harness.stream(1)
    const kept = (harness.management as unknown as { uploads: { bySession: Map<bigint, unknown> } }).uploads.bySession
    const standIn = (running: boolean) => ({
      abort: new AbortController(),
      changed: [],
      done: Promise.resolve(),
      running,
    })
    for (let i = 0n; i < 64n; i++) {
      kept.set(1000n + i, standIn(false))
    }
    await expect(harness.command({ sessionID: 2n, command: ModernBufferUploadCommand.START, start: EPOCH })).resolves.toBeDefined()
    expect(kept.has(1000n)).toBe(false)
    expect(kept.size).toBe(64)
    kept.clear()
    for (let i = 0n; i < 64n; i++) {
      kept.set(2000n + i, standIn(true))
    }
    await expect(harness.command({ sessionID: 3n, command: ModernBufferUploadCommand.START, start: EPOCH }))
      .rejects
      .toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(harness.commands.at(-1)).toEqual({ command: ModernBufferUploadCommand.START, refusal: 'Too many uploads are running', sessionID: 3n })
    kept.clear()
  })

  it('should refuse what the camera refuses, before reserving a number', async () => {
    const harness = await provisioned()
    harness.camera.refusal = 'the camera is in privacy mode'
    await expect(harness.command({ sessionID: 3n, command: ModernBufferUploadCommand.START })).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(harness.management.serialize().uploadSessions?.last).toBe('0')
    expect(harness.lines.join('\n')).toMatch(/refused by the camera: the camera is in privacy mode/)
  })

  it('should refuse an upload whose session number could not be stored and release its clip', async () => {
    const harness = await provisioned()
    const recording = harness.camera.start(datedStream([2000, 2000], EPOCH))
    harness.management.setupStateChangeDelegate(() => undefined)
    harness.management.setupStateSaveDelegate(() => {
      throw new Error('could not write the controller file')
    })
    const request = { sessionID: 13n, command: ModernBufferUploadCommand.START_AND_STOP }

    await expect(harness.command(request)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(harness.camera.released).toEqual([recording])
    expect(harness.endpoint.paths).toEqual([])

    harness.management.setupStateChangeDelegate(() => undefined)

    harness.management.setupStateSaveDelegate(() => undefined)
    await expect(harness.command(request)).resolves.toBe(2n)
    await finished(harness, request.sessionID)
  })

  it('should answer a repeated Start with the same clip, and refuse one naming another start', async () => {
    const harness = await provisioned()
    harness.camera.start(datedStream([2000, 2000], EPOCH))
    await harness.stream(1)
    const first = await harness.command({ sessionID: 4n, command: ModernBufferUploadCommand.START, start: EPOCH })
    expect(await harness.command({ sessionID: 4n, command: ModernBufferUploadCommand.START, start: EPOCH })).toBe(first)
    await expect(harness.command({
      sessionID: 4n,
      command: ModernBufferUploadCommand.START,
      start: after(EPOCH, 2000),
    })).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(harness.camera.opened).toHaveLength(1)
  })

  it('should refuse a Pause, which this camera cannot apply', async () => {
    const harness = await provisioned()
    await expect(harness.command({ sessionID: 5n, command: ModernBufferUploadCommand.STOP, stopAction: ModernBufferStopAction.PAUSE }))
      .rejects
      .toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  })

  it('should hold an unconfirmed fragment until the hub marks it Should Record', async () => {
    const harness = await provisioned()
    const id = harness.camera.start(datedStream([2000, 2000, 2000], EPOCH))
    harness.camera.replay = 3
    await harness.stream(1)
    await harness.command({ sessionID: 6n, command: ModernBufferUploadCommand.START, start: EPOCH })
    harness.camera.end(id)
    // the first fragment needs no confirmation; the second waits for one while its stream is attached
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(harness.lines.join('\n')).not.toMatch(/The upload for session 6 /)
    expect(harness.endpoint.paths).toEqual([])
    await harness.activity(EPOCH, 6000)
    await finished(harness, 6n)
    expect(seeds(segmentsOf(harness.endpoint, 1n))).toEqual([1, 2, 3])
  })

  it('should end a clip at its last confirmed fragment once its stream has closed and no Stop came within the wait', async () => {
    const timers = captureTimers()
    try {
      const harness = await provisioned()
      const id = harness.camera.start(datedStream([2000, 2000, 2000], EPOCH))
      harness.camera.replay = 3
      const session = await harness.stream(1)
      await harness.command({ sessionID: 7n, command: ModernBufferUploadCommand.START, start: EPOCH })
      await harness.activity(EPOCH, 4000)
      harness.camera.end(id)
      session.receiveEvent(Topics.CLOSE, { streamId: 1, reason: 0 })
      await finished(harness, 7n)
      expect(seeds(segmentsOf(harness.endpoint, 1n))).toEqual([1, 2])
      expect(harness.lines.join('\n')).toMatch(/Clip 1 ends before fragment 2: its stream closed and no Stop or confirmation of fragment 2 came within 5 s/)
      // and the Stop wait is unref'd
      expect(timers.started(5000)).toHaveLength(1)
      expect(timers.started(5000)[0].hasRef()).toBe(false)
    } finally {
      timers.restore()
    }
  }, 15_000)

  it('should keep the hub\'s full range when its Stop follows the stream\'s close', async () => {
    const harness = await provisioned()
    const id = harness.camera.start(datedStream([2000, 2000, 2000], EPOCH))
    harness.camera.replay = 3
    const session = await harness.stream(1)
    await harness.command({ sessionID: 8n, command: ModernBufferUploadCommand.START, start: EPOCH })
    await harness.activity(EPOCH, 4000)
    harness.camera.end(id)
    session.receiveEvent(Topics.CLOSE, { streamId: 1, reason: 0 })
    await new Promise(resolve => setTimeout(resolve, 500))
    await harness.command({
      sessionID: 8n,
      command: ModernBufferUploadCommand.STOP,
      stop: after(EPOCH, 6000),
    })
    await finished(harness, 8n)
    expect(seeds(segmentsOf(harness.endpoint, 1n))).toEqual([1, 2, 3])
  }, 15_000)

  it('should take the current recording for an untimed Start, and end it for an untimed Start-and-Stop', async () => {
    const harness = await provisioned()
    const id = harness.camera.start(datedStream([2000, 2000], EPOCH))
    await harness.command({ sessionID: 9n, command: ModernBufferUploadCommand.START_AND_STOP })
    expect(harness.camera.opened).toEqual([
      { sessionID: 9n, startAndStop: true },
    ])
    expect(harness.camera.stopped).toEqual(['the hub\'s Start-and-Stop'])
    await finished(harness, 9n)
    expect(seeds(segmentsOf(harness.endpoint, 1n))).toEqual([1, 2])
    expect(harness.camera.released).toEqual([id])
  })

  it('should refuse an untimed Start-and-Stop whose recording the camera cannot end, and release its clip', async () => {
    const harness = await provisioned()
    const id = harness.camera.start(datedStream([2000, 2000], EPOCH))
    harness.camera.stopFailure = 'the camera cannot end its recording'
    const request = { sessionID: 14n, command: ModernBufferUploadCommand.START_AND_STOP }

    await expect(harness.command(request)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(harness.camera.released).toEqual([id])
    expect(harness.endpoint.paths).toEqual([])
    expect(harness.commands).toEqual([
      { command: ModernBufferUploadCommand.START_AND_STOP, refusal: 'the camera cannot end its recording', sessionID: 14n },
    ])

    // the refused command holds no upload, so the hub's next try uploads
    harness.camera.stopFailure = undefined
    await expect(harness.command(request)).resolves.toBe(2n)
    await finished(harness, request.sessionID)
    expect(harness.camera.released).toEqual([id, id])
  })

  it('should end a clip at its last published fragment when the camera cannot end the recording on Stop', async () => {
    const harness = await provisioned()
    harness.camera.start(datedStream([2000, 2000, 2000, 2000], EPOCH))
    const clip = await harness.command({ sessionID: 21n, command: ModernBufferUploadCommand.START })
    await vi.waitFor(() => {
      // the publisher reads ahead, so two are sent once all four are read
      expect(harness.endpoint.paths.filter(path => path.includes('/high/segment_'))).toHaveLength(2)
    })
    harness.camera.stopFailure = 'the camera cannot end its recording'

    // the camera records nothing more: the clip ends without waiting for it
    expect(await harness.command({ sessionID: 21n, command: ModernBufferUploadCommand.STOP })).toBe(clip)
    await finished(harness, 21n)
    expect(harness.results[0]).toMatchObject({ end: 'finished' })
    expect(seeds(segmentsOf(harness.endpoint, 1n))).toEqual([1, 2, 3, 4])
    expect(harness.lines.join('\n')).toMatch(/answered clip 1, ending at fragment 3, as the camera could not end its recording: the camera cannot end its recording/)
  })

  it('should finish a timed clip on its Stop once its last fragment is published, though the camera records on', async () => {
    const harness = await provisioned()
    const id = harness.camera.start(datedStream([2000, 2000, 2000], EPOCH))
    harness.camera.replay = 3
    await harness.stream(1)
    await harness.command({
      sessionID: 23n,
      command: ModernBufferUploadCommand.START,
      start: after(EPOCH, 2000),
    })
    await harness.activity(after(EPOCH, 2000), 4000)
    // the publisher reads both confirmed fragments and waits for the camera's next
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(await harness.command({
      sessionID: 23n,
      command: ModernBufferUploadCommand.STOP,
      stop: after(EPOCH, 6000),
      stopAction: ModernBufferStopAction.FINALIZE,
    }))
      .toBe(1n)
    await finished(harness, 23n)
    expect(harness.results[0]).toMatchObject({ end: 'finished' })
    expect(seeds(segmentsOf(harness.endpoint, 1n))).toEqual([2, 3])
    expect(harness.camera.released).toEqual([id])
  })

  it('should leave out what the publisher read ahead of a timed Stop that ends the clip before it', async () => {
    let answer!: () => void
    const held = new Promise<void>((resolve) => {
      answer = resolve
    })
    const harness = await provisioned(async (path) => {
      if (path.endsWith('/high/segment_1002.m4s')) {
        await held
      }
      return { status: 201 }
    })
    harness.camera.start(datedStream([2000, 2000, 2000, 2000, 2000], EPOCH))
    harness.camera.replay = 5
    await harness.stream(1)
    await harness.command({ sessionID: 28n, command: ModernBufferUploadCommand.START, start: EPOCH })
    await harness.activity(EPOCH, 10_000)
    // the second fragment is sending, and the publisher has read the fourth
    await vi.waitFor(() => {
      expect(harness.endpoint.paths).toContain('session_1/high/segment_1002.m4s')
    })

    expect(await harness.command({
      sessionID: 28n,
      command: ModernBufferUploadCommand.STOP,
      stop: after(EPOCH, 6000),
      stopAction: ModernBufferStopAction.FINALIZE,
    }))
      .toBe(1n)
    answer()
    await finished(harness, 28n)
    expect(harness.results[0]).toMatchObject({ end: 'finished' })
    expect(seeds(segmentsOf(harness.endpoint, 1n))).toEqual([1, 2, 3])
  })

  it('should tell the camera a bounded clip has ended rather than wait on its source to close', async () => {
    const harness = await provisioned()
    const id = harness.camera.start(datedStream([2000, 2000, 2000], EPOCH))
    harness.camera.replay = 3
    const openClip = harness.camera.openClip.bind(harness.camera)
    vi.spyOn(harness.camera, 'openClip').mockImplementationOnce(async (request) => {
      const clip = await openClip(request)
      return {
        ...clip,
        // a source that closes once told the clip has ended, or else once the recording does
        async* segments(signal) {
          try {
            yield* clip.segments(signal)
          } finally {
            if (!signal.aborted) {
              await Promise.race([
                clip.recordingEnded,
                new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })),
              ])
            }
          }
        },
      }
    })
    await harness.stream(1)
    await harness.command({
      sessionID: 29n,
      command: ModernBufferUploadCommand.START_AND_STOP,
      start: EPOCH,
      stop: after(EPOCH, 4000),
    })

    await finished(harness, 29n)
    expect(harness.results[0]).toMatchObject({ end: 'finished' })
    expect(seeds(segmentsOf(harness.endpoint, 1n))).toEqual([1, 2])
    expect(harness.camera.released).toEqual([id])
  })

  it('should type a clip fragment with its index, and fail the upload of one a camera sends without it', async () => {
    // @ts-expect-error: a fragment carries its index
    const typed: ModernClipSegment = {
      data: Buffer.alloc(0),
      kind: 'fragment',
    }
    expect(typed.kind).toBe('fragment')
    const harness = await provisioned()
    const id = harness.camera.start(datedStream([2000], EPOCH))
    const openClip = harness.camera.openClip.bind(harness.camera)
    vi.spyOn(harness.camera, 'openClip').mockImplementationOnce(async (request) => {
      const clip = await openClip(request)
      return {
        ...clip,
        async* segments(signal) {
          for await (const segment of clip.segments(signal)) {
            yield segment.kind === 'fragment'
              ? { data: segment.data, kind: 'fragment' } as ModernClipSegment
              : segment
          }
        },
      }
    })
    await harness.command({ sessionID: 30n, command: ModernBufferUploadCommand.START_AND_STOP })

    await finished(harness, 30n)
    expect(harness.results[0]).toMatchObject({ end: 'failed', error: ModernCMAFError.UNKNOWN })
    expect(harness.endpoint.paths.filter(path => path.includes('/segment_'))).toEqual([])
    expect(harness.camera.released).toEqual([id])
  })

  it('should end a clip at once on a Stop the camera cannot apply before any fragment is published', async () => {
    const harness = await provisioned()
    const id = harness.camera.start()
    await harness.command({ sessionID: 24n, command: ModernBufferUploadCommand.START })
    harness.camera.stopFailure = 'the camera cannot end its recording'

    expect(await harness.command({ sessionID: 24n, command: ModernBufferUploadCommand.STOP })).toBe(1n)
    await finished(harness, 24n)
    expect(harness.camera.released).toEqual([id])
    expect(harness.endpoint.paths.filter(path => path.includes('/segment_'))).toEqual([])
    expect(harness.lines.join('\n')).toMatch(/answered clip 1, ending before its first fragment, as the camera could not end its recording/)
  })

  it('should refuse a Start whose clip the camera opened across a reset, though the hub provisioned again', async () => {
    const harness = await provisioned()
    harness.camera.start(datedStream([2000, 2000, 2000, 2000], EPOCH))
    let open!: () => void
    const opening = new Promise<void>((resolve) => {
      open = resolve
    })
    const openClip = harness.camera.openClip.bind(harness.camera)
    const opened = vi.spyOn(harness.camera, 'openClip').mockImplementationOnce(async (request) => {
      await opening
      return openClip(request)
    })
    const command = harness.command({ sessionID: 25n, command: ModernBufferUploadCommand.START })
    await vi.waitFor(() => {
      expect(opened).toHaveBeenCalledTimes(1)
    })

    harness.management.handleFactoryReset()
    await harness.provision()
    open()
    await expect(command).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(harness.camera.released).toHaveLength(1)
    expect(harness.endpoint.paths).toEqual([])
    expect(harness.commands.at(-1)).toMatchObject({ refusal: 'The camera was reset', sessionID: 25n })
  })

  it('should refuse a Start the hub wrote before a reset that was still waiting its turn', async () => {
    const harness = await provisioned()
    harness.camera.start(datedStream([2000, 2000, 2000, 2000], EPOCH))
    let open!: () => void
    const opening = new Promise<void>((resolve) => {
      open = resolve
    })
    const openClip = harness.camera.openClip.bind(harness.camera)
    const opened = vi.spyOn(harness.camera, 'openClip').mockImplementationOnce(async (request) => {
      await opening
      return openClip(request)
    })
    const first = harness.command({ sessionID: 26n, command: ModernBufferUploadCommand.START })
    await vi.waitFor(() => {
      expect(opened).toHaveBeenCalledTimes(1)
    })
    const waiting = harness.command({ sessionID: 27n, command: ModernBufferUploadCommand.START })

    harness.management.handleFactoryReset()
    await harness.provision()
    open()
    await expect(first).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    await expect(waiting).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(opened).toHaveBeenCalledTimes(1)
    expect(harness.endpoint.paths).toEqual([])
    expect(harness.commands.at(-1)).toMatchObject({ refusal: 'The camera was reset', sessionID: 27n })
  })

  it('should answer a Stop for an upload that has already finished without calling its released clip', async () => {
    const harness = await provisioned()
    const id = harness.camera.start(datedStream([2000, 2000], EPOCH))
    const clip = await harness.command({ sessionID: 15n, command: ModernBufferUploadCommand.START })
    harness.camera.end(id)
    await finished(harness, 15n)
    expect(harness.camera.released).toEqual([id])

    expect(await harness.command({ sessionID: 15n, command: ModernBufferUploadCommand.STOP })).toBe(clip)
    expect(harness.camera.stopped).toEqual([])
    expect(harness.lines.join('\n')).toMatch(/answered clip 1, whose upload had already finished/)
    expect(await harness.command({ sessionID: 15n, command: ModernBufferUploadCommand.STOP })).toBe(0n)
  })

  it('should publish two clips of one recording independently, each released once', async () => {
    const harness = await provisioned()
    const id = harness.camera.start(datedStream([2000, 2000, 2000, 2000], EPOCH))
    harness.camera.replay = 4
    await harness.stream(1)
    await harness.activity(EPOCH, 8000)
    expect(await harness.command({
      sessionID: 10n,
      command: ModernBufferUploadCommand.START_AND_STOP,
      start: EPOCH,
      stop: after(EPOCH, 4000),
    })).toBe(1n)
    expect(await harness.command({
      sessionID: 11n,
      command: ModernBufferUploadCommand.START_AND_STOP,
      start: after(EPOCH, 4000),
      stop: after(EPOCH, 8000),
    })).toBe(2n)
    await finished(harness, 10n)
    await finished(harness, 11n)
    expect(seeds(segmentsOf(harness.endpoint, 1n))).toEqual([1, 2])
    expect(seeds(segmentsOf(harness.endpoint, 2n))).toEqual([3, 4])
    expect(harness.camera.released).toEqual([id, id])
  })

  it('should cancel a running upload when the publishing point changes, and number the new one afresh', async () => {
    const harness = await provisioned()
    harness.camera.start(datedStream([2000, 2000], EPOCH))
    harness.camera.replay = 2
    await harness.stream(1)
    await harness.command({ sessionID: 12n, command: ModernBufferUploadCommand.START, start: EPOCH })
    // running: the second fragment awaits the hub's confirmation
    expect(harness.camera.opened).toHaveLength(1)
    await harness.management.bufferManagementService.getCharacteristic(Characteristic.CameraRecordingPublishingPoint)
      .handleSetRequest(encodePublishingPoint({ url: 'https://ingest.invalid/other/', serverCACertificates: [] }).toString('base64'))
    await finished(harness, 12n)
    expect(harness.lines.join('\n')).toMatch(/The upload for session 12 \(clip 1\) failed: the upload was cancelled/)
    expect(harness.management.serialize().uploadSessions?.last).toBe('0')
  })

  it('should cancel a running upload on a reset without reporting it into the reset event queue', async () => {
    const harness = await provisioned()
    const id = harness.camera.start(datedStream([2000, 2000], EPOCH))
    await harness.stream(1)
    await harness.command({ sessionID: 16n, command: ModernBufferUploadCommand.START, start: EPOCH })

    harness.management.handleFactoryReset()
    await finished(harness, 16n)
    expect(harness.results).toEqual([
      expect.objectContaining({ end: 'failed', error: ModernCMAFError.CANCELED, sessionID: 16n }),
    ])
    expect(harness.camera.released).toEqual([id])
    expect(await harness.events()).toEqual([])
  })

  it('should keep a new upload\'s session when an upload a reset cancelled ends after it', async () => {
    let answer!: () => void
    const held = new Promise<void>((resolve) => {
      answer = resolve
    })
    const harness = await provisioned(async (path) => {
      if (path.includes('/segment_')) {
        await held
      }
      return { status: 201 }
    })
    harness.camera.start(datedStream([2000, 2000, 2000, 2000], EPOCH))
    await harness.command({ sessionID: 20n, command: ModernBufferUploadCommand.START_AND_STOP })
    await vi.waitFor(() => {
      expect(harness.endpoint.paths.some(path => path.includes('/segment_'))).toBe(true)
    })

    harness.management.handleFactoryReset()
    await harness.provision()
    harness.camera.start(datedStream([2000, 2000], EPOCH))
    const clip = await harness.command({ sessionID: 20n, command: ModernBufferUploadCommand.START })
    answer()
    await finished(harness, 20n)
    expect(harness.results[0]).toMatchObject({ end: 'failed', error: ModernCMAFError.CANCELED })

    expect(await harness.command({ sessionID: 20n, command: ModernBufferUploadCommand.STOP })).toBe(clip)
  })

  it('should refuse an upload while a cleared client certificate waits on the running ones', async () => {
    let answer!: () => void
    const held = new Promise<void>((resolve) => {
      answer = resolve
    })
    const harness = await provisioned(async (path) => {
      if (path.includes('/segment_')) {
        await held
      }
      return { status: 201 }
    })
    harness.camera.start(datedStream([2000, 2000, 2000, 2000], EPOCH))
    await harness.command({ sessionID: 17n, command: ModernBufferUploadCommand.START })
    await vi.waitFor(() => {
      expect(harness.endpoint.paths.some(path => path.includes('/segment_'))).toBe(true)
    })

    const cleared = harness.management.clientCertificateService.getCharacteristic(Characteristic.CameraClientCertificate)
      .handleSetRequest('')
    await expect(harness.command({ sessionID: 18n, command: ModernBufferUploadCommand.START }))
      .rejects
      .toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(harness.commands.at(-1)).toEqual({
      command: ModernBufferUploadCommand.START,
      refusal: 'not provisioned: no client certificate',
      sessionID: 18n,
    })
    answer()
    await cleared
    await finished(harness, 17n)
    expect(harness.camera.opened).toHaveLength(1)
  })

  it('should report a refused session as an error and no successful Stop', async () => {
    const harness = await provisioned(path => ({
      status: path.endsWith('index.m3u8')
        ? 201
        : 403,
    }))
    harness.camera.start(datedStream([2000], EPOCH))
    harness.camera.replay = 1
    await harness.stream(1)
    await harness.command({
      sessionID: 13n,
      command: ModernBufferUploadCommand.START_AND_STOP,
      start: EPOCH,
      stop: after(EPOCH, 2000),
    })
    await finished(harness, 13n)
    const events = (await harness.events()).filter(event => event.type !== CameraBufferEventType.MOTION)
    expect(events.map(event => event.type)).toEqual([CameraBufferEventType.CMAF_SESSION_START, CameraBufferEventType.CMAF_ERROR])
  })
})
